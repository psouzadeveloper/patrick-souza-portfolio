#!/bin/sh
set -e
# Ubuntu Oracle: instala Docker, sobe compose. Rode na VM.
sudo apt-get update && sudo apt-get install -y docker.io docker-compose-v2 curl
sudo usermod -aG docker "$USER" || true
cp -n .env.example .env || true
echo "Edite .env (ADMIN_PASSWORD, DOMAIN no compose) e rode: docker compose up -d --build"
