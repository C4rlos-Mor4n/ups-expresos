# Modelo de dominio

Fuente de verdad: [`apps/api/prisma/schema.prisma`](../../apps/api/prisma/schema.prisma)
(22 modelos, 14 enums, 12 migraciones). Todos los identificadores son UUID.

```text
Campus
  └── ServiceLine ──── ServiceLineCampus (campus atendidos)
        ├── RoutePath ── RoutePathStop ── Stop
        └── ServiceCalendar            (DRAFT → PUBLISHED → ARCHIVED)
              └── SchedulePattern      (dirección + días, tipo EXPLICIT_TIMES)
                    ├── SchedulePatternDay
                    └── ScheduleTime               (hora civil recurrente)
                          └── ScheduleJourneyTemplate  (1..N recorridos por hora)
                                └── ScheduledStopTime  (offsetMinutes por parada)

ScheduleTime ──► ScheduledDeparture (salida concreta por fecha)
                    └── ServiceAssignment (0..N: bus + conductor + recorrido)
                          └── ServiceRun  (0..1: ejecución real)

Soporte: User, Session, AuthVerificationCode, AuditLog, Vehicle, Driver, ServiceException
```

## Transporte (referencia)

- **Campus**: sede UPS (`code`, `name`, dirección, coordenadas, `isActive`).
- **ServiceLine**: línea lógica visible al usuario (`NORTE`, `SUR`, `URB_LA_JOYA`). Tipo `CAMPUS_ROUTE` o `INTERCAMPUS`.
  `ServiceLine.campusId` es el **campus propietario administrativo**; los campus que la línea
  **atiende** están en `ServiceLineCampus`. No se deben confundir.
- **RoutePath**: camino físico predefinido por el Admin, con dirección (`IDA`/`RETORNO`). El conductor nunca crea recorridos.
- **RoutePathStop**: parada dentro de un recorrido; `stopOrder` es la fuente de verdad del orden.
- **Stop**: parada reutilizable (nombre, referencia, coordenadas, `isActive`).

IDA y RETORNO pueden tener recorridos, paradas, offsets y horas distintos. Nunca se deriva uno del otro.

## Horarios

- **ServiceCalendar**: vigencia (`validFrom`/`validUntil`), zona horaria, estado `DRAFT | PUBLISHED | ARCHIVED` y
  `autoRenew` (renovación automática, activada por defecto).
- **SchedulePattern / SchedulePatternDay**: dirección y días de la semana (enum `Weekday`).
- **ScheduleTime**: hora civil de salida (no es un instante UTC).
- **ScheduleJourneyTemplate**: asocia una hora con un recorrido. Una misma hora puede tener varios.
- **ScheduledStopTime**: `offsetMinutes` de cada parada. La hora visible es `ScheduleTime + offsetMinutes`.
  Reglas: offset ≥ 0, primera parada en 0, no decreciente según `stopOrder`, la parada debe pertenecer al recorrido,
  sin duplicados, cobertura completa del recorrido para publicar. **Nunca** se estima por distancia, GPS o velocidad.
- **ServiceException**: `NO_SERVICE | REPLACE_TIMES | ADD_TIMES` (razones: feriado, vacaciones, exámenes…),
  estados `DRAFT | PUBLISHED | CANCELLED`.

### Puerta de publicación

Un calendario en `DRAFT` puede estar incompleto; uno `PUBLISHED` no. Publicar rechaza horas sin recorrido válido,
recorridos de otra línea o dirección, paradas ajenas o duplicadas, cobertura incompleta y offsets inválidos
(código `SCHEDULE_CONFIGURATION_INCOMPLETE`, con la lista de problemas).

### CalendarResolver y materializador

`CalendarResolver` calcula qué se opera una fecha (calendario publicado + días + excepciones).
`ScheduledDepartureMaterializer` persiste el resultado como `ScheduledDeparture` para un rango de fechas:

- Idempotente: identidad natural `sourceScheduleTimeId + serviceDate`. Repetir un rango no duplica.
- Fuente de cada salida: `REGULAR | EXCEPTION_REPLACE | EXCEPTION_ADD`.
- Si una salida ya materializada difiere de la resuelta, no se sobrescribe en silencio.

Lo ejecutan el mantenimiento automático (abajo), `POST /admin/schedules/materialization` (máximo 31 días por llamada)
y `scripts/materialize-departures` para rangos más lejanos.

### Renovación y generación automáticas

`ScheduleMaintenanceService` corre 5 s después de arrancar la API y luego cada hora (no en `NODE_ENV=test`). "Hoy" es
siempre la fecha civil de America/Guayaquil.

1. **Renueva** cada calendario `PUBLISHED` con `autoRenew` cuyo `validUntil` esté a 60 días o menos, por vencer o ya
   vencido. El fin pasa al primer 31 de diciembre que quede a más de 60 días de hoy: a finales de 2026 es 2027-12-31, a
   finales de 2027 es 2028-12-31, y así cada año. Si otro calendario publicado de la línea termina después, se recorta al
   día anterior a su inicio; si no queda espacio, no se extiende. Auditoría: `AUTO_RENEW`, sin actor.
