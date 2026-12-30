import { ExceptionFilter, Catch, ArgumentsHost, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Prisma } from '@prisma/client';

const INTERNAL_ERROR = 'Internal server error';

const DATABASE_UNAVAILABLE = {
  status: HttpStatus.SERVICE_UNAVAILABLE,
  message: 'Service temporarily unavailable',
};

/** Errores conocidos de Prisma con una respuesta HTTP propia; el resto es un 500. */
const PRISMA_ERRORS: Record<string, { status: number; message: string }> = {
  P2002: { status: HttpStatus.CONFLICT, message: 'Record already exists' },
  P2003: { status: HttpStatus.CONFLICT, message: 'Related record not found or in use' },
  P2025: { status: HttpStatus.NOT_FOUND, message: 'Record not found' },
  // Valor demasiado largo, fuera de rango o con formato imposible para la columna.
  P2000: { status: HttpStatus.BAD_REQUEST, message: 'Invalid value' },
  P2020: { status: HttpStatus.BAD_REQUEST, message: 'Invalid value' },
  P2023: { status: HttpStatus.BAD_REQUEST, message: 'Invalid value' },
  P2033: { status: HttpStatus.BAD_REQUEST, message: 'Invalid value' },
  // La base no responde, cerró la conexión o el pool está agotado: conviene reintentar.
  P1001: DATABASE_UNAVAILABLE,
  P1002: DATABASE_UNAVAILABLE,
  P1008: DATABASE_UNAVAILABLE,
  P1017: DATABASE_UNAVAILABLE,
  P2024: DATABASE_UNAVAILABLE,
};

function prismaError(exception: unknown): { status: number; message: string } | null {
  if (exception instanceof Prisma.PrismaClientInitializationError) return DATABASE_UNAVAILABLE;
  if (exception instanceof Prisma.PrismaClientKnownRequestError) return PRISMA_ERRORS[exception.code] ?? null;
  return null;
}

/** Errores de middlewares de Express (p. ej. cuerpo demasiado grande, 413): traen su propio código 4xx. */
function middlewareError(exception: unknown): { status: number; message: string } | null {
  if (!(exception instanceof Error)) return null;
  const { status, expose } = exception as Error & { status?: unknown; expose?: unknown };
  if (typeof status !== 'number' || status < 400 || status > 499 || expose !== true) return null;
  return { status, message: exception.message };
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();

    let status: number = HttpStatus.INTERNAL_SERVER_ERROR;
    let message = INTERNAL_ERROR;
    let errors: unknown = undefined;

    const known = prismaError(exception) ?? middlewareError(exception);

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const exceptionResponse = exception.getResponse();
      if (typeof exceptionResponse === 'object' && exceptionResponse !== null) {
        const resp = exceptionResponse as Record<string, unknown>;
        message = (resp['message'] as string) ?? exception.message;
        errors = resp['errors'] ?? undefined;
      } else if (typeof exceptionResponse === 'string') {
        message = exceptionResponse;
      }
    } else if (known) {
      ({ status, message } = known);
    }

    if (status >= 500) this.logServerError(exception, status, ctx.getRequest<Request>());
    // La respuesta ya empezó a enviarse: escribir de nuevo lanzaría otro error.
    if (response.headersSent) return;

    const body: Record<string, unknown> = {
      statusCode: status,
      message,
      timestamp: new Date().toISOString(),
    };
    if (errors !== undefined) {
      body['errors'] = errors;
    }

    response.status(status).json(body);
  }

  /** Registra método y ruta SIN la consulta: la URL del webhook puede llevar `?api_key=`. */
  private logServerError(exception: unknown, status: number, request: Request): void {
    const path = (request.originalUrl ?? '').split('?')[0]?.slice(0, 200);
    const where = `${status} ${request.method} ${path}`;
    if (exception instanceof HttpException && status !== 500) {
      this.logger.warn(`${where}: ${exception.message}`);
      return;
    }
    this.logger.error(where, exception instanceof Error ? exception.stack : String(exception));
  }
}
