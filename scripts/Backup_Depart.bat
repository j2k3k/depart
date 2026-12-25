@echo off
setlocal
cd /d "%~dp0\.."
set "NODE_EXE=%DEPART_NODE%"
if not defined NODE_EXE if exist ".runtime\node\node.exe" set "NODE_EXE=.runtime\node\node.exe"
if not defined NODE_EXE (
    where node >nul 2>nul
    if errorlevel 1 (
        echo Node.js 20+ is required to run Depart backups.
        pause
        exit /b 1
    )
    set "NODE_EXE=node"
)
set "SUBCMD="
set "CMD=%~1"
if /I "%CMD%"=="verify" set "SUBCMD=verify"
if /I "%CMD%"=="--verify" set "SUBCMD=verify"
if /I "%CMD%"=="restore" set "SUBCMD=restore"
if /I "%CMD%"=="--restore" set "SUBCMD=restore"
if /I "%CMD%"=="backup" set "SUBCMD=backup"

if defined SUBCMD (
    shift
    set "ARGS="
    goto :collect
)

"%NODE_EXE%" bin\depart.mjs backup %*
set "EXIT_CODE=%ERRORLEVEL%"
goto :done

:collect
if "%~1"=="" goto :run_sub
set ARGS=%ARGS% %1
shift
goto :collect

:run_sub
"%NODE_EXE%" bin\depart.mjs %SUBCMD%%ARGS%
set "EXIT_CODE=%ERRORLEVEL%"

:done
if not "%EXIT_CODE%"=="0" (
    echo.
    echo Depart backup exited with code %EXIT_CODE%.
)
echo.
pause
exit /b %EXIT_CODE%
