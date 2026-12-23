#!/bin/sh
set -e
mkdir -p backups
tar czf "backups/credtop-$(date +%F-%H%M).tar.gz" data
ls -t backups | head
