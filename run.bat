@echo off
setlocal EnableExtensions
cd /d "%~dp0"

where pwsh >nul 2>nul
if %ERRORLEVEL%==0 (
    pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0run.ps1" %*
) else (
    where powershell >nul 2>nul
    if errorlevel 1 (
        echo [RoadPulse] ERROR: Windows PowerShell is required but was not found.
        exit /b 1
    )
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0run.ps1" %*
)

exit /b %ERRORLEVEL%
