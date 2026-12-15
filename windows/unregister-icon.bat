@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall-film-icon.ps1"
if errorlevel 1 (
  echo.
  echo [ERROR] Failed to unregister .film icon.
) else (
  echo.
  echo [OK] .film icon unregistration finished.
)
pause
