# Desplegar UPS GO en un servidor propio (staging o producción)

Guía para ejecutar el despliegue **de principio a fin sin Dokploy ni ngrok**, escrita para que la siga una persona o una
IA con acceso SSH al servidor. Cada paso dice qué ejecutar, qué resultado esperar y cuándo parar.

Qué hace cada pieza: [`MAPA_DEL_SISTEMA.md`](./MAPA_DEL_SISTEMA.md). Operación diaria y averías:
[`operacion.md`](./operacion.md).

## Instrucciones para la IA que ejecuta esto

**Objetivo:** dejar UPS GO funcionando en el servidor, comprobado con `deploy/upsgo.sh verificar`, y listo para que al
llegar el dominio baste **un comando**.

**Reglas**

1. Sigue los pasos en orden. Si uno no da el resultado esperado, **para y repórtalo**; no improvises alternativas.
2. No muestres ni copies el contenido de `.env`, claves ni códigos en la conversación, los logs o un archivo. Para comprobar
   una variable, di si está definida, no su valor.
3. Las contraseñas (VPN, SSH, SMTP) las escribe la persona en su terminal. No las pidas por chat.
4. El servidor es de la universidad: antes de cambiar el firewall, la red de Docker o reiniciar, muestra el comando y espera
   un sí. No toques otros servicios ni contenedores que ya existan.
5. Nunca ejecutes `docker compose down -v`, `docker volume rm` ni `seed-from-reference --reset`: borran la base.
6. No edites el código en el servidor. Si algo del repositorio falla, repórtalo con el error exacto.
7. No actives `sin-correo` en un servidor accesible desde Internet: deja entrar a cualquiera como administrador.

**Al terminar, entrega:** resultado de cada paso, salida completa de `deploy/upsgo.sh verificar`, versión desplegada
(`git rev-parse --short HEAD`), respuestas del paso 1 y lo que quede pendiente.

## Qué se va a levantar

```mermaid
flowchart LR
  I["Internet o VPN"] -->|80 / 443| C["gateway (Caddy)<br/>proxy inverso + HTTPS"]
  C -->|"/panel*"| W["web :3001"]
  C -->|resto| A["api :3000"]
  W --> A
  A --> P[("postgres")]
  B["backup<br/>03:00 diario"] --> P
```

Solo `gateway` publica puertos (80 y 443). La base de datos no es accesible desde fuera.

**Proxy:** ya viene incluido (Caddy). No instales nginx, Traefik ni certbot: competirían por los puertos 80 y 443.

**Balanceador:** no hace falta y **no se debe añadir ahora**. Una sola API atendió 2.000 estudiantes simultáneos con 1 CPU.
Además, los contadores que limitan intentos de ingreso viven en la memoria de la API: con dos copias, cada una contaría por
separado y el límite dejaría de proteger. Si algún día se necesita, primero hay que mover esos contadores a Redis.

## Paso 1. Averiguar antes de tocar nada

Preguntas para TI de la universidad. Cambian el camino:

