#!/usr/bin/env bash
# UPS GO — instalación y operación en un servidor propio (sin Dokploy). Solo necesita Docker.
#
#   deploy/upsgo.sh configurar            genera .env con credenciales nuevas (no pisa uno existente)
#   deploy/upsgo.sh correo                pide los datos SMTP y los guarda (la clave no se muestra)
#   deploy/upsgo.sh sin-correo            modo provisional de pruebas por VPN, sin SMTP
#   deploy/upsgo.sh levantar              construye y arranca todo, y espera a que esté sano
#   deploy/upsgo.sh datos-iniciales       carga líneas, paradas y horarios (solo en una base vacía)
#   deploy/upsgo.sh dominio DOMINIO       pasa de HTTP por IP a https://DOMINIO
#   deploy/upsgo.sh verificar             comprueba el despliegue completo
#   deploy/upsgo.sh clave-hunter          muestra la clave que hay que entregar a Hunter
#   deploy/upsgo.sh actualizar            respaldo + git pull + levantar
#
# Nada de esto imprime secretos, salvo `clave-hunter`. Guía: docs/despliegue-servidor.md
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
ENV_FILE=.env

fallo() { echo "ERROR: $*" >&2; exit 1; }
ok()    { echo "  ok    $*"; }
mal()   { echo "  FALLA $*"; FALLAS=$((FALLAS + 1)); }
aviso() { echo "  aviso $*"; }

requiere_env() { [ -f "$ENV_FILE" ] || fallo "No existe .env. Ejecuta primero: deploy/upsgo.sh configurar"; }

# Lee una variable de .env sin ejecutarlo.
leer() {
  local v; v="$(sed -n "s/^$1=//p" "$ENV_FILE" | tail -1)"
  v="${v#\'}"; v="${v%\'}"; v="${v#\"}"; v="${v%\"}"; printf '%s' "$v"
}

# Escribe una variable entre comillas simples, para que Compose no interprete $ ni #.
escribir() {
  case "$2" in *\'*|*$'\n'*) fallo "$1 no puede contener comillas simples ni saltos de línea" ;; esac
  local tmp; tmp="$(mktemp "$ENV_FILE.XXXXXX")"; chmod 600 "$tmp"
  CLAVE="$1" VALOR="$2" awk '
    BEGIN { k = ENVIRON["CLAVE"]; linea = k "=\047" ENVIRON["VALOR"] "\047" }
    index($0, k "=") == 1 { if (!hecho) print linea; hecho = 1; next }
    { print }
    END { if (!hecho) print linea }' "$ENV_FILE" > "$tmp"
  mv "$tmp" "$ENV_FILE"
}

comprobar_docker() {
  docker info >/dev/null 2>&1 || fallo "Docker no responde. ¿Está instalado y tu usuario tiene permiso?"
  docker compose version >/dev/null 2>&1 || fallo "Falta el plugin docker compose v2"
}

configurar() {
  [ ! -f "$ENV_FILE" ] || fallo ".env ya existe y no se toca: cambiar POSTGRES_PASSWORD dejaría la API sin acceso a su base"
  command -v openssl >/dev/null || fallo "Falta openssl"
  local admins="${SUPER_ADMIN_EMAILS:-}"
  if [ -z "$admins" ]; then read -r -p "Correo(s) del super administrador, separados por coma: " admins; fi
  [[ "$admins" == *@*.* ]] || fallo "Hace falta al menos un correo de super administrador"

  umask 077
  cp .env.example "$ENV_FILE"
  escribir COMPOSE_FILE docker-compose.yml:docker-compose.https.yml
  escribir COMPOSE_PROFILES ""
  escribir POSTGRES_PASSWORD "$(openssl rand -hex 24)"
  escribir JWT_ACCESS_SECRET "$(openssl rand -hex 48)"
  escribir JWT_REFRESH_SECRET "$(openssl rand -hex 48)"
  escribir HUNTER_WEBHOOK_TOKEN "$(openssl rand -hex 24)"
  escribir SUPER_ADMIN_EMAILS "$admins"
  escribir APP_ENV production
  escribir AUTH_DEV_EXPOSE_OTP false
  escribir SWAGGER_ENABLED false
  escribir TRUST_PROXY_HOPS 1
  # Sin dominio todavía: HTTP en el puerto 80 por la IP del servidor. Lo cambia `dominio`.
  escribir PUBLIC_DOMAIN :80
  escribir TLS_DIRECTIVE ""
  escribir SMTP_HOST ""
  escribir SMTP_USER ""
  escribir SMTP_PASS ""
  escribir SMTP_FROM ""
  echo "Listo: .env creado con credenciales nuevas (permisos 600)."
  echo "Siguiente: deploy/upsgo.sh correo   (o 'sin-correo' si aún no hay SMTP)"
}

