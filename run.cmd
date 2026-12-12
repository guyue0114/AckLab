@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js 22 or newer is required. You can open docs\index.html to view the saved run.
  pause
  exit /b 1
)
node lab.mjs
if errorlevel 1 (
  echo Run failed. Check the messages above.
  pause
  exit /b 1
)
start "" "results\AckLab.html"
