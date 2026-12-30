# API de UPS GO

Backend de la plataforma: autenticación, dominio de transporte, operación de
estudiantes/conductores y administración. Código en [`apps/api`](../../apps/api).

## Stack

| Capa | Tecnología |
|---|---|
| Lenguaje | TypeScript (modo `strict`, `noUncheckedIndexedAccess`) |
| Runtime | Node.js 22 |
| Framework | NestJS 11 (monolito modular) |
| Base de datos | PostgreSQL 17 + Prisma 6 (`prisma-client-js`, motor `classic`) |
| Validación | `class-validator` / `class-transformer` (DTOs) y `zod` (variables de entorno) |
| Autenticación | OTP por correo + JWT (access/refresh con rotación), `passport-jwt` |
| Documentación de contrato | `@nestjs/swagger` → OpenAPI → `openapi-typescript` (app móvil) |
| Seguridad HTTP | `helmet`, CORS explícito, `@nestjs/throttler` (rate limiting) |
| Correo | `nodemailer` (SMTP) |
| Pruebas | Jest, ts-jest, Supertest; PostgreSQL aislado para integración/E2E |
| Gestor de paquetes | pnpm 10 |

No hay Redis, colas ni microservicios: el alcance actual no lo requiere. El tracking en tiempo
real guarda la última posición por bus en PostgreSQL y las apps consultan por polling; Redis queda
como evolución si crece la flota o la frecuencia (ver [`tracking-hunter.md`](./tracking-hunter.md)).

## Arquitectura

Monolito modular. Cada módulo vive en `src/modules/<nombre>` con su controlador,
servicio, DTOs y pruebas. El acceso a datos es siempre a través de `PrismaService`
(`src/database`); no hay SQL fuera de Prisma salvo constraints en migraciones y los
bloqueos advisory de la asignación de servicios.

```text
src/
  main.ts                bootstrap (helmet, CORS, ValidationPipe, filtro global, Swagger)
  app.module.ts          composición; guards globales: JWT → límite de solicitudes → rol
  config/                esquema zod de entorno, tipado de configuración, Swagger
  common/                decoradores (@Public, @Roles, @CurrentUser), guards, filtro de errores, paginación
  database/              PrismaModule / PrismaService
  modules/
    auth/                OTP, sesiones, JWT, proveedores de correo (SMTP / desarrollo)
    health/              /health y /health/db
    admin/               resumen, usuarios y consulta de auditoría para el panel
    audit-logs/          escritura de bitácora de acciones administrativas
    stops/               CRUD de paradas (Admin)
    vehicles/            CRUD de buses (Admin)
    drivers/             CRUD de conductores (Admin)
    calendar/            resolución de horarios, generación y renovación automática de salidas, API de horarios (Admin)
    operational/         Student, Driver y planificación operativa (Admin)
    tracking/            Hunter DataForward (webhook), última posición, vistas en vivo, operación automática
```

### Seguridad por defecto

- **Todo endpoint exige JWT** salvo los marcados con `@Public()`.
- `@Roles(...)` restringe por rol (`STUDENT`, `DRIVER`, `ADMIN`, `SUPER_ADMIN`).
- `ValidationPipe` global con `whitelist` y `forbidNonWhitelisted`: campos desconocidos se rechazan.
- El rol y el estado de la cuenta se leen de la base en cada solicitud (`JwtStrategy`), no del token: quitar un
  permiso o desactivar una cuenta surte efecto de inmediato.
- El filtro global de excepciones traduce los errores de Prisma (409/404/400, o 503 si la base no responde), oculta
  los detalles internos y registra los 5xx con método y ruta, sin la consulta (puede llevar `?api_key=`).
- Los refresh tokens se guardan hasheados y se rotan de forma atómica.

### Límite de solicitudes

`AppThrottlerGuard` corre después de `JwtAuthGuard` y cuenta **por usuario autenticado**; sin sesión, por IP. Los
estudiantes comparten la IP pública del Wi-Fi del campus: contar por IP bloquearía a todos por el consumo de unos pocos.
El identificador sale del usuario ya verificado, así que un token inventado no abre un contador nuevo.

- General: `THROTTLE_LIMIT` por `THROTTLE_TTL`, para cada usuario y cada ruta.
- OTP: `@RateLimit` añade un límite estricto **por correo** (evita adivinar el código o bombardear un buzón aunque se
  usen muchas IP) y deja uno holgado por IP. Los valores están en `auth.controller.ts`.
