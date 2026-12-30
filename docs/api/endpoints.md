# Superficie HTTP

La referencia exacta y siempre vigente es Swagger (`/docs` con `SWAGGER_ENABLED=true`) o el OpenAPI generado
(`pnpm export:openapi`). Este documento resume qué existe y quién lo usa.

Autenticación: `Authorization: Bearer <accessToken>` salvo en rutas públicas. Lecturas paginadas de Admin usan
`?page=` (≥1) y `?limit=` (1–100, por defecto 20).

Cada ruta declara su rol en el código; `test/e2e/security.e2e-spec.ts` recorre todas las del OpenAPI y falla si
alguna queda abierta o accesible para otro rol.

## Público (sin sesión)

| Método y ruta | Descripción | Límite |
|---|---|---|
| `GET /health` | Salud del servicio **incluida la base**: 503 si PostgreSQL no contesta en 3 s. | 60/min por IP |
| `GET /health/db` | Solo la conexión a la base. | 60/min por IP |
| `POST /auth/request-code` | Envía un OTP por correo. 503 si el servidor SMTP falla. | Por correo: 3/min y 12/h. Por IP: 120/min y 2000/h |
| `POST /auth/verify-code` | Verifica el OTP y entrega tokens. | Por correo e IP: 5/min. Por correo: 60/h. Por IP: 120/min |
| `POST /auth/refresh` | Rota el refresh token. | 1200/min por IP |
| `POST /integrations/hunter/dataforward` (`/events`, `/alerts`) | Webhook Hunter. No usa JWT: API key `HUNTER_WEBHOOK_TOKEN` en `X-API-Key`. | 1200/min por IP |