correo() {
  requiere_env
  local host port user pass from
  read -r -p "Servidor SMTP (ej. smtp.office365.com): " host
  read -r -p "Puerto [587]: " port; port="${port:-587}"
  read -r -p "Usuario: " user
  read -r -s -p "Contraseña (no se muestra): " pass; echo
  read -r -p "Remitente [$user]: " from; from="${from:-$user}"
  [ -n "$host" ] && [ -n "$user" ] && [ -n "$pass" ] || fallo "Servidor, usuario y contraseña son obligatorios"
  [[ "$from" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]] || fallo "El remitente debe ser solo un correo, por ejemplo noreply@ups.edu.ec"
  escribir SMTP_HOST "$host"; escribir SMTP_PORT "$port"
  if [ "$port" = 465 ]; then escribir SMTP_SECURE true; else escribir SMTP_SECURE false; fi
  escribir SMTP_USER "$user"; escribir SMTP_PASS "$pass"; escribir SMTP_FROM "$from"
  escribir APP_ENV production; escribir AUTH_DEV_EXPOSE_OTP false
  echo "Correo guardado. Aplica con: deploy/upsgo.sh levantar"
}

# Modo provisional para probar por la VPN antes de tener SMTP: el código de acceso vuelve en la
# respuesta de la API, así que CUALQUIERA que llegue al servidor puede entrar como administrador.
sin_correo() {
  requiere_env
  [ "$(leer PUBLIC_DOMAIN)" = ":80" ] || fallo "Con dominio público no se permite: cualquiera entraría como administrador"
  escribir APP_ENV development; escribir AUTH_DEV_EXPOSE_OTP true
  echo "Modo sin correo activado. Úsalo solo si el servidor NO es accesible desde Internet."
}

esperar_sanos() {
  local s id estado reinicios
  for s in postgres api web; do
    printf '  esperando %s' "$s"
    for _ in $(seq 1 60); do
      id="$(docker compose ps -aq "$s" 2>/dev/null)"
      estado="$(docker inspect -f '{{.State.Health.Status}}' "$id" 2>/dev/null || true)"
      reinicios="$(docker inspect -f '{{.RestartCount}}' "$id" 2>/dev/null || echo 0)"
      if [ "$estado" = healthy ] || [ "$reinicios" -ge 2 ]; then break; fi
      printf .; sleep 2
    done
    echo " ${estado:-no arrancó}"
    [ "$estado" = healthy ] || diagnosticar "$s"
  done
}

# Muestra solo lo útil del log: si es configuración, el nombre de la variable y el motivo.
diagnosticar() {
  local log variables
  log="$(docker compose logs --no-log-prefix --tail 80 "$1" 2>&1 | sed 's/\x1b\[[0-9;]*m//g')"
  if [ "$1" = api ] && grep -q ZodError <<<"$log"; then
    variables="$(grep -oE "'[A-Z][A-Z0-9_]{3,}'|message: .*" <<<"$log" | sort -u | tr '\n' ' ')"
    fallo "La API rechaza la configuración de .env → $variables"
  fi
  [ "$1" != api ] || docker compose logs --no-log-prefix --tail 5 migrate >&2
  tail -25 <<<"$log" >&2
  fallo "$1 no quedó sano. Revisa el log de arriba"
}

levantar() {
  requiere_env; comprobar_docker
  if [ "$(leer AUTH_DEV_EXPOSE_OTP)" != true ] && [ -z "$(leer SMTP_PASS)" ]; then
    fallo "Falta el correo saliente: ejecuta 'deploy/upsgo.sh correo' (o 'sin-correo' para pruebas por VPN)"
  fi
  docker compose config -q
  if [ "${1:-}" = --sin-construir ]; then docker compose --progress quiet up -d --no-build; else docker compose --progress plain build && docker compose --progress quiet up -d; fi
  esperar_sanos
  verificar
}

datos_iniciales() {
  requiere_env; comprobar_docker
  local n; n="$(sql 'select count(*) from service_lines')"
  [ "$n" = 0 ] || fallo "La base ya tiene $n líneas. Este comando borraría horarios y asignaciones, así que no continúa"
  docker compose exec -T api node dist/scripts/seed-from-reference.js | tail -5
  docker compose exec -T api node_modules/.bin/tsx prisma/seed.ts
}

sql() { docker compose exec -T postgres psql -U "$(leer POSTGRES_USER)" -d "$(leer POSTGRES_DB)" -Atc "$1"; }

