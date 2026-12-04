# Toggle Browser Assistant Server
$port = 8000
$conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue

if ($conn) {
    Stop-Process -Id $conn.OwningProcess -Force -ErrorAction SilentlyContinue
} else {
    $python = "G:\Ass\.venv\Scripts\python.exe"
    $args = @("-m", "uvicorn", "--app-dir", "G:\Ass\server", "--env-file", "G:\Ass\.env", "--host", "127.0.0.1", "--port", "8000", "main:app")
    Start-Process -FilePath $python -ArgumentList $args -WorkingDirectory "G:\Ass" -WindowStyle Hidden
}
