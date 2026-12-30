import "server-only";
import { NextResponse, type NextRequest } from "next/server";

/** Rechaza solicitudes que cambian datos si no vienen del propio panel (defensa CSRF además de SameSite). */
export function sameOrigin(request: NextRequest): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return request.method === "GET";
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function forbidden(message = "Solicitud no permitida") {
  return NextResponse.json({ message }, { status: 403 });
}

/** Rutas de la API que el panel puede usar a través del proxy. */
export function allowedApiPath(path: string): boolean {
  if (path.includes("..")) return false;
  return path === "auth/me" || path.startsWith("admin/");
}

/** Tamaño máximo del cuerpo que el panel reenvía a la API (los formularios son JSON pequeños). */
export const MAX_BODY_BYTES = 256 * 1024;

/** Traduce un fallo de red hacia la API (o cualquier error inesperado del BFF) a una respuesta JSON legible. */
export function failure(error: unknown): NextResponse {
  if (error instanceof Error && error.name === "UpstreamError") {
    const timeout = (error as Error & { timeout?: boolean }).timeout;
    return NextResponse.json(
      { message: timeout ? "El servidor tardó demasiado en responder. Intenta de nuevo." : "No se pudo conectar con el servidor. Intenta de nuevo en unos segundos." },
      { status: timeout ? 504 : 502 },
    );
  }
  return NextResponse.json({ message: "Error inesperado del panel. Intenta de nuevo." }, { status: 500 });
}

/** Reenvía la respuesta de la API (JSON o vacía) al navegador. */
export async function relay(response: Response): Promise<NextResponse> {
  const text = await response.text();
  return new NextResponse(text || null, {
    status: response.status,
    headers: { "Content-Type": response.headers.get("content-type") ?? "application/json", "Cache-Control": "no-store" },
  });
}
