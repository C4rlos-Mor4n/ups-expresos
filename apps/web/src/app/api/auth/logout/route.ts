import { NextResponse, type NextRequest } from "next/server";
import { apiFetch, clearSession, readSession } from "@/lib/server/session";
import { forbidden, sameOrigin } from "@/lib/server/guards";

export async function POST(request: NextRequest) {
  if (!sameOrigin(request)) return forbidden();
  const { refreshToken } = await readSession();
  if (refreshToken) {
    // Si la API no responde igual se borran las cookies locales; la sesión de la API vence sola.
    // El cuerpo se arma con el refresh token vigente: si el access token venció, la llamada renueva primero y
    // debe revocar la sesión nueva, no la ya rotada.
    await apiFetch("auth/logout", {
      method: "POST",
      body: (current) => JSON.stringify({ refreshToken: current.refreshToken ?? refreshToken }),
    }).catch(() => undefined);
  }
  await clearSession();
  return NextResponse.json({ ok: true });
}
