import { useEffect, useState } from "react";
import { AppState } from "react-native";
import { clampPollSeconds, isRateLimited, nextDelayAfterFailure } from "@/utils/polling";

interface PollingState<T> {
  source: unknown;
  data: T | null;
  error: unknown;
  /** Instante (ms) de la última respuesta correcta. */
  updatedAt: number | null;
  /** Segundos entre la última respuesta correcta y el último fallo (null sin fallo o sin datos). */
  staleSeconds: number | null;
}

/**
 * Consulta periódica de un recurso "en vivo". Respeta el intervalo que sugiere el servidor,
 * se pausa cuando la app pasa a segundo plano y se detiene al desmontar la pantalla.
 * (Polling HTTP en lugar de WebSocket: funciona detrás de ngrok/proxies y basta para buses que
 * reportan cada pocos segundos; ver docs/api/tracking-hunter.md.)
 *
 * Garantías: nunca hay dos solicitudes en vuelo ni dos temporizadores; al fallar se alarga la
 * espera (con 429 se respeta `Retry-After`); los datos de un `fetcher` anterior no se muestran
 * con el nuevo; `error` se limpia solo con una respuesta correcta y `updatedAt` permite a la UI
 * avisar que los datos son viejos.
 *
 * `fetcher` e `intervalFrom` deben ser estables (useCallback / funciones de módulo).
 */
export function useLivePolling<T>(
  fetcher: (() => Promise<T>) | null,
  intervalFrom: (value: T) => number,
  fallbackSeconds = 15,
) {
  const [state, setState] = useState<PollingState<T>>({
    source: null,
    data: null,
    error: null,
    updatedAt: null,
    staleSeconds: null,
  });

  useEffect(() => {
    if (!fetcher) return;
    let disposed = false;
    let inFlight = false;
    let visible = AppState.currentState !== "background" && AppState.currentState !== "inactive";
    let failures = 0;
    let blockedUntil = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const clearTimer = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const schedule = (seconds: number) => {
      clearTimer();
      if (!disposed && visible) timer = setTimeout(() => void poll(), seconds * 1000);
    };

    const poll = async () => {
      clearTimer();
      if (disposed || !visible || inFlight) return;
      inFlight = true;
      try {
        const value = await fetcher();
        if (disposed) return;
        failures = 0;
        blockedUntil = 0;
        setState({ source: fetcher, data: value, error: null, updatedAt: Date.now(), staleSeconds: null });
        schedule(clampPollSeconds(intervalFrom(value)));
      } catch (requestError) {
        if (disposed) return;
        failures += 1;
        const failedAt = Date.now();
        setState((previous) => {
          const same = previous.source === fetcher;
          const updatedAt = same ? previous.updatedAt : null;
          return {
            source: fetcher,
            data: same ? previous.data : null,
            error: requestError,
            updatedAt,
            staleSeconds: updatedAt === null ? null : Math.max(0, (failedAt - updatedAt) / 1000),
          };
        });
        const delay = nextDelayAfterFailure(requestError, fallbackSeconds, failures);
        blockedUntil = isRateLimited(requestError) ? failedAt + delay * 1000 : 0;
        schedule(delay);
      } finally {
        inFlight = false;
      }
    };

    void poll();
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") {
        visible = true;
        if (inFlight) return;
        // Tras un 429 se respeta la espera; en cualquier otro caso se actualiza de inmediato.
        const remaining = blockedUntil - Date.now();
        if (remaining > 0) schedule(remaining / 1000);
        else void poll();
      } else {
        visible = false;
        clearTimer();
      }
    });
    return () => {
      disposed = true;
      clearTimer();
      subscription.remove();
    };
  }, [fetcher, intervalFrom, fallbackSeconds]);

  const current = fetcher && state.source === fetcher ? state : null;
  return {
    data: current?.data ?? null,
    error: current?.error ?? null,
    updatedAt: current?.updatedAt ?? null,
    staleSeconds: current?.staleSeconds ?? null,
  };
}
