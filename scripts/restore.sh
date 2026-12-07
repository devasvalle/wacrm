#!/usr/bin/env bash
# ============================================================
# Restore do wacrm (passo 7) — o par de scripts/backup.sh.
#
# O que restaura, a partir de uma pasta de backup
# ($BACKUP_DIR/wacrm-AAAAMMDD-HHMMSS):
#   1. O banco MySQL (mysql.sql) — sobrescreve as tabelas do dump.
#      Tabelas que existiam no banco mas não no dump NÃO são
#      apagadas; para um restore "do zero", recrie o banco vazio
#      antes (ver abaixo).
#   2. A pasta de uploads (uploads.tar.gz) — a pasta atual é
#      movida para uploads.bak-AAAAMMDD-HHMMSS antes de extrair,
#      então dá para voltar atrás se algo der errado.
#
# Antes de restaurar, o script verifica o sha256 dos artefatos
# contra o manifest.json e pede confirmação (a não ser com --yes).
#
# Uso:
#   bash scripts/restore.sh <pasta-do-backup> [--dry-run] [--yes]
#
# Restore do zero (banco vazio, ex.: servidor novo):
#   mysql -u root -p -e "DROP DATABASE IF EXISTS wacrm; CREATE DATABASE wacrm CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
#   bash scripts/restore.sh backups/wacrm-20261207-030000 --yes
#   # depois reinicie o app: docker compose restart app
#
# Reinicie o app depois do restore — o realtime em memória e os
# caches não sabem que os dados mudaram por baixo deles.
# ============================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

BACKUP_PATH="${1:-}"
DRY_RUN=false
YES=false
for arg in "${@:2}"; do
  case "$arg" in
    --dry-run) DRY_RUN=true ;;
    --yes) YES=true ;;
    *) echo "argumento desconhecido: $arg" >&2; exit 1 ;;
  esac
done

if [[ -z "$BACKUP_PATH" || ! -d "$BACKUP_PATH" ]]; then
  echo "Uso: bash scripts/restore.sh <pasta-do-backup> [--dry-run] [--yes]" >&2
  echo "Ex.: bash scripts/restore.sh backups/wacrm-20261207-030000" >&2
  exit 1
fi
BACKUP_PATH="$(cd "$BACKUP_PATH" && pwd)"
SQL_FILE="$BACKUP_PATH/mysql.sql"
UPLOADS_TAR="$BACKUP_PATH/uploads.tar.gz"
MANIFEST="$BACKUP_PATH/manifest.json"

[[ -f "$SQL_FILE" ]] || { echo "falta $SQL_FILE" >&2; exit 1; }

# --- Carrega as variáveis do .env.local ---
for env_file in "$PROJECT_DIR/.env.local" "$PROJECT_DIR/.env"; do
  if [[ -f "$env_file" ]]; then
    set -a
    # shellcheck disable=SC1090
    source "$env_file"
    set +a
  fi
done

MYSQL_HOST="${MYSQL_HOST:-127.0.0.1}"
MYSQL_PORT="${MYSQL_PORT:-3306}"
MYSQL_USER="${MYSQL_USER:-wacrm}"
MYSQL_DATABASE="${MYSQL_DATABASE:-wacrm}"
if [[ -n "${DATABASE_URL:-}" ]]; then
  MYSQL_USER="$(echo "$DATABASE_URL" | sed -E 's#^mysql://([^:]+):.*$#\1#')"
  MYSQL_PASSWORD="$(echo "$DATABASE_URL" | sed -E 's#^mysql://[^:]+:([^@]+)@.*$#\1#')"
  MYSQL_HOST="$(echo "$DATABASE_URL" | sed -E 's#^mysql://[^@]+@([^:/]+).*#\1#')"
  MYSQL_PORT="$(echo "$DATABASE_URL" | sed -E 's#^mysql://[^@]+@[^:/]+:?([0-9]*)/.*#\1#')"
  MYSQL_PORT="${MYSQL_PORT:-3306}"
  MYSQL_DATABASE="$(echo "$DATABASE_URL" | sed -E 's#^mysql://[^@]+@[^/]+/([^?]+).*#\1#')"
