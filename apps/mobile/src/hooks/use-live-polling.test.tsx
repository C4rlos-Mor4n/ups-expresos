import React from "react";
import { act, create } from "react-test-renderer";
import { AppState } from "react-native";
import { AxiosError } from "axios";
import { useLivePolling } from "./use-live-polling";

type Listener = (state: string) => void;
let appStateListener: Listener | null = null;

const interval = () => 10;
let latest: ReturnType<typeof useLivePolling<number>> | null = null;

function Harness({ fetcher }: { fetcher: (() => Promise<number>) | null }) {
  const result = useLivePolling<number>(fetcher, interval);
  React.useEffect(() => {
    latest = result;
  });
  return null;
}

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
  });
};

describe("useLivePolling", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    latest = null;
    appStateListener = null;
    jest.spyOn(AppState, "addEventListener").mockImplementation(((_: string, cb: Listener) => {
      appStateListener = cb;
      return { remove: jest.fn() };
    }) as never);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("no solapa solicitudes ni duplica temporizadores al volver a primer plano", async () => {
    let resolve!: (value: number) => void;
    const fetcher = jest.fn(() => new Promise<number>((r) => { resolve = r; }));
    let tree!: ReturnType<typeof create>;
    await act(async () => {
      tree = create(<Harness fetcher={fetcher} />);
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    // Segundo plano y primer plano mientras la primera solicitud sigue en vuelo.
    act(() => appStateListener?.("background"));
    act(() => appStateListener?.("active"));
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => resolve(1));
    expect(latest?.data).toBe(1);
    await act(async () => { jest.advanceTimersByTime(10_000); });
    expect(fetcher).toHaveBeenCalledTimes(2);
    await act(async () => { tree.unmount(); });
  });

  it("para en segundo plano y no consulta tras desmontar", async () => {
    const fetcher = jest.fn(async () => 1);
    let tree!: ReturnType<typeof create>;
    await act(async () => { tree = create(<Harness fetcher={fetcher} />); });
    act(() => appStateListener?.("background"));
    await act(async () => { jest.advanceTimersByTime(60_000); });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => { tree.unmount(); });
    await act(async () => { jest.advanceTimersByTime(60_000); });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("con 429 espera al menos 60 s y conserva el último dato con el error", async () => {
    const tooMany = new AxiosError("429", undefined, undefined, undefined, {
      status: 429, data: {}, statusText: "", headers: {}, config: { headers: {} } as never,
    });
    const fetcher = jest.fn().mockResolvedValueOnce(7).mockRejectedValue(tooMany);
    let tree!: ReturnType<typeof create>;
    await act(async () => { tree = create(<Harness fetcher={fetcher} />); });
    await act(async () => { jest.advanceTimersByTime(10_000); });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(latest?.data).toBe(7);
    expect(latest?.error).toBe(tooMany);
    await act(async () => { jest.advanceTimersByTime(59_000); });
    expect(fetcher).toHaveBeenCalledTimes(2);
    await act(async () => { jest.advanceTimersByTime(2_000); });
    expect(fetcher).toHaveBeenCalledTimes(3);
    await act(async () => { tree.unmount(); });
  });

  it("no muestra datos de un fetcher anterior", async () => {
    const first = jest.fn(async () => 1);
    const second = jest.fn(() => new Promise<number>(() => {}));
    let tree!: ReturnType<typeof create>;
    await act(async () => { tree = create(<Harness fetcher={first} />); });
    expect(latest?.data).toBe(1);
    await act(async () => { tree.update(<Harness fetcher={second} />); });
    await flush();
    expect(latest?.data).toBeNull();
    await act(async () => { tree.unmount(); });
  });
});
