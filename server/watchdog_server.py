"""Persistent Windows watchdog supervisor for the Browser Assistant FastAPI backend."""
from __future__ import annotations

import json
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
from urllib.error import URLError
from urllib.request import urlopen

HOST = "127.0.0.1"
PORT = 8000
LOCK_PORT = 18000
HEALTH_URL = f"http://{HOST}:{PORT}/health"
HEALTH_POLL_SECONDS = 15.0
MAX_CONSECUTIVE_HEALTH_FAILURES = 3
RESTART_DELAY_SECONDS = 1.5
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def root_dir() -> Path:
    return Path(__file__).resolve().parent.parent


def read_workspace_version(root: Path) -> str | None:
    try:
        ready = json.loads((root / "extension" / "workspace-release.json").read_text(encoding="utf-8")).get("version")
        manifest = json.loads((root / "extension" / "manifest.json").read_text(encoding="utf-8")).get("version")
        return ready if isinstance(ready, str) and ready == manifest else None
    except (OSError, ValueError, TypeError):
        return None


def probe_health(url: str = HEALTH_URL, timeout: float = 2.0) -> dict | None:
    try:
        with urlopen(url, timeout=timeout) as response:
            if response.status != 200:
                return None
            return json.load(response)
    except (OSError, URLError, ValueError):
        return None


def acquire_watchdog_lock(lock_port: int = LOCK_PORT) -> socket.socket | None:
    """Bind a loopback control port so only one supervisor runs at a time."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
    try:
        sock.bind((HOST, lock_port))
        sock.listen(1)
        return sock
    except OSError:
        sock.close()
        return None


def kill_unmanaged_port_8000(logger: logging.Logger) -> None:
    """Terminate any stale or unmanaged listener holding port 8000 before spawning."""
    if sys.platform != "win32":
        return
    try:
        out = subprocess.check_output(
            ["powershell.exe", "-NoProfile", "-Command",
             "Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess"],
            text=True,
            creationflags=CREATE_NO_WINDOW,
            timeout=5,
        )
        for token in out.split():
            if token.isdigit() and int(token) != os.getpid():
                logger.info("Stopping unmanaged listener PID %s on port %d before taking ownership.", token, PORT)
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", token],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    creationflags=CREATE_NO_WINDOW,
                    timeout=5,
                )
    except Exception as exc:
        logger.warning("Port cleanup skipped: %s", exc)


def setup_logger(root: Path) -> logging.Logger:
    log_dir = root / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    logger = logging.getLogger("browser_assistant_watchdog")
    logger.setLevel(logging.INFO)
    logger.handlers.clear()
    handler = RotatingFileHandler(log_dir / "watchdog.log", maxBytes=1_000_000, backupCount=2, encoding="utf-8")
    handler.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s"))
    logger.addHandler(handler)
    return logger


def python_executable(root: Path) -> str:
    pythonw = root / ".venv" / "Scripts" / "pythonw.exe"
    if sys.platform == "win32" and pythonw.is_file():
        return str(pythonw)
    venv_py = root / ".venv" / "Scripts" / "python.exe"
    return str(venv_py if venv_py.is_file() else sys.executable)


def spawn_uvicorn(root: Path, log_handle) -> subprocess.Popen:
    cmd = [
        python_executable(root),
        "-m", "uvicorn",
        "--app-dir", str(root / "server"),
        "--env-file", str(root / ".env"),
        "--host", HOST,
        "--port", str(PORT),
        "--no-use-colors",
        "main:app",
    ]
    return subprocess.Popen(
        cmd,
        cwd=str(root),
        stdout=log_handle,
        stderr=subprocess.STDOUT,
        creationflags=CREATE_NO_WINDOW,
    )


def terminate_child(child: subprocess.Popen, logger: logging.Logger) -> None:
    if child.poll() is not None:
        return
    try:
        child.terminate()
        child.wait(timeout=4)
    except Exception:
        if sys.platform == "win32":
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(child.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=CREATE_NO_WINDOW,
                timeout=5,
            )
        else:
            child.kill()


def run_watchdog(root: Path | None = None, *, lock_port: int = LOCK_PORT) -> int:
    root = root or root_dir()
    lock = acquire_watchdog_lock(lock_port)
    if lock is None:
        return 0
    logger = setup_logger(root)
    server_log_path = root / "logs" / "server.log"
    if server_log_path.exists() and server_log_path.stat().st_size > 2_000_000:
        try:
            server_log_path.unlink()
        except OSError:
            pass
    logger.info("Watchdog started (PID %d).", os.getpid())
    if probe_health() is not None:
        kill_unmanaged_port_8000(logger)
        time.sleep(0.5)

    try:
        while True:
            running_version = read_workspace_version(root)
            with server_log_path.open("a", encoding="utf-8", errors="replace") as log_handle:
                child = spawn_uvicorn(root, log_handle)
                logger.info("Started uvicorn PID %d (version=%s).", child.pid, running_version or "unknown")
                consecutive_failures = 0
                startup_deadline = time.monotonic() + 15.0
                next_health_at = time.monotonic() + 5.0

                while True:
                    exit_code = child.poll()
                    if exit_code is not None:
                        logger.warning("uvicorn PID %d exited with code %s; restarting.", child.pid, exit_code)
                        break

                    now = time.monotonic()
                    ready_version = read_workspace_version(root)
                    if running_version and ready_version and ready_version != running_version:
                        logger.info("Detected new build %s (was %s); recycling uvicorn cleanly.", ready_version, running_version)
                        terminate_child(child, logger)
                        break

                    if now >= next_health_at:
                        next_health_at = now + HEALTH_POLL_SECONDS
                        health = probe_health()
                        if health and health.get("status") == "ok":
                            consecutive_failures = 0
                        elif now > startup_deadline:
                            consecutive_failures += 1
                            logger.warning("Health probe failed (%d/%d).", consecutive_failures, MAX_CONSECUTIVE_HEALTH_FAILURES)
                            if consecutive_failures >= MAX_CONSECUTIVE_HEALTH_FAILURES:
                                logger.error("uvicorn PID %d unresponsive; terminating and restarting.", child.pid)
                                terminate_child(child, logger)
                                break
                    time.sleep(1.0)
            time.sleep(RESTART_DELAY_SECONDS)
    except KeyboardInterrupt:
        logger.info("Watchdog interrupted; shutting down.")
        return 0
    finally:
        lock.close()


if __name__ == "__main__":
    raise SystemExit(run_watchdog())
