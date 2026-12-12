@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 24.22 or later is required.
  pause
  exit /b 1
)
if not defined NERAL_PUBLIC_URL (
  echo 请先设置 NERAL_PUBLIC_URL 为团队 HTTPS 地址，并配置证书或同机反向代理。
  echo 配置说明见 selfhosted\README.md
  pause
  exit /b 1
)
if not defined NERAL_HOST if defined NERAL_TLS_CERT set "NERAL_HOST=0.0.0.0"
node start.mjs
if errorlevel 1 pause
