import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { Public } from '../../../common/decorators/public.decorator';
import { TrackingService } from '../tracking.service';
import {
  coerceHunterBody,
  HunterKind,
  HunterPayloadError,
  normalizeHunterPayload,
  NormalizedTrackingReport,
} from './hunter-payload';

/** Máximo de reportes por POST (Hunter envía uno por evento; se toleran lotes pequeños). */
const MAX_REPORTS_PER_REQUEST = 50;

/**
 * Cuerpos rechazados que se registran por minuto. Si Hunter cambia el contrato, TODA la flota empieza a
 * recibir 400: unos pocos ejemplos bastan para ajustarlo y el resto solo llenaría el disco de logs.
 */
const MAX_REJECTED_BODIES_PER_MINUTE = 10;

/** Una sola línea imprimible: un cuerpo con saltos de línea no puede simular otras entradas del log. */
function forLog(value: string, max: number): string {
  return value.slice(0, max).replace(/[\u0000-\u001f\u007f]+/g, ' ');
}

/** `::ffff:1.2.3.4` (conexión IPv4 sobre un socket dual) → `1.2.3.4`, como se escribe en la lista. */
function plainIp(ip: string | undefined): string {
  return (ip ?? '').toLowerCase().replace(/^::ffff:/, '');
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** API key: header `X-API-Key` (recomendado), `Authorization: Bearer` o `?api_key=` si solo se configura una URL. */
function presentedApiKey(request: Request): string | null {
  const header = request.headers['x-api-key'];
  if (typeof header === 'string' && header) return header;
  const auth = request.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice(7);
  const query = request.query.api_key;
  return typeof query === 'string' && query ? query : null;
}

/**
 * Webhook server-to-server de Hunter DataForward (eventos y alertas AVL).
 *
 * Seguridad:
 * - API key (`HUNTER_WEBHOOK_TOKEN`) en `X-API-Key`, `Authorization: Bearer` o `?api_key=`.
 *   Sin API key configurada el endpoint responde 503.
 * - IP de origen opcional (`HUNTER_ALLOWED_IPS`).
 * - Solo se aceptan los campos documentados por Hunter, con tipos válidos y una fecha razonable
 *   (no futura, no más de 7 días atrás); cualquier otra cosa → 400.
 * - Límite propio de 1200 solicitudes/min (toda la flota llega desde la plataforma de Hunter).
 */
@ApiExcludeController()
@Public()
@Throttle({ default: { limit: 1200, ttl: 60_000 } })
@Controller('integrations/hunter/dataforward')
export class HunterWebhookController {
  private readonly logger = new Logger(HunterWebhookController.name);
  private rejectedWindow = { startedAt: 0, count: 0 };

  constructor(private readonly tracking: TrackingService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  receiveAny(@Req() request: Request, @Body() body: unknown) {
    return this.receive(request, body);
  }

  @Post('events')
  @HttpCode(HttpStatus.OK)
  receiveEvents(@Req() request: Request, @Body() body: unknown) {
    return this.receive(request, body, 'EVENT');
  }

  @Post('alerts')
  @HttpCode(HttpStatus.OK)
  receiveAlerts(@Req() request: Request, @Body() body: unknown) {
    return this.receive(request, body, 'ALERT');
  }

  private authorize(request: Request): void {
    const { hunterWebhookToken, hunterAllowedIps } = this.tracking.settings;
    if (!hunterWebhookToken) {
      this.logger.error('Hunter webhook llamado pero HUNTER_WEBHOOK_TOKEN no está configurado (503)');
      throw new ServiceUnavailableException('Hunter integration is not configured');
    }
    if (hunterAllowedIps.length > 0 && !hunterAllowedIps.map(plainIp).includes(plainIp(request.ip))) {
      this.logger.warn(`Rejected Hunter webhook from non-allowed IP ${request.ip}`);
      throw new ForbiddenException('Source IP not allowed');
    }
    const token = presentedApiKey(request);
    if (!token || !safeEqual(token, hunterWebhookToken)) {
      // Nunca se registra la clave recibida, solo si faltó o no coincide.
      this.logger.warn(
        `Hunter webhook rechazado (401) ip=${request.ip} ${request.method} ${request.path} clave=${token ? 'no coincide' : 'ausente'}`,
      );
      throw new UnauthorizedException('Invalid API key');
    }
  }

  /** Deja una muestra (recortada) de los cuerpos rechazados para poder ajustar el contrato con Hunter. */
  private logRejectedBody(request: Request, body: unknown, reason: string): void {
    const now = Date.now();
    if (now - this.rejectedWindow.startedAt >= 60_000) {
      const omitted = this.rejectedWindow.count - MAX_REJECTED_BODIES_PER_MINUTE;
      if (omitted > 0) this.logger.warn(`Rejected Hunter payloads (400): ${omitted} más sin detallar`);
      this.rejectedWindow = { startedAt: now, count: 0 };
    }
    this.rejectedWindow.count += 1;
    if (this.rejectedWindow.count > MAX_REJECTED_BODIES_PER_MINUTE) return;

    // La API key viaja en cabecera o en la URL, nunca en el cuerpo.
    const raw = typeof body === 'string' ? body : (JSON.stringify(body) ?? '');
    this.logger.warn(
      `Rejected Hunter payload (400) ip=${request.ip} ${request.path} content-type=${forLog(request.headers['content-type'] ?? 'ausente', 100)}: ${forLog(reason, 300)} | cuerpo=${forLog(raw, 1000)}`,
    );
  }

  private async receive(request: Request, body: unknown, kind?: HunterKind) {
    this.authorize(request);

    let reports: NormalizedTrackingReport[];
    try {
      const items = coerceHunterBody(body);
      if (items.length > MAX_REPORTS_PER_REQUEST) {
        throw new HunterPayloadError(`At most ${MAX_REPORTS_PER_REQUEST} reports per request`);
      }
      reports = items.map((item) => normalizeHunterPayload(item, kind));
    } catch (error) {
      if (error instanceof HunterPayloadError) {
        this.logRejectedBody(request, body, error.message);
        throw new BadRequestException(error.message);
      }
      throw error;
    }

    const result = await this.tracking.ingest(reports);
    const first = reports[0];
    this.logger.log(
      `Hunter webhook ok ip=${request.ip} ${request.path} recibidos=${reports.length} aceptados=${result.accepted} repetidos=${result.duplicates}` +
        (first ? ` equipo=${first.externalId} hora=${first.occurredAt.toISOString()}` : ''),
    );
    return { received: reports.length, ...result };
  }
}
