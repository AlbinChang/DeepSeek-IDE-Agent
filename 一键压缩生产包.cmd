@echo off
setlocal EnableExtensions
chcp 65001 >nul
title DeepSeek IDE Agent - 7z package
cd /d "%~dp0"

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\compress-win-unpacked.ps1" %*
set "RC=%ERRORLEVEL%"

echo.
if "%RC%"=="0" (
    echo [OK] Compression completed.
    echo Output: electron\release\7z-package
) else (
    echo [FAILED] Compression failed. Exit code: %RC%
)
echo.
pause
exit /b %RC%
