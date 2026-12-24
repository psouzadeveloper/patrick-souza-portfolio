#!/bin/sh
set -e
DATA_DIR="${DATA_DIR:-data}"
mkdir -p backups
tar czf "backups/credtop-$(date +%F-%H%M).tar.gz" "$DATA_DIR"
ls -t backups | head
