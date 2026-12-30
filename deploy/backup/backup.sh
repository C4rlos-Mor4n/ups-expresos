#!/bin/sh
# Respaldo diario de PostgreSQL. Lo ejecuta el servicio `backup` de docker-compose.yml.
#
#   backup.sh loop      respalda al arrancar y luego cada día a BACKUP_HOUR (hora de Guayaquil)
#   backup.sh once      un respaldo inmediato
#   backup.sh restore ARCHIVO   restaura en la base (DESTRUCTIVO: exige CONFIRM_RESTORE=YES)
#
# Formato: pg_dump -Fc (comprimido). Un respaldo solo cuenta si pg_restore puede leer su índice;
# los antiguos se borran únicamente después de que el nuevo sea válido.
set -eu
umask 077

DIR=/backups
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
HOUR="${BACKUP_HOUR:-03}"
HOUR="${HOUR#0}"; HOUR="${HOUR:-0}"   # "08" sería octal inválido para el shell; "0" y "00" son medianoche

log() { echo "$(date '+%F %T') backup: $*"; }

once() {
  name="ups_go-$(date +%Y%m%d-%H%M%S).dump"
  tmp="$DIR/.$name.tmp"
  if pg_dump -Fc -f "$tmp" && pg_restore --list "$tmp" >/dev/null; then
    mv "$tmp" "$DIR/$name"
    log "ok $name ($(du -h "$DIR/$name" | cut -f1))"
    find "$DIR" -maxdepth 1 -name 'ups_go-*.dump' -mtime +"$KEEP_DAYS" -delete
  else
    rm -f "$tmp"
    log "ERROR: no se pudo crear el respaldo; se conservan los anteriores"
    return 1
  fi
}

case "${1:-loop}" in
  once) once ;;
  restore)
    file="$DIR/$(basename "${2:?Indica el archivo a restaurar}")"
    [ "${CONFIRM_RESTORE:-}" = "YES" ] || { log "Falta CONFIRM_RESTORE=YES: esto reemplaza los datos actuales"; exit 1; }
    pg_restore --list "$file" >/dev/null
    pg_restore --clean --if-exists --no-owner --single-transaction -d "$PGDATABASE" "$file"
    log "restaurado $(basename "$file")"
    ;;
  loop)
    rm -f "$DIR"/.ups_go-*.tmp   # restos de un respaldo interrumpido
    once || true
    while :; do
      # Segundos hasta la próxima HOUR:00.
      now=$(( $(date +%s) - $(date -d "$(date +%F) 00:00:00" +%s) ))
      wait=$(( HOUR * 3600 - now ))
      [ "$wait" -gt 0 ] || wait=$(( wait + 86400 ))
      sleep "$wait" & wait $! || true
      once || true
    done
    ;;
  *) echo "uso: backup.sh loop|once|restore ARCHIVO" >&2; exit 2 ;;
esac
