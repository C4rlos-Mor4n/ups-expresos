# Operación de UPS GO

Guía para quien administra el servidor: desplegar, respaldar, vigilar y resolver averías. Cómo está hecho el sistema:
[`MAPA_DEL_SISTEMA.md`](./MAPA_DEL_SISTEMA.md). Variables: [`api/configuration.md`](./api/configuration.md).

## Entornos

Cada entorno (pruebas, producción) necesita **su propio** subdominio, `.env`, base de datos, clave de Hunter y APK. No
compartas ninguno: un APK de pruebas apuntando a producción escribiría datos falsos en la operación real.

## Desplegar

### Primera vez en un servidor propio

Requisitos: Docker con Compose, el dominio apuntando a la IP del servidor, y los puertos 80 y 443 abiertos.

```bash
git clone <repositorio> ups-go && cd ups-go
cp .env.example .env     # completar todo; los secretos con: openssl rand -base64 48
docker compose -f docker-compose.yml -f docker-compose.https.yml up -d --build
curl https://<dominio>/health        # {"status":"ok",...}
```

- El certificado se pide y se renueva solo. Con uno propio de la universidad: `TLS_DIRECTIVE` y `TLS_CERTS_DIR` en `.env`.
- Con un proxy que ya gestiona HTTPS (Dokploy/Traefik), usa solo `docker-compose.yml`, apunta el dominio al servicio
  **`gateway`, puerto 80**, y deja `TRUST_PROXY_HOPS=2`.
- Salida a Internet necesaria: SMTP, Docker Hub, npm (al construir) y Let's Encrypt.

Luego los datos de transporte (solo la primera vez; **borra** horarios y asignaciones existentes):

```bash
docker compose exec api node dist/scripts/seed-from-reference.js
```

### Actualizar

```bash
docker compose exec backup backup.sh once     # respaldo antes de tocar nada
git pull
docker compose up -d --build                  # añade -f docker-compose.https.yml si lo usas
docker compose logs --since 2m migrate api
```

`migrate` aplica las migraciones antes de arrancar la API. En Dokploy, un push a `main` dispara todo esto.

### Volver atrás

```bash
git checkout <commit anterior> && docker compose up -d --build
```

Las migraciones se escriben aditivas, así que la versión anterior funciona con la base nueva. Restaura un respaldo solo si
se dañaron datos.

## Respaldos

El servicio `backup` respalda al arrancar y cada día a las `BACKUP_HOUR` (03:00), conserva `BACKUP_KEEP_DAYS` (14) y
comprueba que cada archivo sea legible antes de borrar los viejos.

```bash
docker compose exec backup backup.sh once                 # ahora mismo
docker compose exec backup ls -lh /backups                # ver los que hay
docker compose cp backup:/backups/<archivo>.dump .        # sacarlo del servidor
```

⚠️ Los respaldos viven en **el mismo servidor**. Copia uno fuera cada semana como mínimo: si se pierde el disco, se
pierden con él.

Restaurar **reemplaza los datos actuales**:

```bash
docker compose stop api
docker compose exec -e CONFIRM_RESTORE=YES backup backup.sh restore <archivo>.dump
docker compose start api
```

## Tareas de la administración

| Tarea | Cuándo | Dónde |
|---|---|---|
| Registrar feriados y vacaciones | Al conocer el calendario académico | Panel → Horarios |
| Asignar bus y conductor | Cada día | Panel → Salidas |
| Vincular un GPS nuevo a su bus | Al instalarse el equipo | Panel → GPS |
| Dar acceso a un conductor | Al contratarlo | Panel → Conductores |
| Renovar horarios para el año siguiente | **Nunca**: es automático | — |

## Vigilar

```bash
docker compose ps                                         # todo "healthy"
docker compose logs -f api
docker compose logs api | grep "Schedule maintenance"     # renovación y generación de salidas
docker compose logs api | grep "Hunter webhook ok" | tail -3   # último GPS recibido
docker stats --no-stream
```

