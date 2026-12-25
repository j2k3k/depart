@echo off
setlocal DisableDelayedExpansion
if exist "%~dp0install.ps1" goto :run_local
echo Downloading Depart Windows installer...
set "TMP_DIR=%TEMP%\depart-install-%RANDOM%-%RANDOM%"
mkdir "%TMP_DIR%" 2>nul
if errorlevel 1 (
    echo Failed to create temporary directory in TEMP.
    pause
    exit /b 1
)
set "DEPART_TMP_PS1=%TMP_DIR%\install.ps1"
powershell -NoProfile -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -UseBasicParsing -Uri 'https://raw.githubusercontent.com/j2k3k/depart/main/scripts/install.ps1' -OutFile $env:DEPART_TMP_PS1"
if errorlevel 1 (
    echo Failed to download Depart installer.
    rmdir /s /q "%TMP_DIR%" >nul 2>nul
    pause
    exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%DEPART_TMP_PS1%" %*
set "EXIT_CODE=%ERRORLEVEL%"
rmdir /s /q "%TMP_DIR%" >nul 2>nul
goto :done

:run_local
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"

:done
if not "%EXIT_CODE%"=="0" (
    echo.
    echo Depart setup exited with code %EXIT_CODE%.
)
echo.
pause
exit /b %EXIT_CODE%
