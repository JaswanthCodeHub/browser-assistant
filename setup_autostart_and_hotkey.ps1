# Setup Windows Auto-Start (24/7) and Global Keyboard Shortcut
$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$vbsPath = Join-Path $scriptDir "silent_start.vbs"
$iconPath = Join-Path $scriptDir "extension\popup.html" # or default wscript

if (-not (Test-Path $vbsPath)) {
    Write-Error "silent_start.vbs not found in $scriptDir"
    exit 1
}

$WshShell = New-Object -ComObject WScript.Shell

# 1. Add to Windows Startup Folder (Runs 24/7 on boot)
$startupFolder = [System.Environment]::GetFolderPath('Startup')
$startupShortcutPath = Join-Path $startupFolder "Browser Assistant AutoStart.lnk"
$startupShortcut = $WshShell.CreateShortcut($startupShortcutPath)
$startupShortcut.TargetPath = "wscript.exe"
$startupShortcut.Arguments = "`"$vbsPath`""
$startupShortcut.WorkingDirectory = $scriptDir
$startupShortcut.Description = "Starts Browser Assistant in the background 24/7"
$startupShortcut.Save()
Write-Host "[+] Auto-Start Shortcut added to Startup folder: $startupShortcutPath" -ForegroundColor Green

# 2. Add to Start Menu / Desktop with Global Hotkey (Ctrl+Alt+B)
$programsFolder = [System.Environment]::GetFolderPath('Programs')
$hotkeyShortcutPath = Join-Path $programsFolder "Browser Assistant Hotkey.lnk"
$hotkeyShortcut = $WshShell.CreateShortcut($hotkeyShortcutPath)
$hotkeyShortcut.TargetPath = "wscript.exe"
$hotkeyShortcut.Arguments = "`"$vbsPath`""
$hotkeyShortcut.WorkingDirectory = $scriptDir
$hotkeyShortcut.Hotkey = "Ctrl+Alt+B"
$hotkeyShortcut.Description = "Press Ctrl+Alt+B anywhere in Windows to start Browser Assistant silently"
$hotkeyShortcut.Save()
Write-Host "[+] Global Hotkey Shortcut added to Programs: $hotkeyShortcutPath" -ForegroundColor Green
Write-Host "[+] Hotkey registered: Ctrl + Alt + B" -ForegroundColor Cyan

# Also place on Desktop for easy access
$desktopFolder = [System.Environment]::GetFolderPath('Desktop')
$desktopShortcutPath = Join-Path $desktopFolder "Start Browser Assistant (Silent).lnk"
$desktopShortcut = $WshShell.CreateShortcut($desktopShortcutPath)
$desktopShortcut.TargetPath = "wscript.exe"
$desktopShortcut.Arguments = "`"$vbsPath`""
$desktopShortcut.WorkingDirectory = $scriptDir
$desktopShortcut.Hotkey = "Ctrl+Alt+B"
$desktopShortcut.Description = "Start Browser Assistant Server silently (Hotkey: Ctrl+Alt+B)"
$desktopShortcut.Save()
Write-Host "[+] Desktop Shortcut created: $desktopShortcutPath" -ForegroundColor Green

Write-Host "`nSetup Complete! You have two ways to never worry about the server:" -ForegroundColor Yellow
Write-Host "1. It will now automatically launch 24/7 silently on Windows boot."
Write-Host "2. You can press Ctrl + Alt + B at any time to start it instantly."
