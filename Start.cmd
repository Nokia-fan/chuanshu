@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
set "CHUANSHU_NODE=node.exe"
if exist "%~dp0runtime\node.exe" (
  set "CHUANSHU_NODE=%~dp0runtime\node.exe"
) else (
  where node.exe >nul 2>nul
  if errorlevel 1 goto neednode
)
"%CHUANSHU_NODE%" -e "const [major,minor]=process.versions.node.split('.').map(Number);process.exit(major===24&&minor>=19?0:1)"
if errorlevel 1 goto neednode
echo Starting Chuanshu. Keep this window open while reading.
echo Press Ctrl+C here to stop the server.
"%CHUANSHU_NODE%" server.mjs --open
if errorlevel 1 (
  pause
  exit /b 1
)
exit /b 0
:neednode
echo Use the Windows x64 ZIP or install Node.js 24.19.0 or a newer 24.x version from https://nodejs.org/en/download
pause
exit /b 1
