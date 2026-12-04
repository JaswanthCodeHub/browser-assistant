<#
.SYNOPSIS
    Unified Server & Autostart Manager for Browser Assistant (Windows 11)
.DESCRIPTION
    Provides idempotent start, stop, restart, status, Task Scheduler autostart,
    and keyboard shortcut configuration.
.PARAMETER Action
    start, stop, restart, status, install-autostart, uninstall-autostart, setup-shortcuts
#>

[CmdletBinding()]
param (
    [Parameter(Mandatory = $false, Position = 0)]
    [ValidateSet("start", "stop", "restart", "status", "install-autostart", "uninstall-autostart", "setup-shortcuts")]
    [string]$Action = "status",

    [Parameter(Mandatory = $false)]
    [switch]$Silent = $false
)

$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $scriptDir

$python = Join-Path $scriptDir ".venv\Scripts\python.exe"
$pythonw = Join-Path $scriptDir ".venv\Scripts\pythonw.exe"
$serverDir = Join-Path $scriptDir "server"
$envFile = Join-Path $scriptDir ".env"
$healthUrl = "http://127.0.0.1:8000/health"
$taskName = "BrowserAssistant_Server"

function Show-Notification {
    param([string]$Title, [string]$Message, [int]$IconType = 64) # 64 = Info, 48 = Warning
    if (-not $Silent) {
        Write-Host "[$Title] $Message"
    }
}

function Test-ServerHealth {
    try {
        $response = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 2 -ErrorAction Stop
        return $response
    } catch {
        return $null
    }
}

function Get-ServerPids {
    $pids = @()
    try {
        $conns = Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue
        if ($conns) {
            $pids = $conns.OwningProcess | Select-Object -Unique
        }
    } catch {
        $netstat = netstat -ano | Select-String ":8000\s+.*LISTENING"
        foreach ($line in $netstat) {
            $parts = ($line -split '\s+') | Where-Object { $_ -ne "" }
            if ($parts.Count -ge 5) {
                $pidVal = [int]$parts[-1]
                if ($pidVal -gt 0 -and $pids -notcontains $pidVal) {
                    $pids += $pidVal
                }
            }
        }
    }
    return $pids
}

function Get-WatchdogPids {
    $pids = @()
    try {
        $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
            $_.CommandLine -match 'watchdog_server\.py'
        }
        foreach ($proc in $procs) {
            if ($proc.ProcessId -gt 0) {
                $pids += [int]$proc.ProcessId
            }
        }
    } catch {}
    return $pids
}

function Start-DetachedProcess {
    param([string]$FilePath, [string]$Arguments, [string]$WorkingDir)
    $cmdLine = "`"$FilePath`" $Arguments"
    try {
        $result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
            CommandLine = $cmdLine
            CurrentDirectory = $WorkingDir
        } -ErrorAction Stop
        if ($result.ReturnValue -eq 0 -and $result.ProcessId -gt 0) {
            return [int]$result.ProcessId
        }
    } catch {}
    $proc = Start-Process -FilePath $FilePath -ArgumentList $Arguments -WorkingDirectory $WorkingDir -WindowStyle Hidden -PassThru
    return [int]$proc.Id
}

function Start-ServerInstance {
    $watchdogPids = Get-WatchdogPids
    $existing = Test-ServerHealth
    if ($existing -and $existing.status -eq "ok" -and $watchdogPids.Count -gt 0) {
        Show-Notification "Browser Assistant" "Server & watchdog are ALREADY RUNNING on http://127.0.0.1:8000"
        return $true
    }

    # Prefer starting via Windows Scheduled Task so the watchdog runs in an independent OS session
    $taskStarted = $false
    try {
        $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        if ($task) {
            if ($existing -and $watchdogPids.Count -eq 0) {
                Stop-ServerInstance | Out-Null
            }
            Start-ScheduledTask -TaskName $taskName -ErrorAction Stop
            $taskStarted = $true
        }
    } catch {}

    if (-not $taskStarted) {
        if ($existing -and $watchdogPids.Count -eq 0) {
            Stop-ServerInstance | Out-Null
        }
        $watchdogScript = Join-Path $serverDir "watchdog_server.py"
        if (Test-Path $watchdogScript) {
            $null = Start-DetachedProcess -FilePath $pythonw -Arguments "`"$watchdogScript`"" -WorkingDir $scriptDir
        } else {
            $null = Start-DetachedProcess -FilePath $pythonw -Arguments "-m uvicorn --app-dir `"$serverDir`" --env-file `"$envFile`" --host 127.0.0.1 --port 8000 --no-use-colors main:app" -WorkingDir $scriptDir
        }
    }

    # Wait and verify up to 12 seconds
    $started = $false
    for ($i = 0; $i -lt 24; $i++) {
        Start-Sleep -Milliseconds 500
        $health = Test-ServerHealth
        if ($health -and $health.status -eq "ok") {
            $started = $true
            break
        }
    }

    if ($started) {
        $pids = Get-ServerPids
        Show-Notification "Browser Assistant" "Server started persistently on port 8000 (PID: $($pids -join ', '))"
        return $true
    } else {
        Show-Notification "Browser Assistant" "Failed to verify server startup after 12s." 48
        return $false
    }
}

