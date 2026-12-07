#!/usr/bin/env bash
# ============================================================
# Backup do wacrm (passo 7).
#
# O que copia:
#   1. O banco MySQL inteiro (mysqldump --single-transaction,
#      com routines e triggers) → mysql.sql
#   2. A pasta de uploads (mídias de chat, flows e avatares —
#      WACRM_UPLOADS_DIR, padrão <projeto>/uploads) → uploads.tar.gz
#   3. Um manifesto (manifest.json) com data, arquivos, tamanhos
#      e sha256 de cada artefato — o restore verifica esses hashes.
#
# Onde guarda: $BACKUP_DIR/wacrm-AAAAMMDD-HHMMSS (padrão
# <projeto>/backups). Retenção: apaga backups com mais de
# $BACKUP_RETENTION_DAYS dias (padrão 30).
#
# Quando rodar: agende no cron do servidor (ex.: todo dia às 03h):
#   0 3 * * * cd /caminho/do/wacrm && bash scripts/backup.sh >> /var/log/wacrm-backup.log 2>&1
#   (o backup é online — o mysqldump usa --single-transaction, então
#   não precisa parar o app nem o banco.)
#
# Uso: bash scripts/backup.sh [--dry-run]
#   --dry-run  só mostra o que faria, sem escrever nada.
#
# A senha do MySQL nunca aparece nos logs nem na linha de comando
# (vai por MYSQL_PWD, variável de ambiente do mysqldump).
# ============================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
DRY_RUN=false
if [[ "${1:-}" == "--dry-run" ]]; then
  DRY_RUN=true
fi

# --- Carrega as variáveis do .env.local (sem vazar segredos) ---
for env_file in "$PROJECT_DIR/.env.local" "$PROJECT_DIR/.env"; do
  if [[ -f "$env_file" ]]; then
    set -a
    # shellcheck disable=SC1090
    source "$env_file"
    set +a
  fi
done

# --- Resolve a conexão MySQL (DATABASE_URL ou variáveis) ---
MYSQL_HOST="${MYSQL_HOST:-127.0.0.1}"
MYSQL_PORT="${MYSQL_PORT:-3306}"
MYSQL_USER="${MYSQL_USER:-wacrm}"
MYSQL_DATABASE="${MYSQL_DATABASE:-wacrm}"
if [[ -n "${DATABASE_URL:-}" ]]; then
  # mysql://usuario:senha@host:porta/banco
  MYSQL_USER="$(echo "$DATABASE_URL" | sed -E 's#^mysql://([^:]+):.*$#\1#')"
  MYSQL_PASSWORD="$(echo "$DATABASE_URL" | sed -E 's#^mysql://[^:]+:([^@]+)@.*$#\1#')"
  MYSQL_HOST="$(echo "$DATABASE_URL" | sed -E 's#^mysql://[^@]+@([^:/]+).*#\1#')"
  MYSQL_PORT="$(echo "$DATABASE_URL" | sed -E 's#^mysql://[^@]+@[^:/]+:?([0-9]*)/.*#\1#')"
  MYSQL_PORT="${MYSQL_PORT:-3306}"
  MYSQL_DATABASE="$(echo "$DATABASE_URL" | sed -E 's#^mysql://[^@]+@[^/]+/([^?]+).*#\1#')"
fi
: "${MYSQL_PASSWORD:?MYSQL_PASSWORD (ou DATABASE_URL) não definido no .env.local}"

# --- Pastas ---
UPLOADS_DIR="${WACRM_UPLOADS_DIR:-$PROJECT_DIR/uploads}"
if [[ "$UPLOADS_DIR" != /* ]]; then
  UPLOADS_DIR="$PROJECT_DIR/$UPLOADS_DIR"
fi
BACKUP_DIR="${BACKUP_DIR:-$PROJECT_DIR/backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-30}"
STAMP="$(date +%Y%m%d-%H%M%S)"
DEST="$BACKUP_DIR/wacrm-$STAMP"

echo "[backup] banco: $MYSQL_USER@$MYSQL_HOST:$MYSQL_PORT/$MYSQL_DATABASE"
echo "[backup] uploads: $UPLOADS_DIR"
echo "[backup] destino: $DEST (retenção: $RETENTION_DAYS dias)"

if $DRY_RUN; then
  echo "[backup] --dry-run: nada será escrito."
  echo "[backup] faria: mysqldump --single-transaction --routines --triggers $MYSQL_DATABASE > $DEST/mysql.sql"
  if [[ -d "$UPLOADS_DIR" ]]; then
    echo "[backup] faria: tar -czf $DEST/uploads.tar.gz -C $(dirname "$UPLOADS_DIR") $(basename "$UPLOADS_DIR")"
  else
    echo "[backup] uploads não existe — pularia o tar."
  fi
  echo "[backup] faria: manifest.json com sha256 + limpeza de backups com mais de $RETENTION_DAYS dias."
  exit 0
fi

mkdir -p "$DEST"

# 1) Dump do banco.
MYSQL_PWD="$MYSQL_PASSWORD" mysqldump \
  --single-transaction --routines --triggers \
  -h "$MYSQL_HOST" -P "$MYSQL_PORT" -u "$MYSQL_USER" \
  "$MYSQL_DATABASE" > "$DEST/mysql.sql"

# 2) Tar dos uploads (se a pasta existir).
if [[ -d "$UPLOADS_DIR" ]]; then
  tar -czf "$DEST/uploads.tar.gz" \
    -C "$(dirname "$UPLOADS_DIR")" "$(basename "$UPLOADS_DIR")"
else
  echo "[backup] aviso: pasta de uploads não existe ($UPLOADS_DIR) — nada para copiar."
fi

# 3) Manifesto com sha256 (o restore verifica antes de restaurar).
# Monta as entradas ANTES de criar o manifest.json, senão o
# próprio manifesto entraria na lista com tamanho/hash errados.
entries=""
first=true
for f in "$DEST"/*; do
  name="$(basename "$f")"
  size="$(stat -c%s "$f")"
  sha="$(sha256sum "$f" | awk '{print $1}')"
  $first || entries+=","
  entries+=$'\n    "'"$name"'": {"size": '"$size"', "sha256": "'"$sha"'"}'
  first=false
done
cat > "$DEST/manifest.json" <<EOF
{
  "created_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "database": "$MYSQL_DATABASE",
  "files": {$entries
  }
}
EOF

# 4) Retenção: apaga backups mais antigos que N dias.
find "$BACKUP_DIR" -maxdepth 1 -type d -name 'wacrm-*' \
  -mtime "+$RETENTION_DAYS" -print -exec rm -rf {} + 2>/dev/null || true

echo "[backup] pronto: $DEST"
ls -lh "$DEST"
