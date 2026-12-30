import "server-only";
import { cookies, headers } from "next/headers";
import { pickClientIp } from "./ip";

/**
 * Sesión del panel (patrón Backend-for-Frontend): los tokens de la API viven en cookies httpOnly
 * del dominio del panel; el navegador nunca los ve ni los guarda en localStorage.
 */
export const ACCESS_COOKIE = "upsgo_admin_at";
export const REFRESH_COOKIE = "upsgo_admin_rt";
const COOKIE_PATH = "/panel";

export const API_URL = (process.env.API_INTERNAL_URL ?? "http://localhost:3000").replace(/\/$/, "");

export interface ApiSession {
  accessToken: string;
  refreshToken: string;
}

async function isHttps(): Promise<boolean> {
  const h = await headers();
  return (h.get("x-forwarded-proto") ?? "").split(",")[0]?.trim() === "https";
}

export async function saveSession(session: ApiSession): Promise<void> {
  const jar = await cookies();
  const secure = await isHttps();
  const base = { httpOnly: true, sameSite: "lax" as const, secure, path: COOKIE_PATH };
  jar.set(ACCESS_COOKIE, session.accessToken, { ...base, maxAge: 15 * 60 });
  jar.set(REFRESH_COOKIE, session.refreshToken, { ...base, maxAge: 7 * 24 * 60 * 60 });
}

export async function clearSession(): Promise<void> {
  const jar = await cookies();
  jar.set(ACCESS_COOKIE, "", { path: COOKIE_PATH, maxAge: 0 });
  jar.set(REFRESH_COOKIE, "", { path: COOKIE_PATH, maxAge: 0 });
}

export async function readSession(): Promise<Partial<ApiSession>> {
  const jar = await cookies();
  return {
    accessToken: jar.get(ACCESS_COOKIE)?.value,
    refreshToken: jar.get(REFRESH_COOKIE)?.value,
  };
}

/** IP real del administrador para el rate limiting de la API (ver `pickClientIp`). */
export async function clientIp(): Promise<string | null> {
  return pickClientIp((await headers()).get("x-forwarded-for"));
}

async function forwardHeaders(extra: Record<string, string> = {}): Promise<Record<string, string>> {
  const ip = await clientIp();
  return { "Content-Type": "application/json", ...(ip ? { "X-Forwarded-For": ip } : {}), ...extra };
}

/** Tiempo máximo de espera a la API (el panel no debe quedarse colgado si el contenedor de la API no responde). */
const API_TIMEOUT_MS = 20_000;

/** Error de red o de tiempo agotado hacia la API; los route handlers lo traducen a 502/504. */
export class UpstreamError extends Error {
  override name = "UpstreamError";
  constructor(public readonly timeout: boolean) {
    super(timeout ? "La API tardó demasiado en responder" : "No se pudo conectar con la API");
  }
}

async function callApi(path: string, init: { method?: string; body?: string; headers: Record<string, string> }): Promise<Response> {
  try {
    return await fetch(`${API_URL}/${path}`, {
      method: init.method ?? "GET",
      body: init.body,
      headers: init.headers,
      cache: "no-store",
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch (error) {
    throw new UpstreamError(error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"));
  }
}

/**
 * Renovaciones en curso (o recién hechas) por refresh token. La API rota el refresh token en cada uso: si varias
 * llamadas del navegador llegan en paralelo con el access token vencido, solo la primera puede renovar y las demás
 * fallarían, cerrando la sesión del administrador. Se comparte una única renovación entre todas.
 */
const refreshes = new Map<string, Promise<ApiSession | null>>();
const REFRESH_SHARE_MS = 30_000;

function refreshOnce(refreshToken: string, headers: Record<string, string>): Promise<ApiSession | null> {
  const running = refreshes.get(refreshToken);
  if (running) return running;
  const promise = (async () => {
    const response = await callApi("auth/refresh", { method: "POST", headers, body: JSON.stringify({ refreshToken }) });
    if (response.ok) return (await response.json()) as ApiSession;
    // Solo un rechazo explícito cierra la sesión; un 5xx de la API no debe sacar al administrador.
    if (response.status === 401 || response.status === 403) return null;
    throw new UpstreamError(false);
  })();
  refreshes.set(refreshToken, promise);
  const forget = () => setTimeout(() => refreshes.delete(refreshToken), REFRESH_SHARE_MS).unref?.();
  promise.then(forget, () => refreshes.delete(refreshToken));
  return promise;
}

/** Llama a la API como el administrador; si el access token venció, renueva una vez con el refresh. */
export async function apiFetch(
  path: string,
  init: { method?: string; body?: string | ((session: Partial<ApiSession>) => string) } = {},
): Promise<Response> {
  const session = await readSession();
  const call = async (current: Partial<ApiSession>) =>
    callApi(path, {
      method: init.method,
      body: typeof init.body === "function" ? init.body(current) : init.body,
      headers: await forwardHeaders(current.accessToken ? { Authorization: `Bearer ${current.accessToken}` } : {}),
    });

  let response = await call(session);
  if (response.status === 401 && session.refreshToken) {
    const tokens = await refreshOnce(session.refreshToken, await forwardHeaders());
    if (tokens) {
      await saveSession(tokens);
      response = await call(tokens);
    } else {
      await clearSession();
    }
  }
  return response;
}

export async function apiPublic(path: string, body: unknown): Promise<Response> {
  return callApi(path, { method: "POST", headers: await forwardHeaders(), body: JSON.stringify(body) });
}

/** Cierra en la API una sesión recién creada que el panel no va a usar (cuenta sin rol de administrador). */
export async function apiRevoke(tokens: ApiSession): Promise<void> {
  await callApi("auth/logout", {
    method: "POST",
    headers: await forwardHeaders({ Authorization: `Bearer ${tokens.accessToken}` }),
    body: JSON.stringify({ refreshToken: tokens.refreshToken }),
  }).catch(() => undefined);
}
