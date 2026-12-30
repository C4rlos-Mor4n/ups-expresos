import { SetMetadata } from '@nestjs/common';

export interface RateLimitRule {
  /** `email`: campo `email` del cuerpo. `ip`: dirección del cliente. */
  by: 'email' | 'ip';
  limit: number;
  /** Ventana en milisegundos. */
  ttl: number;
}

export const RATE_LIMIT_KEY = 'rateLimitRules';

/**
 * Límites adicionales al general (`@Throttle`). Permite combinar uno estricto por correo con uno
 * holgado por IP en rutas públicas que usa todo el campus desde la misma dirección.
 */
export const RateLimit = (...rules: RateLimitRule[]) => SetMetadata(RATE_LIMIT_KEY, rules);
