"use client";

/** Cliente del panel: todas las llamadas pasan por el proxy BFF (/panel/api/proxy/...). */
const BASE = "/panel/api";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function messageOf(data: unknown, fallback: string): string {
  const raw = (data as { message?: string | string[] } | null)?.message;
  return Array.isArray(raw) ? raw.join(". ") : (raw ?? fallback);
}

/** Petición al BFF: convierte fallos de red y respuestas que no son JSON (p. ej. 502 del gateway) en ApiError legibles. */
async function request(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    throw new ApiError(0, "Sin conexión con el servidor. Revisa tu internet e intenta de nuevo.");
  }
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function parse<T>(response: Response): Promise<T> {
  const data = await readJson(response);
  if (response.status === 401) {
    if (!window.location.pathname.endsWith("/login")) window.location.href = "/panel/login";
    throw new ApiError(401, "Tu sesión expiró");
  }
  if (!response.ok) {
    throw new ApiError(response.status, messageOf(data, response.status >= 500 ? "El servidor no está disponible. Intenta de nuevo." : `Error ${response.status}`));
  }
  return data as T;
}

/** Fetcher de SWR: la clave es la ruta de la API, p. ej. `admin/vehicles?limit=100`. */
export async function fetcher<T>(path: string): Promise<T> {
  return parse<T>(await request(`${BASE}/proxy/${path}`, { cache: "no-store" }));
}

export async function send<T>(method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T> {
  return parse<T>(
    await request(`${BASE}/proxy/${path}`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

export async function authCall<T>(path: "request-code" | "verify" | "logout", body?: unknown): Promise<T> {
  const response = await request(`${BASE}/auth/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const data = await readJson(response);
  if (!response.ok) throw new ApiError(response.status, messageOf(data, "No se pudo completar"));
  return data as T;
}

/** Prefijo de clave SWR para listas completas (todas las páginas): `all:admin/vehicles`. */
const ALL_PREFIX = "all:";
const ALL_PAGE_SIZE = 100;
const ALL_MAX_PAGES = 50;

/**
 * Trae TODAS las páginas de un listado `{ data, meta }` (la API limita a 100 por página). Sirve para los selectores
 * de bus, conductor y parada, que no deben cortarse en el primer lote.
 */
export async function allPagesFetcher<T>(key: string): Promise<T[]> {
  const path = key.startsWith(ALL_PREFIX) ? key.slice(ALL_PREFIX.length) : key;
  const separator = path.includes("?") ? "&" : "?";
  const items: T[] = [];
  for (let page = 1; page <= ALL_MAX_PAGES; page += 1) {
    const result = await fetcher<{ data: T[]; meta: { total: number } }>(`${path}${separator}page=${page}&limit=${ALL_PAGE_SIZE}`);
    items.push(...result.data);
    if (result.data.length < ALL_PAGE_SIZE || items.length >= result.meta.total) break;
  }
  return items;
}

export const allKey = (path: string) => `${ALL_PREFIX}${path}`;
