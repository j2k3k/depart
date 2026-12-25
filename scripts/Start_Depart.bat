@echo off
setlocal
cd /d "%~dp0\.."
set "NODE_EXE=%DEPART_NODE%"
if not defined NODE_EXE if exist ".runtime\node\node.exe" set "NODE_EXE=.runtime\node\node.exe"
if not defined NODE_EXE (
    where node >nul 2>nul
    if errorlevel 1 (
        echo Node.js 20+ is required to run Depart. Run scripts\Install_Depart.bat or install from https://nodejs.org
        pause
        exit /b 1
    )
    set "NODE_EXE=node"
)
if not defined DEPART_CONFIG (
    if not exist "config.local.json" (
        if not exist "config.json" (
            "%NODE_EXE%" bin\depart.mjs init
        )
    )
)
if "%~1"=="" (
    "%NODE_EXE%" bin\depart.mjs start --restart --open
) else (
    "%NODE_EXE%" bin\depart.mjs start --restart %*
)
if errorlevel 1 pause