2. **Genera** las salidas de hoy a hoy + `SCHEDULE_HORIZON_DAYS` (30 por defecto; 0 desactiva todo el mantenimiento) en
   las líneas activas. No duplica ni borra.

Un fallo en una línea se registra en el log y no afecta a las demás ni a la API. Varias instancias pueden correr a la vez:
los cambios de vigencia usan un candado de PostgreSQL por línea y las salidas tienen identidad única.

Para terminar un servicio en una fecha fija, desactiva `autoRenew` en el calendario.

### Cambios de vigencia y sucesores

Dos calendarios `PUBLISHED` de una línea no pueden cubrir el mismo día: `CalendarResolver` lo trata como ambigüedad y la
línea se queda sin salidas nuevas.

- `PATCH /admin/schedules/calendars/:id/validity` cambia `autoRenew` o extiende `validUntil` de un calendario publicado.
  Responde 409 `CALENDAR_OVERLAP` si invade a otro. Es lo único editable después de publicar.
- **Publicar** un calendario recorta a los publicados que empezaron antes: terminan el día anterior (auditoría
  `TRIM_VALIDITY`), y sus días sin servicio desde esa fecha pasan al nuevo. Si hay uno publicado que empieza el mismo día
  o después y se solapa, responde 409.

### Feriados y salidas ya generadas

Como las salidas se generan con 30 días de anticipación, un feriado casi siempre llega cuando ya existen. Al publicar o
cancelar una excepción, publicar, extender o archivar un calendario, `DepartureReconcilerService` ajusta las salidas de
hoy en adelante:

  Con renovación automática el nuevo es un reemplazo definitivo y hereda la fecha final del anterior. Sin ella, si
  terminaría antes que el vigente, responde 409 `CALENDAR_ENDS_BEFORE_CURRENT`: la línea quedaría sin horario. Para un
  cambio de pocos días usa excepciones, no otro calendario.
- retira las que el horario vigente ya no incluye, solo si **no tienen ninguna asignación**;
- crea las que faltan;
- conserva las que tienen o tuvieron asignaciones y las devuelve en `departures.retained` para que el administrador las
  revise. El estudiante **solo ve las que siguen con un bus asignado** o en recorrido; si se cancela la asignación,
  desaparecen (`suspended-departure.functions.ts`).

`POST /admin/schedules/holidays` (`serviceDate`, `description`, `reason?`, `serviceLineId?`) registra y publica un día sin
servicio en una línea o en todas las activas. Repetirlo es seguro. No se cargan feriados por defecto: hay que registrarlos.

## Operación

- **Vehicle** (`code`, `plate`, `capacity`, `status`) y **Driver** (`name`, `phone`, `licenseNumber`, `status`, `userId` único opcional).
  Se desactivan, no se borran.
- **ServiceAssignment**: bus + conductor + recorrido para una salida; ventana `plannedStartAt`/`plannedEndAt`;
  estado `ASSIGNED | CANCELLED`. Una salida admite **0..N** asignaciones (multibus).
- **ServiceRun**: ejecución real (`IN_PROGRESS | COMPLETED`), una por asignación. Lo inicia el conductor explícitamente.
- **Conflictos**: PostgreSQL impide solapes con constraints de exclusión (`btree_gist`) por vehículo y por conductor
  sobre ventanas `[inicio, fin)` de asignaciones `ASSIGNED`; un traspaso exacto es válido. La UI puede prevenir, pero la
  base de datos es la defensa final.

### Estado agregado de una salida

Lo calcula el backend (no se persiste):

```text
sin asignaciones                  → SCHEDULED
alguna IN_PROGRESS                → IN_PROGRESS
alguna ASSIGNED sin completar     → ASSIGNED
todas completadas                 → COMPLETED
```

## Autenticación y auditoría

- **User**: `email` único, `role` (`STUDENT | DRIVER | ADMIN | SUPER_ADMIN`), `isActive`, `emailVerified`.
- **AuthVerificationCode**: un OTP por correo (hash, intentos, expiración, `usedAt`).
- **Session**: refresh token hasheado, `userAgent`, `ipAddress`, `expiresAt`, `revokedAt`.
- **AuditLog**: acciones administrativas (escritura *best-effort*: no revierte la operación si falla).
- Los dominios permitidos de registro **no** están en base de datos: son la variable `ALLOWED_EMAIL_DOMAINS`.

## Datos de referencia

[`docs/ups_go_routes_reference_guayaquil.json`](../../apps/api/prisma/data/ups_go_routes_reference_guayaquil.json): 2 campus
(María Auxiliadora y Centenario), 3 líneas, 4 relaciones campus-línea, 7 recorridos, 14 paradas, 3 calendarios,
12 patrones, 53 horas, 349 tiempos de parada. Sirve para desarrollo, QA y demos. Las coordenadas de varias paradas son
aproximadas. Los buses, placas y conductores del showcase son sintéticos, no flota oficial.

## Migraciones

No se editan, renombran ni fusionan las migraciones históricas. Un cambio de esquema exige: migración nueva,
prueba desde cero y prueba de actualización sobre datos existentes (ver [`conventions.md`](./conventions.md)).
