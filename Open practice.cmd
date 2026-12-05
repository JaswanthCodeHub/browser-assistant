@echo off
setlocal
cd /d "%~dp0"
where node.exe >nul 2>nul
if errorlevel 1 (
    echo Node.js is missing. Install Node.js 20 or newer, then open practice again.
    pause
    exit /b 1
)
set "TEMP=%~dp0.cache\practice-temp"
set "TMP=%TEMP%"
set "TMPDIR=%TEMP%"
if not exist "%TEMP%" mkdir "%TEMP%"
if errorlevel 1 (
    echo Could not create the local practice temporary folder: %TEMP%
    pause
    exit /b 1
)
node "%~dp0scripts\open_practice.cjs"
if errorlevel 1 pause