- IPv6 se agrupa por bloque /64: un solo cliente dispone de todas esas direcciones.
- Costo asumido: quien conozca un correo puede agotar su límite y retrasar su próximo ingreso (como máximo 1 h). No
  afecta a las sesiones ya abiertas.
- Los contadores viven en memoria (`MemoryThrottlerStorage`): sirven para **una sola instancia** y se reinician con la
  API. Con varias réplicas haría falta un almacenamiento compartido (Redis).
- La IP depende de `TRUST_PROXY_HOPS`. Con un valor menor al real, todos comparten la IP del proxy.

### Limpieza periódica

Corre cada hora dentro del proceso de la API: historial de GPS (`TRACKING_HISTORY_DAYS`) y sesiones u OTP vencidos hace
más de 7 días (`SessionCleanupService`; conserva la última sesión de cada usuario, de la que sale el "último ingreso").

### Zona horaria

La hora civil del servicio es `America/Guayaquil` (UTC-5, sin DST). Fechas de servicio (`DATE`)
y horas programadas (`TIME`) son civiles; los instantes reales (`plannedStartAt`,
`startedAt`, …) son `TIMESTAMPTZ`. En los contenedores se fija `TZ=America/Guayaquil`.

## Puesta en marcha local

```bash
cd apps/api
cp .env.example .env                      # ajusta valores; nunca se versiona
docker compose -f docker-compose.dev.yml up -d   # PostgreSQL de desarrollo (5433) y de test (5434)
pnpm install --frozen-lockfile
pnpm prisma migrate deploy
pnpm prisma generate
pnpm prisma:seed                          # crea los SUPER_ADMIN de SUPER_ADMIN_EMAILS
pnpm start:dev                            # http://localhost:3000  (Swagger en /docs)
```

Para desarrollo con emulador Android y app, el script [`scripts/dev-stack.sh`](../../scripts/dev-stack.sh)
levanta base de datos, API, Metro y la app (ver [`../app/build-and-release.md`](../app/build-and-release.md)).

Sin SMTP configurado el correo no sale: pon `AUTH_DEV_EXPOSE_OTP=true` en `.env` para
recibir el código OTP en la respuesta de `POST /auth/request-code` (solo desarrollo).

## Scripts de `package.json`

| Script | Qué hace |
|---|---|
| `start:dev` | API en modo watch. |
| `build` / `start:prod` | Compila a `dist/` y ejecuta `node dist/src/main.js`. |
| `lint`, `typecheck`, `test` | Gates estáticos y pruebas unitarias. |
| `test:*:integration`, `test:e2e` | Pruebas contra PostgreSQL aislado (ver [`testing.md`](./testing.md)). |
| `prisma:validate / generate / migrate / studio` | Utilidades de Prisma. |
| `prisma:seed` | Seed base: usuarios `SUPER_ADMIN` de `SUPER_ADMIN_EMAILS`. |
| `prisma:seed:reference` | Carga el dataset de referencia de Guayaquil y materializa salidas. |
| `departures:materialize` | Genera salidas para un rango. Normalmente no hace falta: la API lo hace sola. |
| `tracking:simulate` | Simula un bus de Hunter contra una API local. |
| `export:openapi`, `generate:mobile-contracts`, `verify:mobile-contracts`, `test:openapi` | Contrato OpenAPI y tipos de la app. |

## Documentos relacionados

- [`../MAPA_DEL_SISTEMA.md`](../MAPA_DEL_SISTEMA.md) — visión completa de la plataforma.
- [`domain.md`](./domain.md) — modelo de datos y reglas de negocio.
- [`endpoints.md`](./endpoints.md) — superficie HTTP y quién la consume.
- [`auth-flow.md`](./auth-flow.md) y [`auth-client-guide.md`](./auth-client-guide.md) — flujo de autenticación.
- [`configuration.md`](./configuration.md) — todas las variables de entorno.
- [`deployment.md`](./deployment.md) — Docker, Dokploy, migraciones, respaldo.
- [`testing.md`](./testing.md) — gates y pruebas.
- [`conventions.md`](./conventions.md) — reglas para contribuir.
- [`tracking-hunter.md`](./tracking-hunter.md) — tracking en tiempo real con Hunter DataForward (webhook, modelo, apps, operación automática, simulador).
