import api, { API_BASE_URL, invalidateSessionEpoch, setOnSessionExpired, setOnTokensRotated, validateApiUrl } from "./client";
import * as SecureStore from "expo-secure-store";
import axios, { AxiosAdapter, AxiosError, AxiosHeaders, AxiosResponse, InternalAxiosRequestConfig } from "axios";

jest.mock("expo-secure-store", () => ({
  getItemAsync: jest.fn(),
  setItemAsync: jest.fn(),
  deleteItemAsync: jest.fn(),
}));

const mockGetItem = SecureStore.getItemAsync as jest.Mock;
const mockSetItem = SecureStore.setItemAsync as jest.Mock;
const mockDeleteItem = SecureStore.deleteItemAsync as jest.Mock;

type MockAdapterResult = { data: unknown; status: number };
type MockAdapterFailure = { status?: number; data?: unknown };

function isMockAdapterFailure(value: unknown): value is MockAdapterFailure {
  return typeof value === "object" && value !== null;
}

function axiosResponse<T>(data: T, config: InternalAxiosRequestConfig): AxiosResponse<T> {
  return { data, status: 200, statusText: "OK", headers: {}, config };
}

const refreshRequestConfig: InternalAxiosRequestConfig = { headers: new AxiosHeaders() };

// Adaptador mock: permite ejercitar los interceptores sin red real.
function mockAdapter(handler: (config: InternalAxiosRequestConfig) => Promise<MockAdapterResult>) {
  const adapter: AxiosAdapter = async (config) => {
    try {
      const result = await handler(config);
      return {
        data: result.data,
        status: result.status,
        statusText: "OK",
        headers: {},
        config,
      };
    } catch (error: unknown) {
      const failure = isMockAdapterFailure(error) ? error : {};
      return Promise.reject(new AxiosError("Mock request failed", undefined, config, undefined, {
        data: failure.data,
        status: failure.status ?? 500,
        statusText: "Mock error",
        headers: {},
        config,
      }));
    }
  };
  api.defaults.adapter = adapter;
}

