import { isAxiosError } from "axios";

/** Límites del intervalo de sondeo, sin importar lo que sugiera el servidor. */
export const MIN_POLL_SECONDS = 5;
export const MAX_POLL_SECONDS = 300;
/** Espera mínima tras un 429 cuando el servidor no envía `Retry-After`. */
export const DEFAULT_RATE_LIMIT_SECONDS = 60;

/**
 * Segundos que pide esperar el servidor en una respuesta 429/503 (`Retry-After`,
 * en segundos o como fecha HTTP). `null` si no aplica o no es interpretable.
 */
export function getRetryAfterSeconds(error: unknown, now = Date.now()): number | null {
  if (!isAxiosError(error) || !error.response) return null;
  const raw = error.response.headers?.["retry-after"] as unknown;
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const text = String(raw).trim();
  if (/^\d+$/.test(text)) return Number(text);
  const date = Date.parse(text);
  if (Number.isNaN(date)) return null;
  return Math.max(0, Math.ceil((date - now) / 1000));
}

export function isRateLimited(error: unknown): boolean {
  return isAxiosError(error) && error.response?.status === 429;
}

export function clampPollSeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) return MIN_POLL_SECONDS;
  return Math.min(MAX_POLL_SECONDS, Math.max(MIN_POLL_SECONDS, seconds));
}

/**
 * Espera antes del siguiente intento tras un fallo. Con 429 respeta `Retry-After`
 * (o 60 s por defecto) para no empeorar el bloqueo; con otros fallos aplica un
 * retroceso exponencial a partir del intervalo base, con tope de 2 minutos.
 */
export function nextDelayAfterFailure(error: unknown, baseSeconds: number, consecutiveFailures: number): number {
  if (isRateLimited(error)) {
    return clampPollSeconds(Math.max(getRetryAfterSeconds(error) ?? 0, DEFAULT_RATE_LIMIT_SECONDS));
  }
  const retryAfter = getRetryAfterSeconds(error);
  const backoff = baseSeconds * 2 ** Math.max(0, consecutiveFailures - 1);
  return clampPollSeconds(Math.min(Math.max(backoff, retryAfter ?? 0), 120));
}