El resto de rutas exige sesión y admite `THROTTLE_LIMIT` (60) solicitudes por `THROTTLE_TTL` (1 min) **por usuario y
por ruta**, sin importar la IP: todo el campus sale por la misma. Detalle en
[`README.md`](./README.md#límite-de-solicitudes).

## Cualquier rol con sesión

| Método y ruta | Descripción |
|---|---|
| `POST /auth/logout` | Revoca el refresh token enviado. |
| `GET /auth/me` | Usuario actual. |
| `PATCH /auth/me` | Cambia solo `name` (2–60 caracteres); lo usa la app para el saludo. |

## `STUDENT` — app móvil

| Método y ruta | Descripción |
|---|---|
| `GET /student/campuses` | Campus activos. |
| `GET /student/campuses/:campusId/service-lines` | Líneas que **atienden** ese campus. |
| `GET /student/service-lines/:serviceLineId/departures?date=&direction=` | Salidas de una fecha con su estado operativo. Incluye `stopTimes` (parada, orden y hora programada de paso) cuando la salida tiene un único recorrido. |
| `GET /student/scheduled-departures/:id` | Detalle: asignaciones por bus, recorrido, paradas y horas programadas. |
| `GET /student/scheduled-departures/:id/live` | Posición de los buses, solo desde 30 min antes de salir y durante el recorrido. |

En un día sin servicio publicado (feriado), una salida sin asignación activa ni recorrido no aparece en el listado y su
detalle y `/live` responden 404. Si la administración mantiene la asignación, se sigue mostrando.

## `DRIVER` — app móvil

La identidad sale del JWT (`sub → User → Driver.userId`); nunca se acepta un `driverId` del cliente. Una asignación o
recorrido de otro conductor responde 403.

| Método y ruta | Descripción |
|---|---|
| `GET /driver/operational/assignments/today` | Asignaciones del día (fecha civil de Guayaquil). |
| `GET /driver/operational/assignments/:id` | Detalle de una asignación propia. |
| `GET /driver/operational/assignments/:id/live` | Estado del GPS del bus asignado. |
| `POST /driver/operational/assignments/:id/start` | Inicia el `ServiceRun` (idempotente). 409 si ya terminó, está cancelada o hay otro recorrido activo. |
| `GET /driver/operational/service-runs/current` | Recorrido en curso o `null`. |
| `POST /driver/operational/service-runs/:id/finish` | Finaliza el recorrido (idempotente). |

## `ADMIN` y `SUPER_ADMIN` — panel web

Ambos roles acceden a todo lo siguiente. La única diferencia: **solo `SUPER_ADMIN`** otorga o quita roles
administrativos y modifica cuentas de administradores.

| Método y ruta | Descripción |
|---|---|
| `GET /admin/dashboard?date=` | Resumen del día (salidas, sin bus, recorridos, GPS en vivo, alertas). |
| `GET /admin/users?role=&search=&page=&limit=` | Cuentas con último ingreso. |
| `PATCH /admin/users/:id` | `{ isActive?, role? }`. Revoca sesiones y surte efecto de inmediato. No a uno mismo; `DRIVER` se asigna desde conductores. |
| `GET /admin/audit-logs?entity=&page=&limit=` | Bitácora con correo del actor (`null` = sistema). |
| `GET·POST /admin/stops`, `GET·PATCH·DELETE /admin/stops/:id` | Paradas. `DELETE` desactiva, no borra. |
| `GET·POST /admin/vehicles`, `GET·PATCH·DELETE /admin/vehicles/:id` | Buses. `DELETE` desactiva. |
| `GET·POST /admin/drivers`, `GET·PATCH·DELETE /admin/drivers/:id` | Conductores. `DELETE` desactiva. |
| `POST·DELETE /admin/drivers/:id/account` | Da o quita acceso a la app (ver abajo). |
| `GET /admin/operational/campuses` · `/service-lines` | Catálogos. |
| `GET /admin/operational/service-lines/:id/timetable?date=` | Horario operativo de una línea, con `journeyTemplates` por salida (recorridos válidos para asignar). |
| `GET·POST /admin/operational/service-assignments` | Lista o crea asignaciones. 409 si el bus o el conductor se solapan. |
| `POST /admin/operational/service-assignments/:id/cancel` | Cancela una asignación sin recorrido; libera bus y conductor. 409 si ya inició. |
| `GET /admin/operational/service-runs` | Recorridos reales. |
| `GET /admin/tracking/devices` · `PUT …/:id/vehicle` · `PATCH …/:id` | Equipos GPS: listar, vincular a un bus, activar o desactivar. |
| `GET /admin/tracking/fleet` · `/alerts?hours=` · `/vehicles/:vehicleId/trail?from=&to=` | Flota en vivo, alertas y trayecto histórico. |

Horarios, bajo `/admin/schedules` (reglas en [`domain.md`](./domain.md)):

| Grupo | Rutas |
|---|---|
| Calendarios | `GET·POST /calendars`, `GET·PATCH /calendars/:id`, `PATCH /calendars/:id/validity`, `POST /calendars/:id/publish`, `POST /calendars/:id/archive` |
| Patrones y horas | `POST /calendars/:calendarId/patterns`, `PATCH /patterns/:id`, `PUT /patterns/:id/days`, `POST /patterns/:patternId/times`, `PATCH·DELETE /times/:id` |
| Recorridos | `POST /times/:timeId/journeys`, `PATCH·DELETE /journeys/:id`, `PUT /journeys/:id/stop-times` |
| Excepciones | `GET·POST /calendars/:calendarId/exceptions`, `GET·PATCH /exceptions/:id`, `POST /exceptions/:exceptionId/patterns`, `POST /exceptions/:id/publish`, `POST /exceptions/:id/cancel`, `POST /holidays` |
| Consulta y generación | `GET /timetable`, `POST /materialization` |

Tracking Hunter en detalle: [`tracking-hunter.md`](./tracking-hunter.md).

Cambios aditivos en contratos existentes: `run.startSource` / `run.completionSource` (`DRIVER` | `SYSTEM`) en las
respuestas del conductor, y `latitude`/`longitude` numéricos en las paradas del recorrido del conductor.

## Errores

Formato uniforme (filtro global): `{ statusCode, message, timestamp, errors? }`. Códigos habituales: 400 validación,
401 sin sesión, 403 rol insuficiente, 404 no encontrado, 409 conflicto (duplicado o solape de bus/conductor),
413 cuerpo demasiado grande, 429 límite de solicitudes (con `Retry-After`), 503 base de datos o correo no disponibles.

## Compatibilidad

No renombrar rutas ni campos que la app consume sin advertencia explícita. Los cambios deben ser aditivos;
si no lo son, se versiona o se prevé transición y rollback. El contrato generado se verifica en CI.

## Acceso de conductores a la app

El conductor (ficha en `/admin/drivers`) no tiene acceso a la app hasta que un admin le vincula un correo:

| Ruta | Descripción |
| --- | --- |
| `POST /admin/drivers/:id/account` `{ email }` | Vincula (o crea) la cuenta de ese correo con rol `DRIVER`. Sirve cualquier dominio: las cuentas existentes inician sesión aunque el dominio no esté en `ALLOWED_EMAIL_DOMAINS`. Si la cuenta no tiene nombre, toma el de la ficha. 409 si el correo es de un admin, de otro conductor, de una cuenta desactivada, o si la ficha ya tiene cuenta. |
| `DELETE /admin/drivers/:id/account` | Quita el acceso: la cuenta vuelve a `STUDENT` y se revocan sus sesiones. |

Las respuestas de `/admin/drivers` incluyen `accountEmail` (correo vinculado o `null`).
Flujo probado de punta a punta en `test/e2e/driver-flow.e2e-spec.ts`.
