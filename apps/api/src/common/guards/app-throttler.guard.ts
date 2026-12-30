import { ExecutionContext, Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { RATE_LIMIT_KEY, RateLimitRule } from '../decorators/rate-limit.decorator';
import type { JwtPayload } from '../types/jwt-payload.type';

/** Misma normalización que los DTO de autenticación: variantes del mismo correo comparten contador. */
function emailOf(body: unknown): string | null {
  const email = (body as { email?: unknown } | null | undefined)?.email;
  if (typeof email !== 'string') return null;
  return email.trim().toLowerCase() || null;
}

/**
 * Rate limiting por usuario autenticado y, sin sesión, por IP. Los estudiantes comparten la IP pública
 * del campus: contar por IP bloquearía a todos por el consumo de unos pocos.
 *
 * Debe registrarse DESPUÉS de JwtAuthGuard: `request.user` solo existe cuando Passport ya verificó la
 * firma y que la cuenta sigue activa, así que un token falsificado no crea un contador nuevo.
 */
@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  protected override async getTracker(request: Request & { user?: JwtPayload }): Promise<string> {
    const userId = request.user?.sub;
    return userId ? `user:${userId}` : this.ipOf(request);
  }

  /** La clase base agrupa IPv6 por /64: un solo cliente dispone de todas las direcciones de su bloque. */
  private async ipOf(request: Request): Promise<string> {
    return `ip:${await super.getTracker(request)}`;
  }

  private async trackerFor(by: RateLimitRule['by'], request: Request): Promise<string | null> {
    if (by === 'ip') return this.ipOf(request);
    const email = emailOf(request.body);
    if (!email || by === 'email') return email;
    return `${email}|${await this.ipOf(request)}`;
  }

  override async canActivate(context: ExecutionContext): Promise<boolean> {
    await super.canActivate(context);

    const rules = this.reflector.getAllAndOverride<RateLimitRule[] | undefined>(RATE_LIMIT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!rules) return true;

    const request = context.switchToHttp().getRequest<Request>();
    const response = context.switchToHttp().getResponse<Response>();
    for (const { by, limit, ttl } of rules) {
      const tracker = await this.trackerFor(by, request);
      // Sin correo utilizable no hay nada que contar: la validación del DTO responderá 400.
      if (!tracker) continue;
      const name = `${by}-${ttl}`;
      const key = this.generateKey(context, tracker, name);
      const record = await this.storageService.increment(key, ttl, limit, ttl, name);
      if (record.isBlocked) {
        response.header('Retry-After', String(record.timeToBlockExpire));
        await this.throwThrottlingException(context, { limit, ttl, key, tracker, ...record });
      }
    }
    return true;
  }
}
