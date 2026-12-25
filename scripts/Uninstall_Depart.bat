@echo off
setlocal DisableDelayedExpansion
set "SRC_PS="
set "DEPART_DEFAULT_DIR="
if exist "%~dp0scripts\uninstall.ps1" (
    set "SRC_PS=%~dp0scripts\uninstall.ps1"
    for %%I in ("%~dp0.") do set "DEPART_DEFAULT_DIR=%%~fI"
) else if exist "%~dp0uninstall.ps1" (
    if exist "%~dp0..\package.json" if exist "%~dp0..\bin\depart.mjs" (
        set "SRC_PS=%~dp0uninstall.ps1"
        for %%I in ("%~dp0..") do set "DEPART_DEFAULT_DIR=%%~fI"
    )
)
if not defined SRC_PS (
    echo Error: Could not locate scripts\uninstall.ps1 inside a Depart folder.
    echo Run scripts\uninstall.ps1 directly from PowerShell if uninstalling manually.
    pause
    exit /b 1
)
set "TMP_DIR=%TEMP%\depart-uninstall-%RANDOM%-%RANDOM%"
mkdir "%TMP_DIR%" 2>nul
if errorlevel 1 (
    echo Error: Could not create temporary directory in TEMP.
    pause
    exit /b 1
)
set "TMP_PS=%TMP_DIR%\uninstall.ps1"
copy /y "%SRC_PS%" "%TMP_PS%" >nul
if errorlevel 1 (
    echo Error: Could not stage Depart uninstaller in TEMP.
    rmdir /s /q "%TMP_DIR%" >nul 2>nul
    pause
    exit /b 1
)
set "DEPART_DELETE_SELF=1"
set "DEPART_PAUSE_EXIT=1"
cd /d "%TEMP%"
powershell -NoProfile -ExecutionPolicy Bypass -File "%TMP_PS%" %*