function Stop-ServerInstance {
    # Stop watchdog supervisor first so it does not immediately respawn uvicorn
    try {
        $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        if ($task -and $task.State -eq 'Running') {
            Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue | Out-Null
        }
    } catch {}
    foreach ($wp in (Get-WatchdogPids)) {
        try { taskkill /F /T /PID $wp 2>$null | Out-Null } catch {}
    }

    $pids = Get-ServerPids
    if ($pids.Count -eq 0) {
        Show-Notification "Browser Assistant" "No active server process found on port 8000."
        return $true
    }

    foreach ($p in $pids) {
        try {
            $proc = Get-Process -Id $p -ErrorAction SilentlyContinue
            if ($proc) {
                Stop-Process -Id $p -Force -ErrorAction SilentlyContinue
            }
        } catch {}
    }

    Start-Sleep -Milliseconds 800
    $remaining = Get-ServerPids
    if ($remaining.Count -eq 0) {
        Show-Notification "Browser Assistant" "Server stopped successfully."
        return $true
    } else {
        foreach ($rp in $remaining) {
            taskkill /F /T /PID $rp 2>$null | Out-Null
        }
        Show-Notification "Browser Assistant" "Server processes terminated."
        return $true
    }
}

function Show-Status {
    $pids = Get-ServerPids
    $health = Test-ServerHealth
    Write-Host "========================================================" -ForegroundColor Cyan
    Write-Host "           BROWSER ASSISTANT SERVER STATUS             " -ForegroundColor Cyan
    Write-Host "========================================================" -ForegroundColor Cyan
    if ($health -and $health.status -eq "ok") {
        Write-Host "Status:        ONLINE" -ForegroundColor Green
        Write-Host "Port:          127.0.0.1:8000" -ForegroundColor Green
        Write-Host "Version:       $($health.version)" -ForegroundColor Yellow
        Write-Host "Groq Enabled:  $($health.groq_configured)" -ForegroundColor Yellow
        Write-Host "Ollama Model:  $($health.ollama_model)" -ForegroundColor Yellow
        Write-Host "Process PID:   $($pids -join ', ')" -ForegroundColor Cyan
    } else {
        Write-Host "Status:        OFFLINE" -ForegroundColor Red
        if ($pids.Count -gt 0) {
            Write-Host "Port Conflict: PID $($pids -join ', ') listening on port 8000 but /health unresponsive" -ForegroundColor Red
        }
    }
    Write-Host "========================================================" -ForegroundColor Cyan
}