describe("HTTP client", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetItem.mockReset();
    mockSetItem.mockReset();
    mockDeleteItem.mockReset();
  });

  it("exposes the configured API base URL", () => {
    expect(API_BASE_URL).toBe(process.env.EXPO_PUBLIC_API_URL);
  });

  it("injects the Bearer token from SecureStore", async () => {
    mockGetItem.mockResolvedValue("the-access-token");
    mockAdapter(async (config) => {
      expect(config.headers.Authorization).toBe("Bearer the-access-token");
      return { data: { ok: true }, status: 200 };
    });

    await api.get("/student/campuses");
  });

  it("does not add Authorization when there is no token", async () => {
    mockGetItem.mockResolvedValue(null);
    mockAdapter(async (config) => {
      expect(config.headers.Authorization).toBeUndefined();
      return { data: { ok: true }, status: 200 };
    });
    await api.get("/student/campuses");
  });

  it("refreshes once and retries the original request on 401", async () => {
    mockGetItem
      .mockResolvedValueOnce("expired-token") // request interceptor (original)
      .mockResolvedValueOnce("refresh-token") // refreshAccessToken
      .mockResolvedValueOnce("new-token"); // request interceptor (retry)

    const postSpy = jest.spyOn(axios, "post").mockResolvedValue(
      axiosResponse({ accessToken: "new-token", refreshToken: "new-refresh-token" }, refreshRequestConfig),
    );

    let calls = 0;
    mockAdapter(async (config) => {
      calls += 1;
      if (calls === 1) throw { status: 401, data: { message: "Unauthorized" } };
      expect(config.headers.Authorization).toBe("Bearer new-token");
      return { data: { ok: true }, status: 200 };
    });

    const res = await api.get("/student/campuses");
    expect(res.data).toEqual({ ok: true });
    expect(postSpy).toHaveBeenCalledTimes(1);
    // La rotación persiste tanto el nuevo access como el nuevo refresh token.
    expect(mockSetItem).toHaveBeenCalledWith("access_token", "new-token");
    expect(mockSetItem).toHaveBeenCalledWith("refresh_token", "new-refresh-token");
    postSpy.mockRestore();
  });

  it("notifies AuthContext of the rotated tokens so React state stays in sync", async () => {
    mockGetItem
      .mockResolvedValueOnce("expired-token") // request interceptor (original)
      .mockResolvedValueOnce("refresh-token") // refreshAccessToken
      .mockResolvedValueOnce("new-token"); // request interceptor (retry)

    const postSpy = jest.spyOn(axios, "post").mockResolvedValue(
      axiosResponse({ accessToken: "new-token", refreshToken: "new-refresh-token" }, refreshRequestConfig),
    );

    const onRotated = jest.fn();
    setOnTokensRotated(onRotated);

    let calls = 0;
    mockAdapter(async () => {
      calls += 1;
      if (calls === 1) throw { status: 401, data: { message: "Unauthorized" } };
      return { data: { ok: true }, status: 200 };
    });

    await api.get("/student/campuses");
    expect(onRotated).toHaveBeenCalledWith("new-token", "new-refresh-token");
    setOnTokensRotated(null);
    postSpy.mockRestore();
  });

  it("clears the session and notifies when refresh fails", async () => {
    mockGetItem
      .mockResolvedValueOnce("expired-token")
      .mockResolvedValueOnce(null); // refreshAccessToken: no refresh token

    const onExpired = jest.fn();
    setOnSessionExpired(onExpired);

    mockAdapter(async () => {
      throw { status: 401, data: { message: "Unauthorized" } };
    });

    await expect(api.get("/student/campuses")).rejects.toBeTruthy();
    expect(mockDeleteItem).toHaveBeenCalledWith("access_token");
    expect(mockDeleteItem).toHaveBeenCalledWith("refresh_token");
    expect(mockDeleteItem).toHaveBeenCalledWith("user");
    expect(onExpired).toHaveBeenCalled();
  });

  it("keeps the session when the refresh fails for a transient reason (offline / 5xx / 429)", async () => {
    for (const failure of [
      new AxiosError("Network Error", "ERR_NETWORK"),
      new AxiosError("boom", undefined, undefined, undefined, {
        status: 503, data: {}, statusText: "", headers: {}, config: refreshRequestConfig,
      }),
      new AxiosError("slow down", undefined, undefined, undefined, {
        status: 429, data: {}, statusText: "", headers: {}, config: refreshRequestConfig,
      }),
    ]) {
      mockGetItem.mockReset();
      mockDeleteItem.mockReset();
      mockGetItem.mockResolvedValueOnce("expired-token").mockResolvedValueOnce("refresh-token");
      const onExpired = jest.fn();
      setOnSessionExpired(onExpired);
      const postSpy = jest.spyOn(axios, "post").mockRejectedValue(failure);
      mockAdapter(async () => {
        throw { status: 401, data: { message: "Unauthorized" } };
      });

      await expect(api.get("/student/campuses")).rejects.toBeTruthy();
      expect(mockDeleteItem).not.toHaveBeenCalled();
      expect(onExpired).not.toHaveBeenCalled();
      postSpy.mockRestore();
    }
  });

  it("clears the session when the refresh endpoint rejects the token (401)", async () => {
    mockGetItem.mockResolvedValueOnce("expired-token").mockResolvedValueOnce("revoked-refresh");
    const onExpired = jest.fn();
    setOnSessionExpired(onExpired);
    const postSpy = jest.spyOn(axios, "post").mockRejectedValue(
      new AxiosError("Unauthorized", undefined, undefined, undefined, {
        status: 401, data: {}, statusText: "", headers: {}, config: refreshRequestConfig,
      }),
    );
    mockAdapter(async () => {
      throw { status: 401, data: { message: "Unauthorized" } };
    });

    await expect(api.get("/student/campuses")).rejects.toBeTruthy();
    expect(mockDeleteItem).toHaveBeenCalledWith("refresh_token");
    expect(onExpired).toHaveBeenCalled();
    postSpy.mockRestore();
  });

  it("does not write tokens when the session was closed while the refresh was in flight", async () => {
    mockGetItem.mockResolvedValueOnce("expired-token").mockResolvedValueOnce("refresh-token");
    let release!: (value: never) => void;
    const postSpy = jest.spyOn(axios, "post").mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }) as Promise<never>,
    );
    mockAdapter(async () => {
      throw { status: 401, data: { message: "Unauthorized" } };
    });

    const request = api.get("/student/campuses");
    await new Promise((resolve) => setTimeout(resolve, 0));
    invalidateSessionEpoch(); // logout durante el refresh
    release(axiosResponse({ accessToken: "late-a", refreshToken: "late-r" }, refreshRequestConfig) as never);
    await expect(request).rejects.toBeTruthy();
    expect(mockSetItem).not.toHaveBeenCalledWith("access_token", "late-a");
    postSpy.mockRestore();
  });

  it("shares a single in-flight refresh across simultaneous 401s", async () => {
    // Primer request: access token. refreshAccessToken: refresh token.
    mockGetItem
      .mockResolvedValueOnce("expired-token") // request interceptor (req A)
      .mockResolvedValueOnce("expired-token") // request interceptor (req B)
      .mockResolvedValueOnce("refresh-token") // refreshAccessToken (single)
      .mockResolvedValueOnce("new-token") // retry interceptor (A)
      .mockResolvedValueOnce("new-token"); // retry interceptor (B)

    const postSpy = jest.spyOn(axios, "post").mockResolvedValue(
      axiosResponse({ accessToken: "new-token", refreshToken: "new-refresh-token" }, refreshRequestConfig),
    );

    let calls = 0;
    mockAdapter(async (config) => {
      calls += 1;
      if (calls <= 2) throw { status: 401, data: { message: "Unauthorized" } };
      expect(config.headers.Authorization).toBe("Bearer new-token");
      return { data: { ok: true }, status: 200 };
    });

    const [resA, resB] = await Promise.all([
      api.get("/student/campuses"),
      api.get("/student/campuses"),
    ]);

    expect(resA.data).toEqual({ ok: true });
    expect(resB.data).toEqual({ ok: true });
    // Solo un refresh compartido para ambos 401 simultáneos.
    expect(postSpy).toHaveBeenCalledTimes(1);
    postSpy.mockRestore();
  });

  it("handles network errors without a response", async () => {
    mockAdapter(async () => {
      throw { isAxiosError: true, message: "Network Error" };
    });
    await expect(api.get("/student/campuses")).rejects.toBeTruthy();
  });
});

