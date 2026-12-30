import { Injectable } from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';

interface Window {
  hits: number;
  expiresAt: number;
}

type ThrottlerStorageRecord = Awaited<ReturnType<ThrottlerStorage['increment']>>;

const SWEEP_INTERVAL_MS = 60_000;

/**
 * Contadores de rate limiting en memoria, por ventana fija.
 *
 * Reemplaza al almacenamiento por defecto de @nestjs/throttler (6.5.0) porque aquel:
 * - al vencer el bloqueo de UNA clave cancela los temporizadores de TODAS, y los contadores de los
 *   demás usuarios ya no bajan hasta que también se bloquean;
 * - nunca borra claves, así que la memoria crece con cada IP, usuario o correo distinto.
 *
 * Sirve para una sola instancia de la API: con varias réplicas cada una contaría por separado y
 * haría falta un almacenamiento compartido (p. ej. Redis).
 */
@Injectable()
export class MemoryThrottlerStorage implements ThrottlerStorage {
  private readonly windows = new Map<string, Window>();
  private nextSweepAt = 0;

  /** Una clave que supera el límite queda bloqueada hasta que termina su ventana. */
  increment(key: string, ttl: number, limit: number): Promise<ThrottlerStorageRecord> {
    const now = Date.now();
    this.sweep(now);

    let window = this.windows.get(key);
    if (!window || window.expiresAt <= now) {
      window = { hits: 0, expiresAt: now + ttl };
      this.windows.set(key, window);
    }
    window.hits += 1;

    const secondsLeft = Math.ceil((window.expiresAt - now) / 1000);
    const isBlocked = window.hits > limit;
    return Promise.resolve({
      totalHits: window.hits,
      timeToExpire: secondsLeft,
      isBlocked,
      timeToBlockExpire: isBlocked ? secondsLeft : 0,
    });
  }

  get size(): number {
    return this.windows.size;
  }

  private sweep(now: number): void {
    if (now < this.nextSweepAt) return;
    this.nextSweepAt = now + SWEEP_INTERVAL_MS;
    for (const [key, window] of this.windows) {
      if (window.expiresAt <= now) this.windows.delete(key);
    }
  }
}
