@echo off
setlocal
chcp 65001 >nul
"%~dp0app\runtime\node.exe" "%~dp0app\backend\scripts\check-network.mjs"
set "result=%errorlevel%"
pause
exit /b %result%
