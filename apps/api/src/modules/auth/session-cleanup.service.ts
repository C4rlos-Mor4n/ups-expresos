import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../config/app.config';
import { PrismaService } from '../../database/prisma.service';

const CLEANUP_INTERVAL_MS = 3_600_000;
/** Días que se conserva una sesión vencida o revocada (y un OTP vencido) para diagnóstico. */
export const SESSION_RETENTION_DAYS = 7;

/**
 * Cada renovación del token crea una fila en `sessions` (una cada 15 min por persona activa): sin
 * limpieza la tabla crece sin límite.
 */
@Injectable()
export class SessionCleanupService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SessionCleanupService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<AppConfig>,
  ) {}

  onModuleInit(): void {
    if (this.config.get<AppConfig>('app', { infer: true })?.nodeEnv === 'test') return;
    this.timer = setInterval(() => void this.safePurge(), CLEANUP_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async safePurge(): Promise<void> {
    try {
      await this.purge();
    } catch (error) {
      this.logger.error('Session cleanup failed', error instanceof Error ? error.stack : String(error));
    }
  }

  /**
   * Borra lo vencido o revocado hace más de SESSION_RETENTION_DAYS. La sesión más reciente de cada
   * usuario se conserva siempre: de ella sale el "último ingreso" del panel.
   */
  async purge(now = new Date()): Promise<{ sessions: number; codes: number }> {
    const cutoff = new Date(now.getTime() - SESSION_RETENTION_DAYS * 86_400_000).toISOString();
    // Las columnas son `timestamp` sin zona en UTC: el corte se pasa como texto UTC para que no
    // intervenga la zona horaria de la conexión.
    const sessions = await this.prisma.$executeRaw`
      DELETE FROM "sessions" s
      WHERE (s."expiresAt" < ${cutoff}::timestamp OR s."revokedAt" < ${cutoff}::timestamp)
        AND EXISTS (
          SELECT 1 FROM "sessions" n WHERE n."userId" = s."userId" AND n."createdAt" > s."createdAt"
        )`;
    const { count: codes } = await this.prisma.authVerificationCode.deleteMany({
      where: { expiresAt: { lt: new Date(cutoff) } },
    });
    if (sessions || codes) this.logger.log(`Purged ${sessions} old sessions and ${codes} expired codes`);
    return { sessions, codes };
  }
}