| Pregunta | Por qué importa |
|---|---|
| ¿El servidor tiene **IP pública** o solo se llega por VPN? | Solo VPN: Hunter no puede enviar el GPS, el certificado automático no sale y la app solo funciona en teléfonos con la VPN |
| ¿Los puertos **80 y 443** están abiertos desde Internet? | El certificado automático necesita el 80 |
| ¿Hay otro proxy o firewall de la UPS delante? ¿Termina él el HTTPS? | Cambia el modo; ver [Con un proxy de la UPS delante](#con-un-proxy-de-la-ups-delante) |
| ¿El servidor sale a Internet por HTTPS (443)? | Lo necesita para descargar Docker, Node y librerías |
| ¿Qué servidor SMTP usamos para `noreply@ups.edu.ec`, y puede el servidor salir por el puerto 587? | Sin correo nadie puede ingresar |
| ¿Qué redes internas usa la UPS (10.x, 172.x, 192.168.x)? | Docker puede chocar con ellas y **cortar la conexión SSH** |

Requisitos mínimos: Ubuntu 22.04 o 24.04, 2 vCPU, 4 GB de RAM, 40 GB de disco, usuario con `sudo`.

En el servidor, solo lectura:

```bash
lsb_release -ds; nproc; free -h | sed -n 2p; df -h / | tail -1; timedatectl | grep -E "zone|synchronized"
ip -4 route                                    # redes que ya usa el servidor
sudo ss -ltnp | grep -E ':(80|443) ' || echo "80 y 443 libres"
docker version --format '{{.Server.Version}}' 2>/dev/null || echo "sin Docker"
for h in github.com registry-1.docker.io registry.npmjs.org deb.debian.org; do
  curl -s -m 10 -o /dev/null -w "$h %{http_code}\n" https://$h || echo "$h SIN ACCESO"; done
```

**Para si:** los puertos 80 o 443 están ocupados (di por qué programa), no hay acceso a esos sitios (ver
[Servidor sin salida a Internet](#servidor-sin-salida-a-internet)) o el reloj no está sincronizado.

## Paso 2. Docker y red

Si no hay Docker, instálalo desde el repositorio oficial (<https://docs.docker.com/engine/install/ubuntu/>), con
`docker-compose-plugin`. Comprueba `docker compose version` (v2 o superior).

⚠️ **Antes de arrancar contenedores**, mira la salida de `ip -4 route`. Docker crea redes en `172.17.0.0`–`172.31.0.0` y
`192.168.0.0`. Si la VPN o la UPS usan alguna, asigna a Docker otra que esté libre (**confirma primero con la persona**):

```bash
# Solo si hay riesgo de choque. Cambia 10.213.0.0/16 si ya se usa. No pises un daemon.json existente.
echo '{ "bip": "10.213.0.1/24", "default-address-pools": [ { "base": "10.213.128.0/17", "size": 24 } ] }' | sudo tee /etc/docker/daemon.json
sudo systemctl restart docker
```

Firewall, si está activo: permite SSH **antes** que nada, luego 80 y 443. No abras 3000, 3001 ni 5432.

Zona horaria: los contenedores ya usan `America/Guayaquil`; no hace falta cambiar la del servidor.

## Paso 3. Descargar el proyecto

```bash
sudo mkdir -p /opt/ups-go && sudo chown "$USER" /opt/ups-go
git clone https://github.com/C4rlos-Mor4n/ups-expresos.git /opt/ups-go
cd /opt/ups-go && git log --oneline -1
```

Si el repositorio es privado, usa una *deploy key* de solo lectura que la persona agregue en GitHub.

## Paso 4. Generar las credenciales

```bash
deploy/upsgo.sh configurar
```

Pide el correo del super administrador y crea `.env` (permisos 600) con contraseñas nuevas para la base de datos, las
sesiones y el webhook de Hunter. **No las muestra** y se niega a pisar un `.env` existente.

Correo saliente. La persona lo ejecuta en su terminal, porque pide la contraseña:

```bash
deploy/upsgo.sh correo
```

¿Aún no hay SMTP **y** el servidor solo se alcanza por VPN? Entonces, provisionalmente:

```bash
deploy/upsgo.sh sin-correo
```

En ese modo el código de acceso vuelve en la respuesta de `POST /auth/request-code`. El panel no lo muestra; se obtiene con:

```bash
curl -s -X POST http://127.0.0.1/auth/request-code -H 'content-type: application/json' -d '{"email":"<super admin>"}'
```

Guarda una copia de `.env` en un gestor de contraseñas: sin ella, un respaldo restaurado en otro servidor deja a todos
sin sesión y a Hunter sin acceso.

## Paso 5. Levantar

```bash
deploy/upsgo.sh levantar
```

La primera vez construye las imágenes (5 a 15 minutos). Debe terminar en `RESULTADO: todo correcto`. Si falla por
configuración, dice qué variable está mal.

## Paso 6. Cargar líneas, paradas y horarios

Solo en una base vacía; si ya hay datos, el comando se niega:

```bash
deploy/upsgo.sh datos-iniciales
deploy/upsgo.sh verificar
```

Ahora `verificar` debe mostrar salidas programadas. Abre `http://<IP del servidor>/panel`, entra con el super
administrador y revisa Horarios, Paradas y Salidas.

¿Prefieres traer los datos del entorno anterior? No uses `datos-iniciales`; restaura un respaldo
([operación](./operacion.md#respaldos)).

**Hasta aquí se llega sin dominio.** Sin él, el panel y la API se prueban por IP, pero la app no: Android bloquea HTTP sin
cifrar.

## Paso 7. Cuando llegue el dominio

1. TI crea un registro **A** del dominio hacia la IP del servidor. Compruébalo: `getent hosts <dominio>`.
2. Un solo comando:

   ```bash
   deploy/upsgo.sh dominio upsgo.ejemplo.edu.ec
   ```

   Cambia la configuración, pide el certificado HTTPS y verifica todo por `https://`. La renovación es automática.
3. Prueba el ingreso real: entra en `https://<dominio>/panel` y confirma que **llega el correo** con el código.
4. Entrega a Hunter la dirección `https://<dominio>/integrations/hunter/dataforward` y la clave. La persona la ve con
   `deploy/upsgo.sh clave-hunter` y la envía por un canal privado, no por un correo con varias personas en copia.
5. Avisa a quien compila la app: hay que generar un APK nuevo con `EXPO_PUBLIC_API_URL=https://<dominio>`
   ([guía](./app/build-and-release.md)).

### Certificado

| Situación | Qué hacer |
|---|---|
| IP pública y puertos 80/443 abiertos | Nada: sale solo |
| Servidor solo por VPN, o el 80 cerrado | Pide a TI un certificado para el dominio. Pon `fullchain.pem` y `privkey.pem` en `deploy/certs/` y en `.env`: `TLS_DIRECTIVE='tls /certs/fullchain.pem /certs/privkey.pem'`. Luego ejecuta `dominio`. Renovarlo será manual |
| `dominio` falla | `docker compose logs --tail 30 gateway`. Lo habitual: el DNS no apunta aquí o el puerto 80 está cerrado. Let's Encrypt limita los intentos fallidos: corrige la causa antes de repetir |

## Paso 8. Comprobación final

- [ ] `deploy/upsgo.sh verificar` termina en `todo correcto`, sin avisos.
- [ ] Tras `sudo reboot` (**con permiso**), todo vuelve a levantar solo.
- [ ] Llega el código a un correo `@ups.edu.ec` y a uno `@est.ups.edu.ec`.
- [ ] En Panel → GPS aparece al menos un equipo de Hunter con reporte reciente.
- [ ] Feriados próximos registrados en Panel → Horarios.
- [ ] Una copia del respaldo fuera del servidor.
- [ ] Un monitor externo consulta `https://<dominio>/health`.

## Casos especiales

### Con un proxy de la UPS delante

Si TI ya termina el HTTPS en otro equipo y reenvía a este servidor, el gateway debe hablar HTTP y confiar en ese proxy. En
`.env` cambia dos variables y publica el puerto 80 con un archivo `docker-compose.override.yml` propio del servidor:

```bash
# .env
COMPOSE_FILE='docker-compose.yml:docker-compose.override.yml'
TRUST_PROXY_HOPS='2'
```

```yaml
# docker-compose.override.yml
services:
  gateway:
    ports: ["80:80"]
```

Levanta con `docker compose up -d --build`. En este modo `verificar` y `dominio` no aplican: comprueba
`https://<dominio>/health` y `https://<dominio>/panel/login` desde fuera. El puerto 80 debe aceptar conexiones **solo** del
proxy de la UPS; si no, cualquiera puede falsificar su IP. TI debe enviar `X-Forwarded-For` y `X-Forwarded-Proto: https`.

### Servidor sin salida a Internet

Construye en otra máquina con la misma arquitectura y Docker, y traslada las imágenes:

```bash
# En la máquina con Internet, dentro del repositorio y con un .env cualquiera válido
docker compose build && docker pull postgres:17-alpine
docker save ups-go-api ups-go-web ups-go-gateway ups-go-backup postgres:17-alpine | gzip > ups-go-imagenes.tar.gz
# En el servidor
gunzip -c ups-go-imagenes.tar.gz | docker load
deploy/upsgo.sh levantar --sin-construir
```

El servidor igual necesita salir al SMTP.

### Staging y producción

Usa un servidor por entorno, o al menos dos carpetas con `COMPOSE_PROJECT_NAME` distinto (solo una puede publicar 80 y
443). Repite esta guía completa en producción: credenciales, dominio, clave de Hunter y APK **propios**. No copies el
`.env` de staging.

## Actualizar y volver atrás

```bash
deploy/upsgo.sh actualizar        # respaldo, git pull, construir, levantar y verificar
```

Volver a la versión anterior: `git checkout <commit>` y `deploy/upsgo.sh levantar`. Las migraciones solo agregan, así que la
versión anterior funciona con la base nueva.
