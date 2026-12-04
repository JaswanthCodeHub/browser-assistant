# Start Browser Assistant Backend
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
& (Join-Path $scriptDir "manage_server.ps1") -Action start
