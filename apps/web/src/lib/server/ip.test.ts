import { describe, expect, it } from "vitest";
import { pickClientIp } from "./ip";

describe("pickClientIp", () => {
  it("usa la IP pública más a la derecha y no la que inventa el cliente", () => {
    expect(pickClientIp("1.2.3.4, 190.15.20.30")).toBe("190.15.20.30");
    expect(pickClientIp("190.15.20.30, 172.18.0.5")).toBe("190.15.20.30");
    expect(pickClientIp("190.15.20.30, 100.64.1.2, 10.0.0.3")).toBe("190.15.20.30");
  });

  it("devuelve la primera entrada cuando todas son privadas y null sin cabecera", () => {
    expect(pickClientIp("10.0.0.2, 192.168.1.5")).toBe("10.0.0.2");
    expect(pickClientIp("")).toBeNull();
    expect(pickClientIp(null)).toBeNull();
  });

  it("reconoce rangos privados IPv6 y de enlace local", () => {
    expect(pickClientIp("2800:1000::5, fd12:3456::1, fe80::1")).toBe("2800:1000::5");
    expect(pickClientIp("8.8.8.8, ::ffff:172.17.0.2, 169.254.1.1")).toBe("8.8.8.8");
  });
});
