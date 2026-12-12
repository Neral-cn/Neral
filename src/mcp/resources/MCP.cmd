@echo off
setlocal
"%~dp0app\runtime\node.exe" "%~dp0app\backend\src\mcp\profile.mjs" %*
exit /b %errorlevel%
