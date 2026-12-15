@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-film-icon.ps1"
if errorlevel 1 (
  echo.
  echo [ERROR] Failed to register .film icon.
) else (
  echo.
  echo [OK] .film icon registration finished.
)
pause
