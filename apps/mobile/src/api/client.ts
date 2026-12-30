import axios, { isAxiosError, AxiosError, create as createAxios, InternalAxiosRequestConfig } from "axios";
import * as SecureStore from "expo-secure-store";
import { ACCESS_TOKEN_KEY, REFRESH_TOKEN_KEY, USER_KEY } from "./session-keys";

// ── Configuración de la API ────────────────────────────────────────────────
// La URL debe venir de configuración explícita y es fail-fast: si falta o no es
// una URL http(s) absoluta, el módulo lanza un error claro en cualquier entorno
// (dev y prod). No hay fallback a túneles ni a un origin relativo ambiguo.
export function validateApiUrl(rawUrl: string | undefined): string {
  if (!rawUrl || !/^https?:\/\//.test(rawUrl)) {
    throw new Error(
      "API configuration missing or invalid: EXPO_PUBLIC_API_URL must be an absolute http(s) URL. " +
        "Set it in apps/mobile/.env",
    );
  }
  return rawUrl;
}

const API_URL = validateApiUrl(process.env.EXPO_PUBLIC_API_URL);


export const API_BASE_URL = API_URL;

// ── Cliente HTTP único ─────────────────────────────────────────────────────
const api = createAxios({
  baseURL: API_URL,
  timeout: 10000,
  headers: {
    "Content-Type": "application/json",
  },
});

// Inyección del access token en todas las solicitudes.
api.interceptors.request.use(async (config) => {
  try {
    const token = await SecureStore.getItemAsync(ACCESS_TOKEN_KEY);
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
  } catch {
    // SecureStore no disponible en web: se envía sin token.
  }
  return config;
});

// ── Refresh de sesión ──────────────────────────────────────────────────────
// Notifica al AuthContext cuando una sesión deja de ser válida (refresh falló),
// para que limpie el estado React y navegue al flujo público.
let onSessionExpired: (() => void) | null = null;
export function setOnSessionExpired(cb: (() => void) | null): void {
  onSessionExpired = cb;
}

// Notifica al AuthContext cuando el refresh rota los tokens (nuevos access y
// refresh). El estado React expuesto por useAuth (accessToken/refreshToken) debe
// reflejar los valores vigentes de SecureStore, no quedar stale tras una rotación.
let onTokensRotated:
  | ((accessToken: string, refreshToken: string) => void)
  | null = null;
export function setOnTokensRotated(
  cb: ((accessToken: string, refreshToken: string) => void) | null,
): void {
  onTokensRotated = cb;
}

// Par de tokens resultante de una rotación exitosa del refresh.
interface RotatedTokens {
  accessToken: string;
  refreshToken: string;
}

// Único refresh en vuelo: si varios requests reciben 401 a la vez, comparten
// el mismo refresh en lugar de disparar N llamadas concurrentes.
let refreshPromise: Promise<RotatedTokens | null> | null = null;

// Época de sesión: sube al cerrar o expirar la sesión. Un refresh que estaba en
// vuelo y termina después NO debe volver a escribir tokens (sesión zombie tras
// un cierre de sesión).
let sessionEpoch = 0;
export function invalidateSessionEpoch(): void {
  sessionEpoch += 1;
}

// Un fallo de red, timeout, 429 o 5xx durante el refresh NO prueba que la sesión
// sea inválida: se propaga el error original y la sesión se conserva. Solo una
// respuesta 4xx del endpoint de refresh (token revocado/expirado) la invalida.
function isDefinitiveRefreshRejection(error: unknown): boolean {
  if (!isAxiosError(error) || !error.response) return false;
  const status = error.response.status;
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

// Devuelve los tokens rotados, `null` si la sesión es inválida y lanza si el
// refresh no pudo completarse por un problema transitorio.
async function refreshAccessToken(): Promise<RotatedTokens | null> {
  const epoch = sessionEpoch;
  const refreshToken = await SecureStore.getItemAsync(REFRESH_TOKEN_KEY);
  if (!refreshToken) return null;

  let data: { accessToken?: string; refreshToken?: string } | undefined;
  try {
    ({ data } = await axios.post(
      `${API_URL}/auth/refresh`,
      { refreshToken },
      { timeout: 10000 },
    ));
  } catch (error) {
    if (isDefinitiveRefreshRejection(error)) return null;
    throw error;
  }

  if (!data?.accessToken || !data?.refreshToken) return null;
  // La sesión se cerró mientras el refresh estaba en vuelo: no resucitarla.
  if (epoch !== sessionEpoch) return null;
  await SecureStore.setItemAsync(ACCESS_TOKEN_KEY, data.accessToken);
  await SecureStore.setItemAsync(REFRESH_TOKEN_KEY, data.refreshToken);
  // Mantiene el estado React de AuthContext sincronizado con la rotación.
  onTokensRotated?.(data.accessToken, data.refreshToken);
  return { accessToken: data.accessToken, refreshToken: data.refreshToken };
}

async function clearSession(): Promise<void> {
  invalidateSessionEpoch();
  await SecureStore.deleteItemAsync(ACCESS_TOKEN_KEY);
  await SecureStore.deleteItemAsync(REFRESH_TOKEN_KEY);
  await SecureStore.deleteItemAsync(USER_KEY);
  onSessionExpired?.();
}

// Identifica de forma exacta el request de logout. El URL en `config` es
// relativo a baseURL, por lo que se compara contra el path exacto para evitar
// falsos positivos de otros endpoints que contengan "logout".
function isLogoutRequest(config: InternalAxiosRequestConfig): boolean {
  const url = config.url ?? "";
  return url === "/auth/logout" || url.endsWith("/auth/logout");
}

api.interceptors.response.use(
  (response) => response,
  async (error: AxiosError) => {
    const original = error.config as
      | (InternalAxiosRequestConfig & { _retry?: boolean })
      | undefined;

    const isAuthRefresh =
      original?.url?.includes("/auth/refresh") ||
      original?.url?.includes("/auth/verify-code") ||
      original?.url?.includes("/auth/request-code");

    if (
      error.response?.status === 401 &&
      original &&
      !original._retry &&
      !isAuthRefresh
    ) {
      original._retry = true;

      if (!refreshPromise) {
        refreshPromise = refreshAccessToken().finally(() => {
          refreshPromise = null;
        });
      }

      let tokens: RotatedTokens | null;
      try {
        tokens = await refreshPromise;
      } catch {
        // Fallo transitorio del refresh (sin red, 5xx, 429): se conserva la
        // sesión y la pantalla recibe el error original para mostrar reintento.
        return Promise.reject(error);
      }
      if (tokens) {
        original.headers.Authorization = `Bearer ${tokens.accessToken}`;

        // Si el 401 provino de un logout (access expirado), el refresh ya rotó
        // la sesión: el retry debe revocar la sesión NUEVA, no la anterior ya
        // revocada durante el refresh. Se reemplaza el refreshToken del body
        // por el rotado para evitar dejar una sesión zombie activa.
        if (isLogoutRequest(original)) {
          original.data = JSON.stringify({
            refreshToken: tokens.refreshToken,
          });
        }

        return api(original);
      }

      // El refresh falló: la sesión ya no es válida.
      await clearSession();
    }

    return Promise.reject(error);
  },
);

export default api;
