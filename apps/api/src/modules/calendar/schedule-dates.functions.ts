import { MAX_SCHEDULED_DEPARTURE_MATERIALIZATION_DAYS } from './scheduled-departure-materializer.types';

/** Días antes (y después) del vencimiento en los que un calendario con autoRenew se extiende. */
export const RENEWAL_MARGIN_DAYS = 60;

/** Fechas civiles YYYY-MM-DD: la aritmética se hace en UTC, sin zona horaria ni horario de verano. */
export const shiftCivilDate = (isoDate: string, days: number): string => {
  const date = new Date(`${isoDate}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

/** Primer 31 de diciembre que queda más allá del margen de renovación contado desde `today`. */
export const renewalYearEnd = (today: string): string =>
  `${shiftCivilDate(today, RENEWAL_MARGIN_DAYS + 1).slice(0, 4)}-12-31`;

/** Parte un rango en tramos que respetan el máximo de días del materializador. */
export const chunkRange = (fromDate: string, toDate: string): Array<[string, string]> => {
  const chunks: Array<[string, string]> = [];
  let start = fromDate;
  while (start <= toDate) {
    const end = shiftCivilDate(start, MAX_SCHEDULED_DEPARTURE_MATERIALIZATION_DAYS - 1);
    chunks.push([start, end < toDate ? end : toDate]);
    start = shiftCivilDate(end, 1);
  }
  return chunks;
};

export type CalendarValidity = {
  id: string;
  validFrom: string;
  validUntil: string;
};

/**
 * Nueva fecha de fin de un calendario PUBLISHED por vencer (o vencido hace poco), o `null` si no
 * toca. Nunca invade a otro calendario publicado de la línea: se recorta al día anterior a su
 * inicio, porque dos calendarios vigentes el mismo día dejan la fecha sin resolver.
 */
export const nextValidUntil = (
  calendar: CalendarValidity,
  publishedInLine: CalendarValidity[],
  today: string,
): string | null => {
  if (
    calendar.validUntil < shiftCivilDate(today, -RENEWAL_MARGIN_DAYS) ||
    calendar.validUntil > shiftCivilDate(today, RENEWAL_MARGIN_DAYS)
  ) {
    return null;
  }

  let target = renewalYearEnd(today);
  for (const other of publishedInLine) {
    if (other.id === calendar.id || other.validUntil <= calendar.validUntil) continue;
    const limit = shiftCivilDate(other.validFrom, -1);
    if (limit < target) target = limit;
  }
  return target > calendar.validUntil && target >= today ? target : null;
};
