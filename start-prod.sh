#!/usr/bin/env sh
# Prod mode: app + Whisper + Postgres, all in Docker (docker-compose.prod.yml).
set -e
cd "$(dirname "$0")"

[ -f .env ] || { echo "No .env file. Copy .env.example to .env and set POSTGRES_PASSWORD and SESSION_SECRET first."; exit 1; }

docker compose -f docker-compose.prod.yml up -d --build
echo
echo "App:     http://localhost:5000"
echo "Whisper: http://localhost:8000  (model downloads in the background on first start)"
echo "Logs:    docker compose -f docker-compose.prod.yml logs -f"
