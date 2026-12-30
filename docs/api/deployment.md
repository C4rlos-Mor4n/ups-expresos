# Despliegue: imagen, datos y entorno de pruebas

Desplegar, actualizar, respaldar y resolver averías está en la [guía de operación](../operacion.md). Aquí queda lo
específico de la imagen de la API, la carga de datos y el entorno de pruebas con túnel.

## Imagen

[`apps/api/Dockerfile`](../../apps/api/Dockerfile): multi-etapa, Node 22, usuario sin privilegios y `HEALTHCHECK` sobre
`/health`. Conserva la CLI de Prisma para ejecutar migraciones y seeds desde el mismo artefacto: pesa más, pero evita
desajustes entre migrar y servir.

## Datos

En el contenedor `api` (`docker compose exec api sh`, o Dokploy → servicio → Terminal):

```sh
# Super administradores de SUPER_ADMIN_EMAILS. Idempotente.
node_modules/.bin/tsx prisma/seed.ts

# Carga inicial: campus, líneas, paradas, horarios y salidas.
# ⚠️ Reconstruye los horarios de esas líneas y BORRA sus salidas, asignaciones y recorridos.
#    Si ya hay asignaciones se niega a correr; para forzarlo: --reset.
node dist/scripts/seed-from-reference.js

# Generar salidas de un rango concreto. No destructivo. Normalmente no hace falta: la API las genera sola.
node dist/scripts/materialize-departures.js --from=2027-03-01 --to=2027-03-31
```

## Migraciones

- Las aplica el servicio `migrate` en cada despliegue (`prisma migrate deploy`, idempotente).
- Nunca se usa `prisma db push` en entornos compartidos.
- Deben ser aditivas: la versión anterior de la API y los APK instalados tienen que seguir funcionando.

## Entorno de pruebas sin dominio (ngrok)

El servicio `ngrok` (perfil `tunnel`) publica el gateway sin dominio propio. Variables en Dokploy, nunca en el repositorio:

```
COMPOSE_PROFILES=tunnel
NGROK_AUTHTOKEN=<secreto>
NGROK_URL=https://<dominio-estatico>.ngrok-free.app
APP_ENV=development          # permite AUTH_DEV_EXPOSE_OTP
AUTH_DEV_EXPOSE_OTP=true     # el código vuelve en la respuesta de /auth/request-code
SWAGGER_ENABLED=true
APP_PUBLIC_URL=<NGROK_URL>
```

- **Solo pruebas:** con `AUTH_DEV_EXPOSE_OTP=true` cualquiera puede entrar con cualquier correo permitido.
- ngrok gratuito muestra una página intermedia a los navegadores; los clientes de API no la ven. En `curl` añade
  `ngrok-skip-browser-warning: 1`.
- Hunter llegó a pausar el envío porque el dominio de ngrok tenía mala reputación. No sirve como destino definitivo.
