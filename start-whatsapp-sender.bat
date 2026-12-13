@echo off
title A1 City Mart - WhatsApp 1-Click Automation
cd /d "%~dp0"

if not exist "node_modules" (
  echo Installing dependencies for the first time...
  call npm install
)

echo Starting A1 City Mart WhatsApp Automation Server...
start "" cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:3000"
node src/server.js
pause
