# Mapa del sistema UPS GO

Léelo primero si vas a mantener el proyecto. Explica qué piezas hay, cómo se hablan, qué hace cada archivo
importante, qué corre solo y **dónde tocar para cambiar cada cosa**. Los detalles finos están enlazados.

- [1. Vista general](#1-vista-general)
- [2. Infraestructura](#2-infraestructura)
- [3. API, módulo por módulo](#3-api-módulo-por-módulo)
- [4. Panel web](#4-panel-web)
- [5. App móvil](#5-app-móvil)
- [6. Datos](#6-datos)
- [7. Recorrido de cada petición importante](#7-recorrido-de-cada-petición-importante)
- [8. Procesos automáticos](#8-procesos-automáticos)
- [9. Quién puede hacer qué](#9-quién-puede-hacer-qué)
- [10. Quiero cambiar… ¿dónde toco?](#10-quiero-cambiar-dónde-toco)
- [11. Límites conocidos](#11-límites-conocidos)

## 1. Vista general

UPS GO une dos cosas: la **programación oficial** de los buses de la universidad (líneas, horarios, paradas) y la
**posición GPS** que envía el proveedor Hunter.

```mermaid
flowchart LR
  App["App móvil<br/>estudiante y conductor"] -->|HTTPS + JWT| GW
  Nav["Navegador<br/>administración"] -->|"/panel"| GW
  Hunter["Hunter DataForward<br/>GPS de los buses"] -->|"POST + X-API-Key"| GW
  GW["gateway (Caddy)"] -->|"/panel*"| Web["web (Next.js)"]
  GW -->|resto| API["api (NestJS)"]
  Web -->|red interna| API
  API --> DB[("postgres")]
  API -->|SMTP| Mail["Correo<br/>códigos de acceso"]
  Backup["backup"] -->|pg_dump diario| DB
  App -.->|mapa| OSM["OpenStreetMap"]
  Nav -.->|mapa| OSM
```

Tres ideas que explican casi todas las decisiones:

1. **La API es la única autoridad.** App y panel solo muestran; estados, permisos y horas los decide la API.
2. **Cinco niveles que no son lo mismo:** plantilla horaria (`ScheduleTime`) → salida de una fecha
   (`ScheduledDeparture`) → bus y conductor asignados (`ServiceAssignment`) → recorrido real (`ServiceRun`) → posición
   GPS (`TrackingPoint`). Una salida programada no implica un bus en la calle.
3. **Un monolito y una base de datos.** Sin Redis, colas ni microservicios. Medido: 2.000 estudiantes con el mapa abierto
   sobre 1 CPU para la API (ver [operación](./operacion.md#capacidad-medida)).

## 2. Infraestructura

| Archivo | Qué hace |
|---|---|
| [`docker-compose.yml`](../docker-compose.yml) | Define los servicios. No publica puertos. |
| [`docker-compose.https.yml`](../docker-compose.https.yml) | Se añade en un servidor propio: publica 80/443 con certificado automático. |
| [`docker-compose.local.yml`](../docker-compose.local.yml) | Se añade para pruebas: publica la API en el host. |
| [`deploy/gateway/`](../deploy/gateway) | Caddy. `rutas.caddy` reparte el tráfico; `Caddyfile` (HTTP interno) y `Caddyfile.https` (TLS propio) lo envuelven. |
| [`deploy/upsgo.sh`](../deploy/upsgo.sh) | Instalador y operación en un servidor propio: credenciales, correo, dominio, verificación. |
| [`deploy/backup/`](../deploy/backup) | Respaldo diario y restauración. |
| [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) | Verificaciones automáticas en cada PR y en `main`: API, app, panel y despliegue. |

| Servicio | Puerto interno | Depende de | Datos que guarda |
|---|---|---|---|
| `postgres` | 5432 | — | volumen `ups_go_pgdata` |
| `migrate` | — | postgres | nada: aplica migraciones y termina |
| `api` | 3000 | postgres, migrate | nada (contadores de límites en memoria) |
| `web` | 3001 | api | nada |
| `gateway` | 80 (443 con HTTPS) | api, web | `ups_go_caddy_data` (certificados, solo con HTTPS) |
| `backup` | — | postgres | volumen `ups_go_backups` |
| `ngrok` (perfil `tunnel`) | — | gateway | nada; solo pruebas |

**Un solo dominio basta** por entorno: `/panel` es el panel y el resto es la API. La URL de la API queda **fija dentro
del APK** al compilar: cambiar de dominio exige un APK nuevo. Despliegue paso a paso, respaldos y averías:
[`operacion.md`](./operacion.md). Instalar en un servidor propio: [`despliegue-servidor.md`](./despliegue-servidor.md).

## 3. API, módulo por módulo

`apps/api/src`. Una solicitud atraviesa siempre lo mismo:

```mermaid
flowchart LR
  R[Solicitud] --> H[helmet / CORS] --> J["JwtAuthGuard<br/>¿sesión válida?"] --> T["AppThrottlerGuard<br/>límite por usuario o IP"] --> O["RolesGuard<br/>¿rol permitido?"] --> V["ValidationPipe<br/>DTO"] --> C[Controlador] --> S[Servicio] --> P[(Prisma)]
  S -.error.-> F["GlobalExceptionFilter<br/>respuesta uniforme"]
```

### Base

| Archivo | Responsabilidad |
|---|---|
| `main.ts` | Arranque, seguridad HTTP, apagado ordenado. |
| `app.module.ts` | Une los módulos y fija el orden de los guards. |
| `config/env.schema.ts` | Valida las variables de entorno. **Si algo falta, la API no arranca.** |
| `config/app.config.ts` | Convierte esas variables en configuración tipada. |
| `common/guards/` | Sesión, rol y límite de solicitudes. |
| `common/decorators/` | `@Public`, `@Roles`, `@CurrentUser`, `@RateLimit`. |
| `common/filters/http-exception.filter.ts` | Traduce cualquier error a una respuesta sin detalles internos. |
| `common/throttling/` | Contadores del límite de solicitudes, en memoria. |

### Módulos

| Módulo | Qué hace | Archivos clave |
|---|---|---|
| `auth` | Código por correo, sesiones y tokens. | `auth.service.ts` (todo el flujo), `mail/` (envío y plantilla), `session-cleanup.service.ts` (purga) |
| `calendar` | Horarios: qué salidas corresponden a cada fecha. | ver detalle abajo |
| `operational` | Lo que ven estudiante y conductor, asignaciones y recorridos. | `operational.service.ts`, `operational-state.functions.ts` (estado visible de una salida), `suspended-departure.functions.ts` (salidas en feriado) |
| `tracking` | GPS: recepción, última posición y vistas en vivo. | ver detalle abajo |
| `vehicles`, `drivers`, `stops` | Altas y ediciones de buses, conductores y paradas. | un controlador y un servicio cada uno |
| `admin` | Resumen del panel, usuarios y consulta de auditoría. | `admin.service.ts` |
| `audit-logs` | Escribe la bitácora. | `audit-logs.service.ts` |
| `health` | `/health` (incluye la base) y `/health/db`. | `health.service.ts` |

**`calendar` por dentro**

| Archivo | Responsabilidad |
|---|---|
| `calendar-resolver.functions.ts` | El corazón: dado línea + sentido + fecha, decide qué horas aplican (patrón del día o excepción). Funciones puras, sin base de datos. |
| `scheduled-departure-materializer.service.ts` | Convierte esas horas en filas `ScheduledDeparture`. Solo agrega; repetirlo no duplica. |
| `schedule-maintenance.service.ts` | Renueva calendarios y genera los próximos días, sin intervención. |
| `departure-reconciler.service.ts` | Al cambiar un horario o publicar un feriado, retira las salidas futuras que ya no corresponden **y no tienen asignaciones**. |
| `schedule-dates.functions.ts` | Reglas de fechas: fin de año siguiente, tramos de 31 días. |
| `admin-schedule.*` | API de administración de horarios y feriados. |

**`tracking` por dentro**

| Archivo | Responsabilidad |
|---|---|
| `hunter/hunter-webhook.controller.ts` | Puerta del proveedor: clave, IP permitidas, registro de rechazos. |
| `hunter/hunter-payload.ts` | Valida y normaliza el JSON de Hunter (UTC, mph → km/h). **Si Hunter cambia su formato, es aquí.** |
| `tracking.service.ts` | Guarda puntos sin duplicar y avanza la última posición. |
| `tracking-freshness.ts` | En vivo / atrasada / sin señal. |
| `tracking-live.service.ts` | Lo que ven estudiante, conductor y monitoreo. |
| `operations-auto-run.service.ts` | Inicio y cierre automático de recorridos (apagado por defecto). |

Lista completa de rutas con rol y límite: [`api/endpoints.md`](./api/endpoints.md). Reglas de negocio:
[`api/domain.md`](./api/domain.md).

## 4. Panel web

`apps/web/src`. Next.js servido en `/panel`. El navegador **nunca ve los tokens**: Next los guarda en cookies `HttpOnly`
y llama a la API por él.

| Archivo | Responsabilidad |
|---|---|
| `proxy.ts` | Sin sesión → pantalla de ingreso. |
| `app/api/auth/*` | Pedir código, verificar y cerrar sesión. |
| `app/api/proxy/[...path]/route.ts` | Reenvía a la API. Solo deja pasar `admin/*` y `auth/me`. |
| `lib/server/session.ts` | Cookies y renovación de sesión. |
| `lib/server/guards.ts`, `ip.ts` | Origen de la solicitud, rutas permitidas, IP real. |
| `lib/client/api.ts` | Llamadas desde las páginas y mensajes de error en español. |
| `components/ui.tsx`, `shell.tsx`, `fleet-map.tsx` | Componentes comunes, menú y mapa. |
| `app/(panel)/<sección>/page.tsx` | Una página por sección. |

Secciones y endpoints que usa cada una: [`web/README.md`](./web/README.md).

## 5. App móvil

`apps/mobile/src`. Expo Router: **cada archivo de `app/` es una pantalla**; las carpetas entre paréntesis agrupan por rol.

| Ruta | Pantalla |
|---|---|
| `app/index.tsx` | Decide a dónde ir según la sesión y el rol. |
| `app/(auth)/login.tsx`, `otp.tsx` | Correo y código. |
| `app/(student)/(tabs)/index.tsx` | Inicio: tu próximo bus. |
| `app/(student)/(tabs)/campuses.tsx`, `campus-preference.tsx` | Explorar y elegir campus. |
| `app/(student)/service-line/[serviceLineId].tsx` | Salidas de una línea. |
| `app/(student)/scheduled-departure/[departureId].tsx` | Detalle: paradas, bus y mapa en vivo. |
| `app/(driver)/(tabs)/index.tsx`, `assignments.tsx` | Jornada del conductor. |
| `app/(driver)/assignment/[assignmentId].tsx` | Iniciar un recorrido. |
| `app/(driver)/run/[runId].tsx` | Recorrido en curso y finalizar. |
| `app/legal.tsx`, `credits.tsx`, `unsupported-role.tsx` | Textos legales, créditos, rol sin acceso móvil. |

| Archivo de apoyo | Responsabilidad |
|---|---|
| `api/client.ts` | HTTP, renovación de sesión. Solo un rechazo real cierra la sesión, no la falta de red. |
| `api/generated/openapi.ts` | Tipos generados desde la API. **No se edita a mano.** |
| `services/operational-contract.ts` | Traduce respuestas de la API al modelo de la app. |
| `hooks/use-live-polling.ts` | Sondeo del bus: pausa en segundo plano, respeta el límite del servidor. |
| `components/live-map/` | Mapa Leaflet dentro de una WebView. |
| `context/AuthContext.tsx` | Estado de la sesión. |

Compilar y publicar: [`app/build-and-release.md`](./app/build-and-release.md).

## 6. Datos

Esquema: [`schema.prisma`](../apps/api/prisma/schema.prisma) (24 tablas). Diagramas entidad-relación en
[`diagramas/`](./diagramas).

```mermaid
erDiagram
  Campus ||--o{ ServiceLine : tiene
  ServiceLine ||--o{ RoutePath : "ida y retorno"
  RoutePath ||--o{ RoutePathStop : ordena
  Stop ||--o{ RoutePathStop : usa
  ServiceLine ||--o{ ServiceCalendar : "vigencia"
  ServiceCalendar ||--o{ SchedulePattern : "días"
  ServiceCalendar ||--o{ ServiceException : "feriados"
  SchedulePattern ||--o{ ScheduleTime : horas
  ScheduleTime ||--o{ ScheduledDeparture : "una por fecha"
  ScheduledDeparture ||--o{ ServiceAssignment : "0..N buses"
  Vehicle ||--o{ ServiceAssignment : cubre
  Driver ||--o{ ServiceAssignment : conduce
  ServiceAssignment ||--o| ServiceRun : ejecuta
  Vehicle ||--o{ TrackingDevice : lleva
  TrackingDevice ||--o{ TrackingPoint : reporta
  User ||--o| Driver : "cuenta"
  User ||--o{ Session : abre
```

| Grupo | Tablas | Crece con |
|---|---|---|
| Acceso | `User`, `AuthVerificationCode`, `Session`, `AuditLog` | usuarios; códigos y sesiones se purgan |
| Transporte | `Campus`, `ServiceLine`, `ServiceLineCampus`, `RoutePath`, `RoutePathStop`, `Stop` | casi fijo |
| Horarios | `ServiceCalendar`, `SchedulePattern`, `SchedulePatternDay`, `ScheduleTime`, `ScheduleJourneyTemplate`, `ScheduledStopTime`, `ServiceException` | casi fijo |
| Operación | `ScheduledDeparture`, `ServiceAssignment`, `ServiceRun`, `Vehicle`, `Driver` | ~35 salidas por día hábil |
| GPS | `TrackingDevice`, `TrackingPoint` | **la que más crece**; se purga a los 30 días |

Las fechas de servicio y horas son **civiles de Guayaquil** (UTC-5, sin horario de verano). Los instantes reales
(inicio de recorrido, reporte GPS) se guardan con zona horaria.

## 7. Recorrido de cada petición importante

### Ingreso con código

```mermaid
sequenceDiagram
  participant U as App o panel
  participant A as API (auth)
  participant D as Base
  participant M as Correo
  U->>A: POST /auth/request-code {email}
  A->>A: límites por correo y por IP, dominio permitido
  A->>D: guarda el código cifrado (hash), vence en 10 min
  A->>M: envía el código
  U->>A: POST /auth/verify-code {email, code}
  A->>D: descuenta un intento de forma atómica y compara
  A->>D: crea la sesión
  A-->>U: access token (15 min) + refresh token (7 días)
  Note over U,A: al vencer: POST /auth/refresh. Cada refresh token sirve una sola vez
```

### Reporte GPS

```mermaid
sequenceDiagram
  participant H as Hunter
  participant W as Webhook
  participant T as tracking.service
  participant D as Base
  H->>W: POST /integrations/hunter/dataforward
  W->>W: clave (401), IP (403), formato (400)
  W->>T: reporte normalizado
  T->>D: crea el equipo si es nuevo (sin bus)
  T->>D: inserta el punto; si está repetido se cuenta y se ignora
  T->>D: avanza la última posición solo si es más reciente
  W-->>H: 200 {received, accepted, duplicates}
```

### Estudiante mira su bus

`GET /student/scheduled-departures/:id/live`, cada 10 s con el bus en vivo y cada 60 s en reposo (el intervalo lo decide
la API en `refreshAfterSeconds`). La ubicación **solo se entrega** con el recorrido en curso o a 30 minutos o menos de la
hora de salida.

### Conductor inicia y finaliza

`POST /driver/operational/assignments/:id/start` y `POST /driver/operational/service-runs/:id/finish`. Comprueban que la
asignación sea suya, y usan un candado para que iniciar y cancelar a la vez no dejen estados contradictorios.

### Administrador registra un feriado

`POST /admin/schedules/holidays` → publica la excepción → el reconciliador retira las salidas de ese día sin
asignaciones → responde cuáles conservó porque ya tenían bus. Si luego se cancela esa asignación, el estudiante deja de verla.

## 8. Procesos automáticos

Corren dentro del proceso de la API (salvo el respaldo). No hay cron externo que configurar.

| Proceso | Cuándo | Qué hace | Dónde |
|---|---|---|---|
| Renovar calendarios | 5 s tras arrancar y cada hora | Extiende al 31-dic siguiente los publicados con renovación automática que vencen en 60 días o menos | `schedule-maintenance.service.ts` |
| Generar salidas | igual | Mantiene creados los próximos `SCHEDULE_HORIZON_DAYS` (30) | igual |
| Purgar GPS | cada hora | Borra puntos con más de `TRACKING_HISTORY_DAYS` (30) | `operations-auto-run.service.ts` |
| Purgar sesiones y códigos | cada hora | Borra lo vencido hace más de 7 días | `session-cleanup.service.ts` |
| Iniciar/cerrar recorridos | cada minuto, si `OPERATIONS_AUTO_RUN` ≠ `off` | Según horario y GPS | `operations-auto-run.service.ts` |
| Respaldo | al arrancar y a las 03:00 | `pg_dump`, conserva 14 días | `deploy/backup/backup.sh` |

**Por qué importa el primero:** hasta diciembre de 2026 los calendarios vencían en una fecha fija y al pasar esa fecha la
app se quedaba sin salidas. Ahora se renuevan solos cada año. Los **feriados no se cargan solos**: se registran en
Panel → Horarios.

## 9. Quién puede hacer qué

| Rol | Entra por | Puede |
|---|---|---|
| `STUDENT` | App | Consultar líneas, salidas y bus en vivo. Se crea solo con un correo de `ALLOWED_EMAIL_DOMAINS`. |
| `DRIVER` | App | Ver y ejecutar **sus** asignaciones. Lo crea la administración en Conductores. |
| `ADMIN` | Panel | Toda la operación. No puede tocar cuentas de administradores. |
| `SUPER_ADMIN` | Panel | Lo anterior y gestionar administradores. Sale de `SUPER_ADMIN_EMAILS`. |
| Hunter | Webhook | Solo enviar reportes, con su clave. |

El rol se lee de la base en cada solicitud: quitar un permiso o desactivar una cuenta tiene efecto inmediato.

## 10. Quiero cambiar… ¿dónde toco?

| Quiero… | Toco |
|---|---|
| Registrar un feriado | Nada de código: Panel → Horarios → Registrar feriado |
| Cambiar cuántos días de salidas se generan | `SCHEDULE_HORIZON_DAYS` en el servidor |
| Cambiar cuándo un bus deja de estar "en vivo" | `TRACKING_LIVE_SECONDS` / `TRACKING_STALE_SECONDS` |
| Cambiar horas, paradas o recorridos de una línea | Calendario nuevo por la API de horarios; ver [`api/domain.md`](./api/domain.md#horarios) |
| Aceptar un campo nuevo de Hunter | `HUNTER_ALLOWED_FIELDS` en `hunter-payload.ts` |
| Cambiar los límites de solicitudes | General: `THROTTLE_LIMIT`. Ingreso: `auth.controller.ts` |
| Permitir otro dominio de correo | `ALLOWED_EMAIL_DOMAINS` |
| Cambiar el correo del código | `auth/mail/templates/otp-email.template.ts` |
| Agregar un campo a una respuesta de la API | DTO + servicio → `pnpm generate:mobile-contracts` → app/panel |
| Cambiar la base de datos | `schema.prisma` + migración nueva (`pnpm prisma:migrate`). Nunca `db push` |
| Agregar una sección al panel | Página en `app/(panel)/`, entrada en `components/shell.tsx` |
| Agregar una pantalla a la app | Archivo en `app/(student)/` o `app/(driver)/` |
| Cambiar de proveedor de mapas | App: `live-map-html.ts`. Panel: `fleet-map.tsx` **y** la CSP de `next.config.ts` |
| Cambiar el dominio | DNS, `PUBLIC_DOMAIN`, `EXPO_PUBLIC_API_URL` en EAS, APK nuevo y avisar a Hunter |

**Regla de compatibilidad:** los teléfonos con un APK viejo siguen usando la API nueva. Se pueden agregar campos y rutas;
no renombrar ni quitar los existentes.

## 11. Límites conocidos

- **Una sola instancia de la API.** Los contadores de límites viven en memoria. Para varias réplicas hace falta Redis.
- **Hunter estricto.** Un campo desconocido rechaza el reporte completo (400). Protege la entrada, pero si Hunter agrega un
  campo los buses dejan de actualizarse hasta aceptarlo. Se detecta en los logs: `Rejected Hunter payload (400)`.
- **Mapa.** Usa los mosaicos públicos de OpenStreetMap, que tienen política de uso. Con muchos usuarios conviene un
  proveedor con clave.
- **Conductor que olvida finalizar.** Con `OPERATIONS_AUTO_RUN=off` el recorrido queda abierto y la ubicación visible.
  `schedule_with_gps` lo cierra solo.
- **Horarios temporales** (exámenes): no se hacen con un calendario corto, el sistema lo rechaza porque dejaría la línea
  sin horario al terminar. Se hacen con excepciones por fecha, hoy solo desde la API.
- **Panel sin editor de rutas ni de horas.** Campus, líneas, recorridos y horas se cargan por la API o el dataset.
- **iOS** sin probar en dispositivo; requiere cuenta de Apple Developer.
- Sin hora estimada de llegada por tráfico ni notificaciones push.
