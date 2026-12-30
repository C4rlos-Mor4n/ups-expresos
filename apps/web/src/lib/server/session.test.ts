import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name) } : undefined),
    set: (name: string, value: string, options?: { maxAge?: number }) => {
      if (options?.maxAge === 0) jar.delete(name);
      else jar.set(name, value);
    },
  }),
  headers: async () => new Headers({ "x-forwarded-for": "190.15.20.30, 172.18.0.5" }),
}));

const { apiFetch, saveSession } = await import("./session");

describe("apiFetch con el access token vencido", () => {
  const calls = { refresh: 0, forwarded: [] as Array<string | null> };

  beforeEach(() => {
    jar.clear();
    calls.refresh = 0;
    calls.forwarded = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: { headers: Record<string, string>; body?: string }) => {
        calls.forwarded.push(init.headers["X-Forwarded-For"] ?? null);
        if (url.endsWith("/auth/refresh")) {
          calls.refresh += 1;
          // La API rota el refresh token: solo el primer uso es válido.
          if (calls.refresh > 1) return new Response(JSON.stringify({ message: "Session expired or revoked" }), { status: 401 });
          await new Promise((resolve) => setTimeout(resolve, 20));
          return new Response(JSON.stringify({ accessToken: "new", refreshToken: "rt2" }), { status: 201 });
        }
        const ok = init.headers.Authorization === "Bearer new";
        return new Response(JSON.stringify({ ok }), { status: ok ? 200 : 401 });
      }),
    );
  });

  it("renueva una sola vez aunque lleguen varias llamadas en paralelo", async () => {
    jar.set("upsgo_admin_rt", "rt-concurrente");
    jar.set("upsgo_admin_at", "old");
    const responses = await Promise.all(Array.from({ length: 6 }, () => apiFetch("admin/dashboard")));
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
    expect(calls.refresh).toBe(1);
    expect(jar.get("upsgo_admin_rt")).toBe("rt2");
  });

  it("reenvía la IP pública del cliente a la API", async () => {
    await saveSession({ accessToken: "new", refreshToken: "rt-ip" });
    await apiFetch("admin/dashboard");
    expect(calls.forwarded.every((ip) => ip === "190.15.20.30")).toBe(true);
  });

  it("limpia la sesión solo cuando la API rechaza el refresh token", async () => {
    jar.set("upsgo_admin_rt", "rt-revocado");
    jar.set("upsgo_admin_at", "old");
    calls.refresh = 1; // el refresh token ya fue usado
    const response = await apiFetch("admin/dashboard");
    expect(response.status).toBe(401);
    expect(jar.has("upsgo_admin_rt")).toBe(false);
  });
});
