@echo off
setlocal
chcp 65001 >nul
title AI Canvas - Local Windows Build
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\build-local-windows.ps1"
set "BUILD_EXIT=%ERRORLEVEL%"
echo.
if "%BUILD_EXIT%"=="2" echo Cleanup incomplete. Check the reported paths above.
if not "%BUILD_EXIT%"=="0" if not "%BUILD_EXIT%"=="2" echo Build failed. Check the console output above.
pause
exit /b %BUILD_EXIT%
