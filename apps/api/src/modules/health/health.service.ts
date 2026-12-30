import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../config/app.config';
import { PrismaService } from '../../database/prisma.service';

@Injectable()
export class HealthService {
  constructor(
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
  ) {}

  /** El healthcheck de Docker espera 5 s: la respuesta debe salir antes aunque la base no conteste. */
  private static readonly DB_TIMEOUT_MS = 3_000;

  /** Salud del servicio. Responde 503 si la base no contesta: sin ella ninguna ruta funciona. */
  async check(): Promise<Record<string, string>> {
    await this.checkDb();
    const appConfig = this.configService.get<AppConfig>('app', { infer: true });
    const appName = appConfig?.appName ?? 'UPS GO API';

    return {
      status: 'ok',
      service: appName,
      timestamp: new Date().toISOString(),
    };
  }

  async checkDb(): Promise<Record<string, string>> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.prisma.$queryRaw`SELECT 1`,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Database timeout')), HealthService.DB_TIMEOUT_MS);
        }),
      ]);
      return {
        status: 'ok',
        database: 'connected',
      };
    } catch {
      throw new ServiceUnavailableException({
        status: 'error',
        database: 'disconnected',
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
