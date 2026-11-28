@echo off
REM Dev mode: the app natively with hot reload. Speech-to-text comes from PRM-Compute.
REM Postgres is whatever DATABASE_URL in .env points at.
cd /d "%~dp0"

if not exist .env (
  echo No .env file. Copy .env.example to .env and set DATABASE_URL first.
  exit /b 1
)

echo Starting app (dev)...
npm run dev
