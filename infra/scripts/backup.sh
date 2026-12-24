#!/bin/bash
# infra/scripts/backup.sh
# Sauvegarde COMPLÈTE : PostgreSQL (schéma+données) ET MinIO (photos, signatures,
# PDF, bons de livraison) — les deux sont indispensables pour reconstruire.
# Copie hors-site optionnelle si BACKUP_REMOTE est défini. Rétention 30 jours.
# Chaque réussite est horodatée dans METRICS_DIR : Prometheus alerte quand une
# sauvegarde manque (infra/prometheus/alerts.yml, groupe « sauvegardes »).
# Usage : bash infra/scripts/backup.sh   (depuis la racine du projet)

set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-/opt/telecom/backups}"
METRICS_DIR="${METRICS_DIR:-/opt/telecom/metrics}"
COMPOSE="${COMPOSE:-docker compose}"
# Destination hors-site (rsync ou rclone). Ex : BACKUP_REMOTE="user@sauvegarde:/backups/telecom"
# ou un remote rclone "gdrive:telecom". Laisser vide pour désactiver.
BACKUP_REMOTE="${BACKUP_REMOTE:-}"

# Charger les variables (.env) si présentes
if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

mkdir -p "$BACKUP_DIR"
DATE=$(date +%Y%m%d_%H%M%S)
DB_OUT="$BACKUP_DIR/db_${DATE}.sql.gz"
MINIO_OUT="$BACKUP_DIR/minio_${DATE}.tar.gz"
ECHEC=0

# Dépose une mesure pour node-exporter. Écriture puis renommage : il ne lit
# jamais un fichier à moitié écrit. Un échec ici n'annule pas la sauvegarde.
mesure() { # nom valeur
  local f="$METRICS_DIR/$1.prom"
  if mkdir -p "$METRICS_DIR" 2>/dev/null && printf '%s %s\n' "$1" "$2" 2>/dev/null > "$f.tmp"; then
    chmod 644 "$f.tmp" && mv -f "$f.tmp" "$f"
  else
    echo "⚠️  $METRICS_DIR non accessible en écriture : la surveillance ne verra pas cette sauvegarde."
  fi
}

# ── 1. PostgreSQL ────────────────────────────────────────────────────────
# --clean --if-exists : le dump se restaure sur une base NON vide sans cascade
# d'erreurs « already exists » (restauration fiable, cf. restore.sh).
# Écrit sous un nom provisoire : un dump interrompu ne se fait pas passer pour
# une sauvegarde.
echo "--- Backup PostgreSQL → $DB_OUT ---"
$COMPOSE exec -T postgres pg_dump -U "${POSTGRES_USER}" "${POSTGRES_DB}" \
  --no-owner --no-privileges --clean --if-exists \
  | gzip > "$DB_OUT.partiel"
# pg_dump signe la fin d'un dump complet : sans cette ligne, il est tronqué.
if ! gunzip -c "$DB_OUT.partiel" | tail -n 20 | grep -q "PostgreSQL database dump complete"; then
  echo "❌ Dump incomplet : $DB_OUT.partiel"
  exit 1
fi
mv "$DB_OUT.partiel" "$DB_OUT"
mesure telecom_sauvegarde_base_timestamp_seconds "$(date +%s)"
echo "✅ Base : $DB_OUT ($(du -h "$DB_OUT" | cut -f1))"

# ── 2. MinIO (fichiers) ──────────────────────────────────────────────────
# Archive le volume de données MinIO via un conteneur jetable monté dessus.
echo "--- Backup MinIO (fichiers) → $MINIO_OUT ---"
MINIO_VOLUME="${MINIO_VOLUME:-$(basename "$PWD")_minio_data}"
if ! docker volume inspect "$MINIO_VOLUME" >/dev/null 2>&1; then
  echo "⚠️  Volume MinIO '$MINIO_VOLUME' introuvable — définissez MINIO_VOLUME. Fichiers NON sauvegardés."
elif docker run --rm -v "${MINIO_VOLUME}:/data:ro" -v "${BACKUP_DIR}:/backup" alpine \
    sh -c "tar czf /backup/minio_${DATE}.tar.gz.partiel -C /data . && mv /backup/minio_${DATE}.tar.gz.partiel /backup/minio_${DATE}.tar.gz"; then
  mesure telecom_sauvegarde_fichiers_timestamp_seconds "$(date +%s)"
  echo "✅ Fichiers : $MINIO_OUT ($(du -h "$MINIO_OUT" | cut -f1))"
else
  # La base est sauvée : on continue jusqu'à la copie hors-site avant d'échouer.
  echo "❌ Archive des fichiers échouée."
  ECHEC=1
fi

# ── 3. Copie hors-site ───────────────────────────────────────────────────
# CRITIQUE : sans copie distante, un incident matériel emporte la base ET ses
# sauvegardes en même temps.
copier() { # fichier
  if command -v rclone >/dev/null 2>&1 && [[ "$BACKUP_REMOTE" == *:* && "$BACKUP_REMOTE" != *@* ]]; then
    rclone copy "$1" "$BACKUP_REMOTE"
  else
    rsync -az "$1" "$BACKUP_REMOTE"/
  fi
}
if [ -n "$BACKUP_REMOTE" ]; then
  mesure telecom_sauvegarde_externe_configuree 1
  echo "--- Copie hors-site → $BACKUP_REMOTE ---"
  if copier "$DB_OUT" && { [ ! -f "$MINIO_OUT" ] || copier "$MINIO_OUT"; }; then
    mesure telecom_sauvegarde_externe_timestamp_seconds "$(date +%s)"
    echo "✅ Copie hors-site effectuée."
  else
    # Ne bloque pas la purge ci-dessous : un site distant injoignable finirait
    # sinon par remplir le disque de la production.
    echo "❌ Copie hors-site échouée."
    ECHEC=1
  fi
else
  mesure telecom_sauvegarde_externe_configuree 0
  echo "⚠️  BACKUP_REMOTE non défini — sauvegardes uniquement locales (risque : panne disque = tout perdu)."
fi

# ── 4. Rétention locale (30 jours) ───────────────────────────────────────
echo "--- Nettoyage local (> 30 jours) ---"
find "$BACKUP_DIR" -name "db_*.sql.gz" -mtime +30 -delete -print
find "$BACKUP_DIR" -name "minio_*.tar.gz" -mtime +30 -delete -print
# Restes d'une sauvegarde interrompue.
find "$BACKUP_DIR" \( -name "db_*.partiel" -o -name "minio_*.partiel" \) -mtime +1 -delete -print

if [ "$ECHEC" -ne 0 ]; then
  echo "❌ Sauvegarde INCOMPLÈTE : voir les erreurs ci-dessus."
  exit 1
fi
echo "✅ Sauvegarde terminée."
