import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Direction, Prisma } from '@prisma/client';
import { AppConfig } from '../../config/app.config';
import { PrismaService } from '../../database/prisma.service';
import { guayaquilToday } from '../operational/operational-time.functions';
import { CalendarResolverService } from './calendar-resolver.service';
import { chunkRange, shiftCivilDate } from './schedule-dates.functions';
import { ScheduledDepartureMaterializerService } from './scheduled-departure-materializer.service';

export type RetainedDeparture = {
  id: string;
  serviceDate: string;
  scheduledTime: string;
  direction: Direction;
};

export type DepartureReconciliation = {
  /** Salidas sin asignaciones retiradas porque el horario vigente ya no las incluye. */
  removed: number;
  created: number;
  /** Salidas que ya no corresponden al horario pero tienen asignaciones: no se tocan. */
  retained: RetainedDeparture[];
};

const staleSelect = {
  id: true,
  sourceScheduleTimeId: true,
  serviceDate: true,
  scheduledTime: true,
  direction: true,
} satisfies Prisma.ScheduledDepartureSelect;

const isoDate = (value: Date): string => value.toISOString().slice(0, 10);
const databaseDate = (value: string): Date => new Date(`${value}T00:00:00.000Z`);

/** Agrupa fechas ordenadas en tramos consecutivos. */
const consecutiveRanges = (dates: string[]): Array<[string, string]> => {
  const ranges: Array<[string, string]> = [];
  for (const date of dates) {
    const last = ranges[ranges.length - 1];
    if (last && shiftCivilDate(last[1], 1) === date) last[1] = date;
    else ranges.push([date, date]);
  }
  return ranges;
};

/**
 * Ajusta las salidas YA generadas cuando cambia el horario publicado (feriado, calendario nuevo,
 * archivado). El materializador solo agrega; sin este paso el estudiante seguiría viendo salidas
 * que no se operan. Nunca toca fechas pasadas ni salidas con asignaciones.
 */
@Injectable()
export class DepartureReconcilerService {
  private readonly logger = new Logger(DepartureReconcilerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<AppConfig>,
    private readonly calendarResolver: CalendarResolverService,
    private readonly materializer: ScheduledDepartureMaterializerService,
  ) {}

  async reconcile(
    scope: { serviceLineId: string; fromDate?: string; toDate?: string },
    now = new Date(),
  ): Promise<DepartureReconciliation> {
    const { serviceLineId } = scope;
    const today = guayaquilToday(now);
    const horizonDays = this.config.get<AppConfig>('app', { infer: true })!.operations.scheduleHorizonDays ?? 0;
    const horizonEnd = horizonDays > 0 ? shiftCivilDate(today, horizonDays) : null;
    const fromDate = scope.fromDate && scope.fromDate > today ? scope.fromDate : today;

    const rows = await this.prisma.scheduledDeparture.findMany({
      where: {
        serviceLineId,
        serviceDate: { gte: databaseDate(fromDate), ...(scope.toDate ? { lte: databaseDate(scope.toDate) } : {}) },
      },
      select: staleSelect,
      orderBy: { serviceDate: 'asc' },
    });
    const rowsByScope = new Map<string, typeof rows>();
    for (const row of rows) {
      const key = `${isoDate(row.serviceDate)}|${row.direction}`;
      rowsByScope.set(key, [...(rowsByScope.get(key) ?? []), row]);
    }
    const lastRow = rows[rows.length - 1];
    const lastDate = lastRow ? isoDate(lastRow.serviceDate) : fromDate;
    const toDate = scope.toDate ?? (horizonEnd && horizonEnd > lastDate ? horizonEnd : lastDate);

    const staleIds: string[] = [];
    const datesToGenerate: Record<Direction, string[]> = { IDA: [], RETORNO: [] };
    for (let serviceDate = fromDate; serviceDate <= toDate; serviceDate = shiftCivilDate(serviceDate, 1)) {
      for (const direction of [Direction.IDA, Direction.RETORNO]) {
        const existing = rowsByScope.get(`${serviceDate}|${direction}`) ?? [];
        const insideHorizon = horizonEnd !== null && serviceDate <= horizonEnd;
        if (existing.length === 0 && !insideHorizon) continue;

        const resolution = await this.calendarResolver.resolveSchedule({ serviceLineId, direction, serviceDate });
        if (!resolution.ok && resolution.error.code !== 'NO_PUBLISHED_CALENDAR') {
          // Configuración ambigua o inválida: no se sabe qué salidas corresponden, no se toca nada.
          this.logger.warn(`Reconciliation skipped line=${serviceLineId} direction=${direction} date=${serviceDate} code=${resolution.error.code}`);
          continue;
        }
        const departures = resolution.ok ? resolution.value.departures : [];
        const expected = new Set(departures.map((departure) => departure.scheduleTimeId));
        staleIds.push(...existing.filter((row) => !expected.has(row.sourceScheduleTimeId)).map((row) => row.id));
        if (expected.size > 0) datesToGenerate[direction].push(serviceDate);
      }
    }

    const removed = await this.removeUnassigned(staleIds);
    const retained = staleIds.length > removed
      ? await this.prisma.scheduledDeparture.findMany({
          where: { id: { in: staleIds } },
          select: staleSelect,
          orderBy: [{ serviceDate: 'asc' }, { scheduledTime: 'asc' }],
        })
      : [];

    let created = 0;
    for (const direction of [Direction.IDA, Direction.RETORNO]) {
      for (const [rangeFrom, rangeTo] of consecutiveRanges(datesToGenerate[direction])) {
        for (const [from, to] of chunkRange(rangeFrom, rangeTo)) {
          created += (await this.materializer.materialize({ serviceLineId, direction, fromDate: from, toDate: to })).created;
        }
      }
    }

    if (removed > 0 || retained.length > 0) {
      this.logger.log(`Departures reconciled line=${serviceLineId} from=${fromDate} to=${toDate} removed=${removed} created=${created} retainedWithAssignments=${retained.length}`);
    }
    return {
      removed,
      created,
      retained: retained.map((row) => ({
        id: row.id,
        serviceDate: isoDate(row.serviceDate),
        scheduledTime: row.scheduledTime.toISOString().slice(11, 19),
        direction: row.direction,
      })),
    };
  }

  private async removeUnassigned(ids: string[]): Promise<number> {
    if (ids.length === 0) return 0;
    const remove = async (): Promise<number> =>
      (await this.prisma.scheduledDeparture.deleteMany({ where: { id: { in: ids }, serviceAssignments: { none: {} } } })).count;
    try {
      return await remove();
    } catch (error) {
      // Alguien asignó un bus entre la lectura y el borrado: la clave foránea lo impide. Al
      // repetir, esa salida ya cuenta como asignada y se conserva.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') return remove();
      throw error;
    }
  }
}