dominio() {
  requiere_env; comprobar_docker
  local d="${1:-}"
  [[ "$d" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] || fallo "Uso: deploy/upsgo.sh dominio upsgo.ejemplo.edu.ec (minúsculas, sin https://)"
  [ "$(leer AUTH_DEV_EXPOSE_OTP)" != true ] || fallo "Antes configura el correo ('deploy/upsgo.sh correo'): en modo sin correo cualquiera entraría como administrador"
  if ! getent hosts "$d" >/dev/null; then
    [ "${FORZAR:-}" = SI ] || fallo "$d todavía no resuelve en DNS. Pide a TI que lo apunte a este servidor (FORZAR=SI para seguir igual)"
  fi
  escribir PUBLIC_DOMAIN "$d"
  escribir APP_PUBLIC_URL "https://$d"
  docker compose up -d --no-build gateway api
  esperar_sanos
  echo "  pidiendo el certificado (hasta 90 s)"
  for _ in $(seq 1 30); do
    if curl -fsS -m 5 -o /dev/null "https://$d/health" 2>/dev/null; then verificar; return; fi
    sleep 3
  done
  docker compose logs --tail 15 gateway >&2
  fallo "https://$d no responde. Revisa docs/despliegue-servidor.md, sección Certificado"
}

verificar() {
  requiere_env; FALLAS=0
  local d base s estado c edad
  d="$(leer PUBLIC_DOMAIN)"
  if [ "$d" = ":80" ]; then base=http://127.0.0.1; else base="https://$d"; fi
  echo "Verificando $base"
  for s in postgres api web gateway backup; do
    estado="$(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$(docker compose ps -q "$s" 2>/dev/null)" 2>/dev/null || true)"
    case "$estado" in "running healthy"|"running ") ok "servicio $s" ;; *) mal "servicio $s: ${estado:-no existe}" ;; esac
  done
  codigo() { curl -s -m 10 -o /dev/null -w '%{http_code}' "$@" || true; }
  c="$(codigo "$base/health")";            [ "$c" = 200 ] && ok "API y base de datos" || mal "/health responde $c"
  c="$(codigo "$base/panel/login")";       [ "$c" = 200 ] && ok "panel" || mal "/panel/login responde $c"
  c="$(codigo "$base/student/campuses")";  [ "$c" = 401 ] && ok "la API exige sesión" || mal "/student/campuses sin sesión responde $c (esperado 401)"
  c="$(codigo -X POST -H 'content-type: application/json' -d '{}' "$base/integrations/hunter/dataforward")"
  [ "$c" = 401 ] && ok "el webhook exige clave" || mal "webhook sin clave responde $c (esperado 401)"
  # Con clave y cuerpo vacío debe responder 400: la clave es válida y no se guarda nada. Va por
  # stdin para que no aparezca en la lista de procesos.
  c="$(printf 'header = "X-API-Key: %s"\n' "$(leer HUNTER_WEBHOOK_TOKEN)" | curl -s -m 10 -K - -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{}' "$base/integrations/hunter/dataforward" || true)"
  [ "$c" = 400 ] && ok "el webhook acepta la clave configurada" || mal "webhook con clave responde $c (esperado 400)"
  c="$(sql "select count(*) from scheduled_departures where \"serviceDate\" >= current_date" 2>/dev/null || echo '?')"
  if [ "$c" = '?' ]; then mal "no se pudo consultar la base"; elif [ "$c" -gt 0 ]; then ok "$c salidas programadas desde hoy"; else aviso "no hay salidas: ejecuta 'datos-iniciales' o publica un calendario"; fi
  c="$(docker compose exec -T backup sh -c 'ls /backups/*.dump 2>/dev/null | wc -l' 2>/dev/null || echo 0)"
  [ "$c" -gt 0 ] && ok "$c respaldo(s)" || mal "no hay respaldos"
  if [ "$(leer AUTH_DEV_EXPOSE_OTP)" = true ]; then aviso "MODO SIN CORREO: cualquiera que alcance este servidor puede entrar como administrador"; fi
  if [ "$d" = ":80" ]; then aviso "sin dominio: HTTP sin cifrar. La app móvil necesita HTTPS"
  else
    edad="$(echo | openssl s_client -servername "$d" -connect "$d:443" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2 || true)"
    [ -n "$edad" ] && ok "certificado válido hasta $edad" || mal "no se pudo leer el certificado"
  fi
  [ "$FALLAS" = 0 ] && echo "RESULTADO: todo correcto" || fallo "$FALLAS comprobación(es) fallaron"
}

actualizar() {
  requiere_env; comprobar_docker
  docker compose exec -T backup backup.sh once
  git pull --ff-only
  levantar
}

case "${1:-}" in
  configurar) configurar ;;
  correo) correo ;;
  sin-correo) sin_correo ;;
  levantar) levantar "${2:-}" ;;
  datos-iniciales) datos_iniciales ;;
  dominio) dominio "${2:-}" ;;
  verificar) verificar ;;
  clave-hunter) requiere_env; leer HUNTER_WEBHOOK_TOKEN; echo ;;
  actualizar) actualizar ;;
  *) sed -n '2,16p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
