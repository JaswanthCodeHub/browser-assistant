$ErrorActionPreference = 'Stop'
$workspacePath = Split-Path -Parent $PSScriptRoot
$serverPath = Join-Path $workspacePath 'server'
$pythonPath = Join-Path $workspacePath '.venv\Scripts\python.exe'
$logPath = Join-Path $workspacePath '.cache'

function Test-AssistantBackend {
    try {
        $health = Invoke-RestMethod -Uri 'http://127.0.0.1:8000/health' -TimeoutSec 2
        if ($health.status -ne 'ok') { return $false }
        $schema = Invoke-RestMethod -Uri 'http://127.0.0.1:8000/openapi.json' -TimeoutSec 2
        return ($null -ne $schema.paths.PSObject.Properties['/journal'])
    } catch {
        $resp = $_.Exception.Response
        if ($resp -and [int]$resp.StatusCode -eq 401) { return $true }
        return $false
    }
}

try {
    if (-not (Test-AssistantBackend)) {
        if (Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue) {
            throw 'Port 8000 already has a different or older backend. Restart the Browser Assistant backend, then open this shortcut again.'
        }
        if (-not (Test-Path -LiteralPath $pythonPath)) { throw 'Browser Assistant Python environment was not found.' }
        New-Item -ItemType Directory -Path $logPath -Force | Out-Null
        $proc = Start-Process -FilePath $pythonPath -ArgumentList 'main.py' -WorkingDirectory $serverPath -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logPath 'journal-launch.stdout.log') -RedirectStandardError (Join-Path $logPath 'journal-launch.stderr.log')
        $backendReady = $false
        for ($attempt = 0; $attempt -lt 60; $attempt++) {
            if ($proc.HasExited) { break }
            if (Test-AssistantBackend) { $backendReady = $true; break }
            Start-Sleep -Milliseconds 500
        }
        if (-not $backendReady) {
            if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
            throw "Backend could not start. See the journal-launch logs in $logPath."
        }
    }
    $chromePath = Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'
    $pageUrl = 'https://www.sidus.net/modules/assessments/assessments'
    if (Test-Path -LiteralPath $chromePath) {
        Start-Process -FilePath $chromePath -ArgumentList $pageUrl | Out-Null
    } else {
        Start-Process $pageUrl | Out-Null
    }
} catch {
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Journal Assistant') | Out-Null
    exit 1
}
