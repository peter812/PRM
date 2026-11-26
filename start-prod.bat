@echo off
REM Prod mode: app + Whisper + Postgres, all in Docker (docker-compose.prod.yml).
cd /d "%~dp0"

if not exist .env (
  echo No .env file. Copy .env.example to .env and set POSTGRES_PASSWORD and SESSION_SECRET first.
  exit /b 1
)

docker compose -f docker-compose.prod.yml up -d --build
if errorlevel 1 exit /b 1
echo.
echo App:     http://localhost:5000
echo Whisper: http://localhost:8000  (model downloads in the background on first start)
echo Logs:    docker compose -f docker-compose.prod.yml logs -f