Configura un monitor externo que consulte `https://<dominio>/health` cada minuto: responde 503 si la base falla. Los
logs rotan solos (10 MB × 5 por servicio).

## Averías frecuentes

| Síntoma | Causa probable | Qué hacer |
|---|---|---|
| La API no arranca y el log nombra una variable | Falta o es inválida en `.env` | Corregirla. En producción los secretos JWT necesitan 32 caracteres y ser distintos |
| No llega el código de acceso | SMTP | Buscar `Mail delivery failed` en el log de la API; revisar credenciales, cuota y carpeta de spam |
| La app no muestra salidas | Calendario sin publicar, vencido sin renovación automática, o feriado | Panel → Horarios. En el log: `Active line without a published calendar` |
| Un bus no aparece en el mapa | GPS sin vincular, recorrido sin iniciar, o sin reportes | Panel → GPS: ¿último reporte?, ¿bus? |
| Ningún bus se actualiza | Hunter dejó de enviar o cambió el formato | Log: `Rejected Hunter payload (400)` = formato; `rechazado (401)` = clave; nada = Hunter no envía |
| Muchos usuarios ven "demasiadas solicitudes" | `TRUST_PROXY_HOPS` menor al real: todos comparten la IP del proxy | 2 con Dokploy/ngrok, 1 con `docker-compose.https.yml` |
| El panel cierra la sesión | Cuenta desactivada o cambio de rol | Panel → Usuarios |
| Error de certificado | El dominio no apunta al servidor o el puerto 80 está cerrado | `docker compose logs gateway` |
| Disco lleno | Imágenes viejas de Docker | `docker image prune -a` |

## Rotar la clave de Hunter

1. Genera otra: `openssl rand -base64 32`.
2. Acuerda la hora con Hunter: entre el cambio de un lado y del otro los reportes se rechazan.
3. Cambia `HUNTER_WEBHOOK_TOKEN` en `.env` y ejecuta `docker compose up -d api`.
4. Verifica `Hunter webhook ok` en el log.

Hazlo antes de pasar a producción: la clave de pruebas circuló por correo.

## Capacidad medida

Medido el 30/12/2026 con [`scripts/carga/carga.mjs`](../scripts/carga/carga.mjs) sobre las imágenes de producción, con
topes de 1 CPU para la API y 0,8 para PostgreSQL. Todos los estudiantes comparten una IP y 35 buses reportan a la vez.

| Estudiantes con el mapa abierto | Solicitudes/s | Posición en vivo, p95 | Errores |
|---|---|---|---|
| 300 | 38 | 8 ms | 0 |
| 1.000 | 122 | 10 ms | 0 |
| 2.000 | 243 | 21 ms | 0 |
| 4.000 | 367 | 2.532 ms | 0 |

El límite es la CPU de la API: entre 2.000 y 4.000 simultáneos empieza a responder lento, sin fallar. La memoria no pasó
de 100 MB por servicio. Son tiempos dentro del servidor, sin contar la red del usuario.

Repetir la prueba (**solo local**; el script se niega a usar un servidor remoto y deja datos ficticios):

```bash
API_URL=http://localhost:3000 DATABASE_URL=... JWT_ACCESS_SECRET=... HUNTER_WEBHOOK_TOKEN=... \
  node scripts/carga/carga.mjs --etapas 300,1000,2000 --segundos 12
```

## Antes de abrir a usuarios

- [ ] `APP_ENV=production`, `AUTH_DEV_EXPOSE_OTP=false`, `SWAGGER_ENABLED=false`.
- [ ] Secretos propios de este entorno; clave de Hunter nueva.
- [ ] Llega el código a un correo `@est.ups.edu.ec` y a uno `@ups.edu.ec`, y la cuota diaria del correo alcanza.
- [ ] `https://<dominio>/health` responde y hay un monitor externo.
- [ ] Un respaldo restaurado de prueba y una copia fuera del servidor.
- [ ] Feriados del período registrados.
- [ ] Todos los buses con GPS vinculado.
- [ ] El APK apunta a este dominio.
