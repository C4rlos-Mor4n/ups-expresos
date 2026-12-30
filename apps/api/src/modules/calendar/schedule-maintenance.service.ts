import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Direction, Prisma, SchedulePublicationStatus } from '@prisma/client';
import { AppConfig } from '../../config/app.config';
import { PrismaService } from '../../database/prisma.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { guayaquilToday } from '../operational/operational-time.functions';
import { chunkRange, nextValidUntil, RENEWAL_MARGIN_DAYS, shiftCivilDate } from './schedule-dates.functions';
import { ScheduledDepartureMaterializerService } from './scheduled-departure-materializer.service';

const FIRST_RUN_DELAY_MS = 5_000;
const INTERVAL_MS = 3_600_000;

const isoDate = (value: Date): string => value.toISOString().slice(0, 10);
const databaseDate = (value: string): Date => new Date(`${value}T00:00:00.000Z`);
const errorText = (error: unknown): string => (error instanceof Error ? (error.stack ?? error.message) : String(error));

/**
 * Serializa los cambios de vigencia de una línea (varias instancias de la API, o el panel y el
 * mantenimiento a la vez). El candado se libera solo al terminar la transacción.
 */
export const lockLineCalendars = async (tx: Prisma.TransactionClient, serviceLineId: string): Promise<void> => {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`service-calendars:${serviceLineId}`}))`;
};

export type ScheduleMaintenanceResult = {
  renewed: number;
  created: number;
  /** Salidas existentes que ya no coinciden con el horario vigente (tienen asignaciones o son previas). */
  needsReview: number;
  /** Fechas sin resolver más líneas que fallaron. */
  errors: number;
};

/**
 * Mantiene los horarios vivos sin intervención manual: extiende los calendarios por vencer y
 * genera las salidas de los próximos días. Repetirlo no duplica ni borra nada.
 */
@Injectable()
export class ScheduleMaintenanceService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ScheduleMaintenanceService.name);
  private firstRun?: NodeJS.Timeout;
  private timer?: NodeJS.Timeout;
  private current?: Promise<void>;
  private stopping = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<AppConfig>,
    private readonly auditLogsService: AuditLogsService,
    private readonly materializer: ScheduledDepartureMaterializerService,
  ) {}

  private get horizonDays(): number {
    return this.config.get<AppConfig>('app', { infer: true })!.operations.scheduleHorizonDays ?? 0;
  }

  onModuleInit(): void {
    if (this.config.get<AppConfig>('app', { infer: true })!.nodeEnv === 'test') return;
    if (this.horizonDays === 0) {
      this.logger.warn('Schedule maintenance disabled (SCHEDULE_HORIZON_DAYS=0)');
      return;
    }
    // Fuera del arranque: la API debe responder /health aunque esto tarde o falle.
    this.firstRun = setTimeout(() => this.safeTick(), FIRST_RUN_DELAY_MS);
    this.timer = setInterval(() => this.safeTick(), INTERVAL_MS);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    if (this.firstRun) clearTimeout(this.firstRun);
    if (this.timer) clearInterval(this.timer);
    await this.current;
  }

  private safeTick(): void {
    if (this.current) return;
    this.current = this.run()
      .then(() => undefined)
      .catch((error: unknown) => this.logger.error('Schedule maintenance failed', errorText(error)))
      .finally(() => {
        this.current = undefined;
      });
  }

  async run(now = new Date()): Promise<ScheduleMaintenanceResult> {
    const today = guayaquilToday(now);
    const renewal = await this.renewCalendars(today);
    const generation = await this.generateDepartures(today);
    const result = {
      renewed: renewal.renewed,
      created: generation.created,
      needsReview: generation.needsReview,
      errors: renewal.errors + generation.errors,
    };
    this.logger.log(
      `Schedule maintenance today=${today} renewed=${result.renewed} created=${result.created} needsReview=${result.needsReview} errors=${result.errors}`,
    );
    return result;
  }

  private async renewCalendars(today: string): Promise<{ renewed: number; errors: number }> {
    const due = await this.prisma.serviceCalendar.findMany({
      where: {
        status: SchedulePublicationStatus.PUBLISHED,
        autoRenew: true,
        validUntil: {
          gte: databaseDate(shiftCivilDate(today, -RENEWAL_MARGIN_DAYS)),
          lte: databaseDate(shiftCivilDate(today, RENEWAL_MARGIN_DAYS)),
        },
      },
      select: { serviceLineId: true },
      distinct: ['serviceLineId'],
    });

    let renewed = 0;
    let errors = 0;
    for (const { serviceLineId } of due) {
      if (this.stopping) break;
      try {
        renewed += await this.renewLine(serviceLineId, today);
      } catch (error) {
        errors += 1;
        this.logger.error(`Calendar renewal failed line=${serviceLineId}`, errorText(error));
      }
    }
    return { renewed, errors };
  }

  private async renewLine(serviceLineId: string, today: string): Promise<number> {
    const renewals = await this.prisma.$transaction(async (tx) => {
      await lockLineCalendars(tx, serviceLineId);
      // Del más nuevo al más antiguo: si dos ya se solapaban, continúa solo el más reciente.
      const calendars = (
        await tx.serviceCalendar.findMany({
          where: { serviceLineId, status: SchedulePublicationStatus.PUBLISHED },
          orderBy: [{ validFrom: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }],
          select: { id: true, validFrom: true, validUntil: true, autoRenew: true },
        })
      ).map((calendar) => ({ ...calendar, validFrom: isoDate(calendar.validFrom), validUntil: isoDate(calendar.validUntil) }));

      const changes: Array<{ id: string; from: string; to: string }> = [];
      for (const calendar of calendars) {
        const to = calendar.autoRenew ? nextValidUntil(calendar, calendars, today) : null;
        if (!to) continue;
        await tx.serviceCalendar.update({ where: { id: calendar.id }, data: { validUntil: databaseDate(to) } });
        changes.push({ id: calendar.id, from: calendar.validUntil, to });
        calendar.validUntil = to;
      }
      return changes;
    });

    for (const { id, from, to } of renewals) {
      this.logger.log(`Calendar renewed id=${id} line=${serviceLineId} validUntil=${from} -> ${to}`);
      await this.auditLogsService.logAction(undefined, 'AUTO_RENEW', 'ServiceCalendar', id, { previousValidUntil: from, validUntil: to });
    }
    return renewals.length;
  }

  private async generateDepartures(today: string): Promise<Omit<ScheduleMaintenanceResult, 'renewed'>> {
    const toDate = shiftCivilDate(today, this.horizonDays);
    const lines = await this.prisma.serviceLine.findMany({
      where: { isActive: true, campus: { isActive: true } },
      select: {
        id: true,
        code: true,
        calendars: {
          where: {
            status: SchedulePublicationStatus.PUBLISHED,
            validFrom: { lte: databaseDate(toDate) },
            validUntil: { gte: databaseDate(today) },
          },
          select: { validFrom: true, validUntil: true },
          orderBy: { validFrom: 'asc' },
        },
      },
    });

    const totals = { created: 0, needsReview: 0, errors: 0 };
    for (const line of lines) {
      if (this.stopping) break;
      // Solo fechas con calendario: una línea sin renovación automática no debe llenar el log de errores.
      const ranges = line.calendars.map(({ validFrom, validUntil }): [string, string] => [
        isoDate(validFrom) > today ? isoDate(validFrom) : today,
        isoDate(validUntil) < toDate ? isoDate(validUntil) : toDate,
      ]);
      const coveredUntil = ranges.reduce((latest, [, to]) => (to > latest ? to : latest), '');
      if (coveredUntil < toDate) {
        this.logger.warn(`Active line without a published calendar after ${coveredUntil || 'today'} line=${line.id} code=${line.code}`);
      }
      try {
        for (const direction of [Direction.IDA, Direction.RETORNO]) {
          for (const [from, to] of ranges.flatMap(([start, end]) => chunkRange(start, end))) {
            const result = await this.materializer.materialize({ serviceLineId: line.id, direction, fromDate: from, toDate: to });
            totals.created += result.created;
            totals.needsReview += result.existingDifferent + result.missingFromCurrentResolution;
            totals.errors += result.errors;
          }
        }
      } catch (error) {
        totals.errors += 1;
        this.logger.error(`Departure generation failed line=${line.id}`, errorText(error));
      }
    }
    return totals;
  }
}