function Install-AutoStartTask {
    Write-Host "[+] Configuring Windows Task Scheduler autostart for Browser Assistant..." -ForegroundColor Cyan
    
    $vbsPath = Join-Path $scriptDir "silent_start.vbs"
    if (-not (Test-Path $vbsPath)) {
        Write-Error "silent_start.vbs not found at $vbsPath"
        return
    }

    # Clean existing task if present
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue | Out-Null

    # Create Task Scheduler Action & Triggers (logon + periodic keepalive guard)
    $watchdogScript = Join-Path $serverDir "watchdog_server.py"
    $action = New-ScheduledTaskAction -Execute $pythonw -Argument "`"$watchdogScript`"" -WorkingDirectory $scriptDir
    $logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $keepaliveTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 2)

    # Resilience settings for sleep, lid close, battery, and self-healing
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -MultipleInstances IgnoreNew `
        -RestartCount 999 `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -StartWhenAvailable

    $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

    Register-ScheduledTask `
        -TaskName $taskName `
        -Action $action `
        -Trigger @($logonTrigger, $keepaliveTrigger) `
        -Settings $settings `
        -Principal $principal `
        -Description "Keeps Browser Assistant Python server watchdog alive silently across logon, sleep, and errors." | Out-Null

    # Register Hotkey Daemon in Task Scheduler as well
    $hotkeyTaskName = "BrowserAssistant_Hotkey"
    Unregister-ScheduledTask -TaskName $hotkeyTaskName -Confirm:$false -ErrorAction SilentlyContinue | Out-Null
    $pythonwPath = Join-Path $scriptDir ".venv\Scripts\pythonw.exe"
    $hotkeyScript = Join-Path $scriptDir "hotkey_listener.pyw"
    $hkTrigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $hkAction = New-ScheduledTaskAction -Execute $pythonwPath -Argument "`"$hotkeyScript`"" -WorkingDirectory $scriptDir
    Register-ScheduledTask `
        -TaskName $hotkeyTaskName `
        -Action $hkAction `
        -Trigger $hkTrigger `
        -Settings $settings `
        -Principal $principal `
        -Description "System-wide global hotkey listener (Ctrl+Alt+B) for Browser Assistant." | Out-Null

    Write-Host "[+] Windows Task Scheduler successfully configured: $taskName & $hotkeyTaskName" -ForegroundColor Green
    Write-Host "    - Runs silently at logon under: $env:USERNAME"
    Write-Host "    - Operates on AC and Battery"
    Write-Host "    - Survives sleep, hibernate, and lid closure"
}

function Uninstall-AutoStartTask {
    Write-Host "[*] Removing Windows Task Scheduler task: $taskName..." -ForegroundColor Cyan
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue | Out-Null
    
    $startupFolder = [System.Environment]::GetFolderPath('Startup')
    $oldLnk = Join-Path $startupFolder "Browser Assistant AutoStart.lnk"
    if (Test-Path $oldLnk) {
        Remove-Item $oldLnk -Force -ErrorAction SilentlyContinue
    }
    Write-Host "[+] Task Scheduler autostart cleanly removed." -ForegroundColor Green
}

