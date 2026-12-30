# Misma versión mayor que el servicio `postgres`: pg_dump no puede respaldar un servidor más nuevo.
FROM postgres:17-alpine
COPY --chmod=755 backup.sh /usr/local/bin/backup.sh
ENTRYPOINT ["/usr/local/bin/backup.sh"]
CMD ["loop"]
