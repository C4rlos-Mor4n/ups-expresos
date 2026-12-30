import { AxiosError } from "axios";
import {
  clampPollSeconds,
  getRetryAfterSeconds,
  nextDelayAfterFailure,
} from "./polling";

function httpError(status: number, headers: Record<string, string> = {}) {
  return new AxiosError("fail", undefined, undefined, undefined, {
    status,
    data: {},
    statusText: "",
    headers,
    config: { headers: {} } as never,
  });
}

describe("getRetryAfterSeconds", () => {
  it("lee segundos y fechas HTTP", () => {
    expect(getRetryAfterSeconds(httpError(429, { "retry-after": "30" }))).toBe(30);
    const now = Date.parse("2027-01-01T00:00:00Z");
    expect(
      getRetryAfterSeconds(httpError(429, { "retry-after": "Fri, 01 Jan 2027 00:01:00 GMT" }), now),
    ).toBe(60);
  });

  it("devuelve null sin cabecera o sin respuesta", () => {
    expect(getRetryAfterSeconds(httpError(429))).toBeNull();
    expect(getRetryAfterSeconds(new Error("x"))).toBeNull();
    expect(getRetryAfterSeconds(httpError(429, { "retry-after": "mañana" }))).toBeNull();
  });
});

describe("nextDelayAfterFailure", () => {
  it("con 429 espera al menos 60 s y respeta un Retry-After mayor", () => {
    expect(nextDelayAfterFailure(httpError(429), 10, 1)).toBe(60);
    expect(nextDelayAfterFailure(httpError(429, { "retry-after": "120" }), 10, 1)).toBe(120);
  });

  it("con otros fallos retrocede de forma exponencial con tope de 120 s", () => {
    expect(nextDelayAfterFailure(new Error("net"), 10, 1)).toBe(10);
    expect(nextDelayAfterFailure(new Error("net"), 10, 2)).toBe(20);
    expect(nextDelayAfterFailure(new Error("net"), 10, 10)).toBe(120);
  });

  it("acota el intervalo sugerido por el servidor", () => {
    expect(clampPollSeconds(0)).toBe(5);
    expect(clampPollSeconds(100000)).toBe(300);
    expect(clampPollSeconds(NaN)).toBe(5);
  });
});
