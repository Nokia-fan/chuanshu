@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 goto neednode
node -e "const [major,minor]=process.versions.node.split('.').map(Number);process.exit(major===24&&minor>=19?0:1)"
if errorlevel 1 goto neednode
if not defined CHUANSHU_WEB_PORT set "CHUANSHU_WEB_PORT=4177"
echo Open http://127.0.0.1:%CHUANSHU_WEB_PORT% in your browser after startup.
echo Press Ctrl+C here to stop Chuanshu.
node server.mjs
if errorlevel 1 pause
exit /b
:neednode
echo Install Node.js 24.19.0 or a newer 24.x version from https://nodejs.org/en/download
pause
exit /b 1
