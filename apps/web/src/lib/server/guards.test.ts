import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const { allowedApiPath, failure, sameOrigin } = await import("./guards");

const req = (method: string, headers: Record<string, string>) => ({ method, headers: new Headers(headers) }) as never;

describe("allowedApiPath", () => {
  it("only lets admin endpoints and the current user through", () => {
    expect(allowedApiPath("admin/vehicles")).toBe(true);
    expect(allowedApiPath("auth/me")).toBe(true);
    expect(allowedApiPath("student/campuses")).toBe(false);
    expect(allowedApiPath("auth/refresh")).toBe(false);
    expect(allowedApiPath("integrations/hunter/dataforward")).toBe(false);
    expect(allowedApiPath("admin/../auth/refresh")).toBe(false);
    expect(allowedApiPath("administrator")).toBe(false);
    expect(allowedApiPath("auth/me/other")).toBe(false);
  });
});

describe("sameOrigin", () => {
  it("acepta solo el mismo host en las mutaciones", () => {
    expect(sameOrigin(req("POST", { origin: "https://panel.example.test", host: "panel.example.test" }))).toBe(true);
    expect(sameOrigin(req("POST", { origin: "https://evil.example", host: "panel.example.test" }))).toBe(false);
    expect(sameOrigin(req("POST", { host: "panel.example.test" }))).toBe(false);
    expect(sameOrigin(req("POST", { origin: "null", host: "panel.example.test" }))).toBe(false);
    expect(sameOrigin(req("POST", { origin: "https://panel.example.test", "x-forwarded-host": "panel.example.test", host: "web:3001" }))).toBe(true);
  });
});

describe("failure", () => {
  it("traduce fallos de red de la API a 502 y 504", async () => {
    const down = Object.assign(new Error("x"), { name: "UpstreamError", timeout: false });
    const slow = Object.assign(new Error("x"), { name: "UpstreamError", timeout: true });
    expect(failure(down).status).toBe(502);
    expect(failure(slow).status).toBe(504);
    expect(failure(new Error("boom")).status).toBe(500);
  });
});
