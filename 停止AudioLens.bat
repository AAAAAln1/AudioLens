@echo off
chcp 65001 >nul 2>&1
title AudioLens
cd /d "%~dp0"

if not exist "scripts\start-audiolens.ps1" (
  echo.
  echo Missing file: scripts\start-audiolens.ps1
  pause
  exit /b 1
)

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-audiolens.ps1" -Stop
exit /b %errorlevel%
