"""
Browser Assistant Local Server Controller
Handles reliable, headless startup, stopping, restarting, and status checks.
Can be run via python.exe or pythonw.exe.
"""

import sys
import os
import time
import subprocess
import urllib.request
import urllib.error
import json
import ctypes
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
VENV_PYTHON = BASE_DIR / ".venv" / "Scripts" / "python.exe"
VENV_PYTHONW = BASE_DIR / ".venv" / "Scripts" / "pythonw.exe"
SERVER_DIR = BASE_DIR / "server"
ENV_FILE = BASE_DIR / ".env"
LOG_FILE = BASE_DIR / "server.log"
HEALTH_URL = "http://127.0.0.1:8000/health"


def play_chime(success: bool = True):
    try:
        import winsound
        if success:
            winsound.MessageBeep(winsound.MB_OK)
        else:
            winsound.MessageBeep(winsound.MB_ICONHAND)
    except Exception:
        pass


def notify_user(title: str, message: str):
    """Show a non-blocking Windows balloon or console notification."""
    play_chime(True)
    # Also attempt PowerShell toast in the background (non-blocking)
    ps_cmd = f"""
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
    $template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
    $textNodes = $template.GetElementsByTagName('text')
    $textNodes.Item(0).AppendChild($template.CreateTextNode('{title}')) > $null
    $textNodes.Item(1).AppendChild($template.CreateTextNode('{message}')) > $null
    $toast = [Windows.UI.Notifications.ToastNotification]::new($template)
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Browser Assistant').Show($toast)
    """
    try:
        subprocess.Popen(
            ["powershell", "-NoProfile", "-WindowStyle", "Hidden", "-Command", ps_cmd],
            creationflags=0x08000000, # CREATE_NO_WINDOW
        )
    except Exception:
        pass


def is_running(timeout: float = 1.0) -> bool:
    try:
        req = urllib.request.Request(HEALTH_URL, headers={"User-Agent": "BrowserAssistantController/1.0"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if resp.status == 200:
                data = json.loads(resp.read().decode("utf-8"))
                return data.get("status") == "ok"
    except Exception:
        return False
    return False


def get_port_pids(port: int = 8000):
    pids = []
    try:
        output = subprocess.check_output(
            ["netstat", "-ano", "-p", "tcp"],
            creationflags=0x08000000,
            universal_newlines=True
        )
        for line in output.splitlines():
            parts = line.strip().split()
            if len(parts) >= 5 and parts[0] == "TCP":
                local_addr = parts[1]
                state = parts[3]
                pid = parts[4]
                if (f":{port}" in local_addr) and (state in ("LISTENING", "ESTABLISHED")):
                    try:
                        pids.append(int(pid))
                    except ValueError:
                        pass
    except Exception:
        pass
    return list(set(pids))


def stop_server():
    pids = get_port_pids(8000)
    for pid in pids:
        try:
            subprocess.run(
                ["taskkill", "/F", "/PID", str(pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=0x08000000
            )
        except Exception:
            pass
    time.sleep(0.5)
    return not is_running(0.5)


def start_server():
    if is_running(1.0):
        notify_user("Browser Assistant", "Server is ALREADY running and online (Groq ready).")
        return True

    # Make sure port 8000 is clean of dead listeners
    stop_server()

    # Choose pythonw.exe for silent background execution
    python_bin = str(VENV_PYTHONW if VENV_PYTHONW.exists() else VENV_PYTHON)

    cmd = [
        python_bin,
        "-m", "uvicorn",
        "--app-dir", str(SERVER_DIR),
        "--env-file", str(ENV_FILE),
        "--host", "127.0.0.1",
        "--port", "8000",
        "--no-use-colors",
        "main:app"
    ]

    log_file_handle = open(LOG_FILE, "a", encoding="utf-8")
    log_file_handle.write(f"\n--- Starting server at {time.ctime()} ---\n")
    log_file_handle.flush()

    # Launch fully detached Windows process: survives caller exit and window closure
    DETACHED_PROCESS = 0x00000008
    CREATE_NEW_PROCESS_GROUP = 0x00000200
    CREATE_NO_WINDOW = 0x08000000

    subprocess.Popen(
        cmd,
        cwd=str(BASE_DIR),
        stdout=log_file_handle,
        stderr=log_file_handle,
        creationflags=DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW,
        close_fds=True
    )

    # Poll for health check
    for _ in range(30):
        time.sleep(0.2)
        if is_running(0.5):
            notify_user("Browser Assistant", "Server started successfully on http://127.0.0.1:8000!")
            return True

    play_chime(False)
    return False


def restart_server():
    stop_server()
    time.sleep(0.5)
    return start_server()


if __name__ == "__main__":
    action = sys.argv[1].lower() if len(sys.argv) > 1 else "start"
    if action == "start":
        success = start_server()
        sys.exit(0 if success else 1)
    elif action == "stop":
        success = stop_server()
        notify_user("Browser Assistant", "Server stopped.")
        sys.exit(0 if success else 1)
    elif action == "restart":
        success = restart_server()
        sys.exit(0 if success else 1)
    elif action == "status":
        running = is_running(1.0)
        print("ONLINE" if running else "OFFLINE")
        sys.exit(0 if running else 1)
    else:
        print(f"Unknown action: {action}")
        sys.exit(2)
