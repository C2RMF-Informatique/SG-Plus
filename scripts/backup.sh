#!/usr/bin/env bash
# Sauvegarde de SG+ : base PostgreSQL + pièces jointes + .env.
#
# Usage : bash scripts/backup.sh [dossier de l'application]
#   (par défaut le dossier qui contient ce script ; en prod, le dossier prod)
#   npm run backup  (depuis le dossier de l'application)
#
# Planifiée chaque nuit par la crontab de c2rmf-admin (voir README §8.4).
#
# Produit dans $BACKUP_DIR (défaut ~/backups/sgplus/auto), avec un horodatage :
#   sgplus-<date>.dump        base au format pg_dump custom (pg_restore)
#   sgplus-<date>.uploads.tgz pièces jointes (UPLOAD_DIR)
#   sgplus-<date>.env         copie du .env (contient des secrets : droits 600)
# Le dump est relu (pg_restore --list) : une sauvegarde illisible fait échouer
# le script. Conservation : 14 jours, plus la sauvegarde du 1er de chaque mois
# pendant 1 an. Journal : $BACKUP_DIR/backup.log.

set -euo pipefail
umask 077

APP_DIR="$(cd "${1:-$(dirname "$0")/..}" && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$HOME/backups/sgplus/auto}"
KEEP_DAYS="${KEEP_DAYS:-14}"
KEEP_MONTHLY_DAYS="${KEEP_MONTHLY_DAYS:-365}"
PG_BIN="${PG_BIN:-/usr/lib/postgresql/18/bin}"
STAMP="$(date +%Y%m%d-%H%M)"
BASE="$BACKUP_DIR/sgplus-$STAMP"

mkdir -p "$BACKUP_DIR"
LOG="$BACKUP_DIR/backup.log"
log() { echo "$(date '+%F %T') $*" | tee -a "$LOG"; }
fail() { log "ÉCHEC : $*"; exit 1; }

# Lit une variable du .env sans l'exécuter (pas de "source" : le fichier n'est
# pas du shell et peut contenir des caractères spéciaux).
env_get() { { grep -E "^$1=" "$APP_DIR/.env" || true; } | tail -1 | cut -d= -f2- | sed -E 's/^"(.*)"$/\1/'; }

[ -f "$APP_DIR/.env" ] || fail "pas de .env dans $APP_DIR"
DATABASE_URL="$(env_get DATABASE_URL)"
[ -n "$DATABASE_URL" ] || fail "DATABASE_URL absent du .env"
UPLOAD_DIR="$(env_get UPLOAD_DIR)"; UPLOAD_DIR="${UPLOAD_DIR:-$APP_DIR/uploads}"

log "Début ($APP_DIR)"

# 1. Base
"$PG_BIN/pg_dump" --format=custom --no-owner --file="$BASE.dump" "$DATABASE_URL" \
  || fail "pg_dump"
"$PG_BIN/pg_restore" --list "$BASE.dump" > /dev/null || fail "dump illisible ($BASE.dump)"

# 2. Pièces jointes
if [ -d "$UPLOAD_DIR" ]; then
  tar -czf "$BASE.uploads.tgz" -C "$(dirname "$UPLOAD_DIR")" "$(basename "$UPLOAD_DIR")" \
    || fail "archive des pièces jointes"
fi

# 3. Configuration
cp "$APP_DIR/.env" "$BASE.env"

log "OK : $(du -ch "$BASE".* | tail -1 | cut -f1) -> $BASE.*"

# 4. Rotation : on garde KEEP_DAYS jours, et les sauvegardes d'un 1er du mois
#    pendant KEEP_MONTHLY_DAYS jours.
find "$BACKUP_DIR" -maxdepth 1 -name 'sgplus-*' -mtime +"$KEEP_DAYS" \
  ! -name 'sgplus-??????01-*' -print -delete | sed 's/^/supprimé : /' >> "$LOG"
find "$BACKUP_DIR" -maxdepth 1 -name 'sgplus-??????01-*' -mtime +"$KEEP_MONTHLY_DAYS" \
  -print -delete | sed 's/^/supprimé : /' >> "$LOG"
