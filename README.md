# UPS GO

Plataforma institucional de transporte de la Universidad Politécnica Salesiana (Guayaquil): los estudiantes consultan
campus, líneas, salidas y buses asignados; los conductores ejecutan el servicio que se les asignó; la administración
opera todo desde el panel web. Los buses reportan su posición por GPS (Hunter).

**¿Vas a mantener el proyecto?** Empieza por el [mapa del sistema](./docs/MAPA_DEL_SISTEMA.md). ¿Vas a operar el servidor?
La [guía de operación](./docs/operacion.md).

## Estructura

| Ruta | Contenido |
|---|---|
| [`apps/api`](./apps/api) | Backend NestJS + Prisma + PostgreSQL. |
| [`apps/mobile`](./apps/mobile) | App Expo / React Native (Student y Driver). |
| [`apps/web`](./apps/web) | Panel administrativo Next.js, servido en `/panel`. |
| [`deploy`](./deploy) | Gateway (Caddy) y respaldos. |
| [`docs`](./docs/README.md) | Documentación: `api/`, `app/`, `web/` e `history/`. |
| [`scripts`](./scripts) | `dev-stack.sh` (desarrollo local con emulador) y `carga/` (prueba de carga local). |
| [`docker-compose.yml`](./docker-compose.yml) | Despliegue completo. |

## Inicio rápido

### Desplegar con Docker

```bash
deploy/upsgo.sh configurar      # genera .env con credenciales nuevas
deploy/upsgo.sh correo          # datos SMTP
deploy/upsgo.sh levantar
```

Instalar en un servidor propio: [`docs/despliegue-servidor.md`](./docs/despliegue-servidor.md). Operarlo: [`docs/operacion.md`](./docs/operacion.md).

### Desarrollo de la API

```bash
cd apps/api
cp .env.example .env
docker compose -f docker-compose.dev.yml up -d
pnpm install --frozen-lockfile && pnpm prisma migrate deploy && pnpm start:dev
```

### Desarrollo de la app

```bash
cd apps/mobile
cp .env.example .env            # EXPO_PUBLIC_API_URL
npm ci && npm run verify
```

Stack completo en emulador: `./scripts/dev-stack.sh`. Detalles en [`docs/app`](./docs/app/README.md).

## Variables de entorno

| Archivo | Para |
|---|---|
| [`.env.example`](./.env.example) | `docker-compose.yml` (despliegue). |
| [`apps/api/.env.example`](./apps/api/.env.example) | API en desarrollo local. |
| [`apps/mobile/.env.example`](./apps/mobile/.env.example) | App móvil (`EXPO_PUBLIC_API_URL`). |

Los `.env` reales no se versionan. Referencia de cada variable: [`docs/api/configuration.md`](./docs/api/configuration.md).

## Calidad

CI (`.github/workflows/ci.yml`) ejecuta, para la API, migraciones, integraciones contra PostgreSQL, lint, typecheck, build,
pruebas, contrato OpenAPI y verificación de tipos generados; para la app, `npm run verify` y exportación Android; para el panel, `pnpm verify`; y valida los archivos de despliegue.
Reglas de contribución: [`docs/api/conventions.md`](./docs/api/conventions.md) y [`docs/app/conventions.md`](./docs/app/conventions.md).

## Estado

App, API, panel web, GPS en tiempo real, horarios autorrenovables y despliegue funcionales. No hay hora estimada de
llegada por tráfico ni notificaciones push. Límites conocidos:
[mapa del sistema](./docs/MAPA_DEL_SISTEMA.md#11-límites-conocidos).
