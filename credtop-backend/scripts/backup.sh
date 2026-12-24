#!/bin/sh
set -e
DATA_DIR="${DATA_DIR:-data}"
mkdir -p backups
OUT="backups/credtop-$(date +%F-%H%M).tar.gz"
tar czf "$OUT" "$DATA_DIR"
chmod 600 "$OUT"
if [ -n "$BACKUP_PASSPHRASE" ]; then
  openssl enc -aes-256-cbc -salt -pbkdf2 -in "$OUT" -out "$OUT.enc" -pass env:BACKUP_PASSPHRASE
  rm "$OUT"
  chmod 600 "$OUT.enc"
  echo "$OUT.enc"
else
  echo "AVISO: backup sem criptografia externa; defina BACKUP_PASSPHRASE e guarde fora do servidor." >&2
  echo "$OUT"
fi
