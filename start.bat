@echo off
rem Orchestra Agent launcher. Double-click: starts the local server in the background and opens the app window.
rem This console closes by itself when startup succeeds. The server stops after the app window is closed.
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [Orchestra Agent] Node.js 22+ is required. Install it from https://nodejs.org and run this file again.
  pause
  exit /b 1
)
node server.mjs --background %*
if errorlevel 1 pause
endlocal
