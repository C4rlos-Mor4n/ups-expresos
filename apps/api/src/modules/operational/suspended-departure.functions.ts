import {
  Direction,
  Prisma,
  ServiceAssignmentStatus,
  ServiceExceptionEffect,
  ServiceExceptionStatus,
} from "@prisma/client";

/**
 * Salidas suspendidas por un día sin servicio (feriado): su calendario tiene un NO_SERVICE publicado
 * para esa fecha y no les queda ninguna asignación activa ni recorrido.
 *
 * Al publicar un feriado se borran las salidas sin asignaciones, pero las que tuvieron una (aunque
 * esté cancelada) se conservan por la clave foránea. El estudiante no debe verlas. Si la asignación
 * sigue ASSIGNED la salida se muestra: la administración decidió mantener ese servicio.
 *
 * Como en CalendarResolver, una excepción de la dirección manda sobre la general del mismo día.
 */
export function suspendedDepartureWhere(
  serviceDate: Date,
  direction: Direction,
): Prisma.ScheduledDepartureWhereInput {
  const published = { serviceDate, status: ServiceExceptionStatus.PUBLISHED };
  const effect = ServiceExceptionEffect.NO_SERVICE;
  return {
    serviceDate,
    direction,
    serviceAssignments: {
      none: {
        OR: [
          { status: ServiceAssignmentStatus.ASSIGNED },
          { serviceRun: { isNot: null } },
        ],
      },
    },
    OR: [
      {
        serviceCalendar: {
          exceptions: { some: { ...published, effect, direction } },
        },
      },
      {
        serviceCalendar: {
          exceptions: { some: { ...published, effect, direction: null } },
          NOT: { exceptions: { some: { ...published, direction } } },
        },
      },
    ],
  };
}
