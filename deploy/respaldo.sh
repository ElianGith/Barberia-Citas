#!/bin/sh
# Respaldo diario de la base de datos (se programa con cron). Guarda los últimos 30 días.
set -e
cd "$(dirname "$0")"
DEST=/opt/barberia/respaldos
FECHA=$(date +%F)
mkdir -p "$DEST"
# VACUUM INTO genera una copia consistente aunque la app esté en uso.
docker compose exec -T app sh -c 'rm -f /app/data/respaldo.db && node --disable-warning=ExperimentalWarning -e "new (require(\"node:sqlite\").DatabaseSync)(\"/app/data/barberia.db\").exec(\"VACUUM INTO '"'"'/app/data/respaldo.db'"'"'\")"'
docker compose cp app:/app/data/respaldo.db "$DEST/barberia-$FECHA.db"
docker compose exec -T app rm -f /app/data/respaldo.db
find "$DEST" -name 'barberia-*.db' -mtime +30 -delete
echo "$(date '+%F %T') respaldo ok: $DEST/barberia-$FECHA.db"
