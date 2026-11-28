#!/usr/bin/env sh
# Dev mode: the app natively with hot reload. Speech-to-text comes from PRM-Compute.
# Postgres is whatever DATABASE_URL in .env points at.
set -e
cd "$(dirname "$0")"

[ -f .env ] || { echo "No .env file. Copy .env.example to .env and set DATABASE_URL first."; exit 1; }

echo "Starting app (dev)..."
npm run dev