function Setup-KeyboardShortcuts {
    Write-Host "[+] Setting up Windows shortcuts & global hotkeys..." -ForegroundColor Cyan
    $WshShell = New-Object -ComObject WScript.Shell
    $programsFolder = [System.Environment]::GetFolderPath('Programs')
    $desktopFolder = [System.Environment]::GetFolderPath('Desktop')

    $restartVbs = Join-Path $scriptDir "silent_restart.vbs"
    $stopVbs = Join-Path $scriptDir "silent_stop.vbs"
    $startVbs = Join-Path $scriptDir "silent_start.vbs"

    # 1. Restart Shortcut (Ctrl + Alt + R)
    $scRestart = $WshShell.CreateShortcut((Join-Path $programsFolder "Restart Browser Assistant.lnk"))
    $scRestart.TargetPath = "wscript.exe"
    $scRestart.Arguments = "`"$restartVbs`""
    $scRestart.WorkingDirectory = $scriptDir
    $scRestart.Hotkey = "Ctrl+Alt+R"
    $scRestart.Description = "Restart Browser Assistant Server (Hotkey: Ctrl+Alt+R)"
    $scRestart.Save()

    # 2. Stop Shortcut (Ctrl + Alt + S)
    $scStop = $WshShell.CreateShortcut((Join-Path $programsFolder "Stop Browser Assistant.lnk"))
    $scStop.TargetPath = "wscript.exe"
    $scStop.Arguments = "`"$stopVbs`""
    $scStop.WorkingDirectory = $scriptDir
    $scStop.Hotkey = "Ctrl+Alt+S"
    $scStop.Description = "Stop Browser Assistant Server (Hotkey: Ctrl+Alt+S)"
    $scStop.Save()

    # 3. Start/Toggle Shortcut (Ctrl + Alt + B)
    $scStart = $WshShell.CreateShortcut((Join-Path $programsFolder "Start Browser Assistant.lnk"))
    $scStart.TargetPath = "wscript.exe"
    $scStart.Arguments = "`"$startVbs`""
    $scStart.WorkingDirectory = $scriptDir
    $scStart.Hotkey = "Ctrl+Alt+B"
    $scStart.Description = "Start Browser Assistant Server Silently (Hotkey: Ctrl+Alt+B)"
    $scStart.Save()

    # Desktop convenience shortcuts
    $dtStart = $WshShell.CreateShortcut((Join-Path $desktopFolder "Start Browser Assistant.lnk"))
    $dtStart.TargetPath = "wscript.exe"
    $dtStart.Arguments = "`"$startVbs`""
    $dtStart.WorkingDirectory = $scriptDir
    $dtStart.Hotkey = "Ctrl+Alt+B"
    $dtStart.Description = "Start Browser Assistant Server (Hotkey: Ctrl+Alt+B)"
    $dtStart.Save()

    $dtRestart = $WshShell.CreateShortcut((Join-Path $desktopFolder "Restart Browser Assistant.lnk"))
    $dtRestart.TargetPath = "wscript.exe"
    $dtRestart.Arguments = "`"$restartVbs`""
    $dtRestart.WorkingDirectory = $scriptDir
    $dtRestart.Hotkey = "Ctrl+Alt+R"
    $dtRestart.Save()

    $dtStop = $WshShell.CreateShortcut((Join-Path $desktopFolder "Stop Browser Assistant.lnk"))
    $dtStop.TargetPath = "wscript.exe"
    $dtStop.Arguments = "`"$stopVbs`""
    $dtStop.WorkingDirectory = $scriptDir
    $dtStop.Hotkey = "Ctrl+Alt+S"
    $dtStop.Save()

    # Also register the background hotkey daemon in Startup folder for 100% reliability
    $startupFolder = [System.Environment]::GetFolderPath('Startup')
    $scHotkey = $WshShell.CreateShortcut((Join-Path $startupFolder "Browser Assistant Hotkey.lnk"))
    $scHotkey.TargetPath = (Join-Path $scriptDir ".venv\Scripts\pythonw.exe")
    $scHotkey.Arguments = "`"" + (Join-Path $scriptDir "hotkey_listener.pyw") + "`""
    $scHotkey.WorkingDirectory = $scriptDir
    $scHotkey.Description = "Global Hotkey Listener for Browser Assistant (Ctrl+Alt+B)"
    $scHotkey.Save()

    $scAutoStart = $WshShell.CreateShortcut((Join-Path $startupFolder "Browser Assistant AutoStart.lnk"))
    $scAutoStart.TargetPath = "wscript.exe"
    $scAutoStart.Arguments = "`"$startVbs`""
    $scAutoStart.WorkingDirectory = $scriptDir
    $scAutoStart.Description = "Autostart Browser Assistant Server on Windows boot"
    $scAutoStart.Save()

    Write-Host "[+] Global Shortcuts Registered in Start Menu and Desktop:" -ForegroundColor Green
    Write-Host "    - [Ctrl + Alt + R] : Restart Browser Assistant Server" -ForegroundColor Cyan
    Write-Host "    - [Ctrl + Alt + S] : Stop Browser Assistant Server" -ForegroundColor Cyan
    Write-Host "    - [Ctrl + Alt + B] : Start / Check Browser Assistant Server" -ForegroundColor Cyan
}

# Action router
switch ($Action) {
    "start" { Start-ServerInstance }
    "stop" { Stop-ServerInstance }
    "restart" { Stop-ServerInstance; Start-Sleep -Milliseconds 800; Start-ServerInstance }
    "status" { Show-Status }
    "install-autostart" { Install-AutoStartTask }
    "uninstall-autostart" { Uninstall-AutoStartTask }
    "setup-shortcuts" { Setup-KeyboardShortcuts }
}