fi
: "${MYSQL_PASSWORD:?MYSQL_PASSWORD (ou DATABASE_URL) não definido no .env.local}"

UPLOADS_DIR="${WACRM_UPLOADS_DIR:-$PROJECT_DIR/uploads}"
if [[ "$UPLOADS_DIR" != /* ]]; then
  UPLOADS_DIR="$PROJECT_DIR/$UPLOADS_DIR"
fi

echo "[restore] backup: $BACKUP_PATH"
echo "[restore] banco: $MYSQL_USER@$MYSQL_HOST:$MYSQL_PORT/$MYSQL_DATABASE"
echo "[restore] uploads: $UPLOADS_DIR"

# 1) Verifica os hashes do manifesto.
if [[ -f "$MANIFEST" ]]; then
  echo "[restore] verificando sha256 dos artefatos..."
  for f in "$SQL_FILE" "$UPLOADS_TAR"; do
    [[ -f "$f" ]] || continue
    name="$(basename "$f")"
    expected="$(grep -o "\"$name\": {\"size\": [0-9]*, \"sha256\": \"[a-f0-9]*\"}" "$MANIFEST" | grep -oE '[a-f0-9]{64}' || true)"
    actual="$(sha256sum "$f" | awk '{print $1}')"
    if [[ -z "$expected" ]]; then
      echo "[restore] aviso: $name não está no manifesto — pulando."
    elif [[ "$expected" != "$actual" ]]; then
      echo "[restore] ERRO: hash de $name divergente — restore cancelado." >&2
      exit 1
    fi
  done
  echo "[restore] hashes conferem."
else
  echo "[restore] aviso: sem manifest.json — pulando a verificação de hash."
fi

if $DRY_RUN; then
  echo "[restore] --dry-run: nada será alterado."
  echo "[restore] faria: mysql $MYSQL_DATABASE < $SQL_FILE"
  if [[ -f "$UPLOADS_TAR" ]]; then
    echo "[restore] faria: mover $UPLOADS_DIR para ${UPLOADS_DIR}.bak-<data> e extrair $UPLOADS_TAR"
  else
    echo "[restore] sem uploads.tar.gz — pularia os uploads."
  fi
  exit 0
fi

# 2) Confirmação — restore sobrescreve dados.
if ! $YES; then
  echo
  echo "ATENÇÃO: isto SOBRESCREVE o banco $MYSQL_DATABASE e a pasta $UPLOADS_DIR."
  read -r -p "Continuar? [s/N] " answer
  case "$answer" in
    s|S|sim|SIM) ;;
    *) echo "[restore] cancelado."; exit 0 ;;
  esac
fi

# 3) Banco.
MYSQL_PWD="$MYSQL_PASSWORD" mysql \
  -h "$MYSQL_HOST" -P "$MYSQL_PORT" -u "$MYSQL_USER" \
  "$MYSQL_DATABASE" < "$SQL_FILE"
echo "[restore] banco restaurado."

# 4) Uploads (com a pasta atual guardada como .bak).
if [[ -f "$UPLOADS_TAR" ]]; then
  STAMP="$(date +%Y%m%d-%H%M%S)"
  if [[ -d "$UPLOADS_DIR" ]]; then
    mv "$UPLOADS_DIR" "${UPLOADS_DIR}.bak-$STAMP"
    echo "[restore] pasta atual guardada em ${UPLOADS_DIR}.bak-$STAMP"
  fi
  mkdir -p "$(dirname "$UPLOADS_DIR")"
  tar -xzf "$UPLOADS_TAR" -C "$(dirname "$UPLOADS_DIR")"
  echo "[restore] uploads restaurados."
else
  echo "[restore] aviso: sem uploads.tar.gz — uploads não restaurados."
fi

echo "[restore] pronto. Reinicie o app: docker compose restart app"