describe("HTTP client — logout retry after expired access (RC2)", () => {
  it("retries /auth/logout with the rotated tokens (Bearer A3 + refreshToken R3)", async () => {
    // SecureStore: access A2 (expirado), refresh R2 (vigente antes del refresh).
    // Secuencia de getItemAsync:
    //  1. request interceptor del logout inicial → access_token → A2
    //  2. refreshAccessToken → refresh_token → R2
    //  3. request interceptor del retry logout → access_token → A3
    mockGetItem
      .mockResolvedValueOnce("A2")
      .mockResolvedValueOnce("R2")
      .mockResolvedValueOnce("A3");

    // El refresh responde con la sesión rotada A3/R3.
    const postSpy = jest.spyOn(axios, "post").mockResolvedValue(
      axiosResponse({ accessToken: "A3", refreshToken: "R3" }, refreshRequestConfig),
    );

    let calls = 0;
    mockAdapter(async (config) => {
      calls += 1;
      const body = JSON.parse(config.data);
      if (calls === 1) {
        // Logout inicial: sesión anterior (A2 + R2), access expirado → 401.
        expect(config.headers.Authorization).toBe("Bearer A2");
        expect(body.refreshToken).toBe("R2");
        throw { status: 401, data: { message: "Unauthorized" } };
      }
      // Retry del logout: debe revocar la sesión ROTADA (A3 + R3), no la anterior.
      expect(config.headers.Authorization).toBe("Bearer A3");
      expect(body.refreshToken).toBe("R3");
      return { data: { message: "Logged out" }, status: 200 };
    });

    await api.post("/auth/logout", { refreshToken: "R2" });

    // Un único refresh compartido para todo el flujo.
    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(postSpy).toHaveBeenCalledWith(
      expect.any(String),
      { refreshToken: "R2" },
      expect.any(Object),
    );

    // La rotación quedó persistida.
    expect(mockSetItem).toHaveBeenCalledWith("access_token", "A3");
    expect(mockSetItem).toHaveBeenCalledWith("refresh_token", "R3");
    // El logout inicial + el retry = 2 envíos.
    expect(calls).toBe(2);
    postSpy.mockRestore();
  });
});

describe("validateApiUrl (fail-fast config)", () => {
  it("accepts a valid absolute http URL", () => {
    expect(validateApiUrl("https://api.example.com")).toBe("https://api.example.com");
  });

  it("accepts a valid absolute https URL", () => {
    expect(validateApiUrl("http://10.0.2.2:3000")).toBe("http://10.0.2.2:3000");
  });

  it("throws for a missing URL", () => {
    expect(() => validateApiUrl(undefined)).toThrow(/EXPO_PUBLIC_API_URL/);
  });

  it("throws for an empty URL", () => {
    expect(() => validateApiUrl("")).toThrow(/EXPO_PUBLIC_API_URL/);
  });

  it("throws for a non-absolute / non-http(s) URL", () => {
    expect(() => validateApiUrl("/relative/path")).toThrow(/EXPO_PUBLIC_API_URL/);
    expect(() => validateApiUrl("ftp://example.com")).toThrow(/EXPO_PUBLIC_API_URL/);
  });
});
