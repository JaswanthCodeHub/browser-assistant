"""Prepare isolated free-tier cloud Mobile Gateway credentials without exposing secrets in stdout."""
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
SERVER_DIR = ROOT / "server"
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from web_push_crypto import generate_vapid_keypair  # noqa: E402


def prepare_cloud_env(output_path: Path | None = None) -> Path:
    target = output_path or (ROOT / ".cache" / "cloud" / "gateway-cloud.env")
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        return target
    vapid = generate_vapid_keypair()
    lines = [
        "# Isolated Cloud Mobile Gateway template (ONLY for mobile_gateway.py; never expose main.py)",
        "MOBILE_GATEWAY_HOST=0.0.0.0",
        "ERP_MONITOR_ENABLED=true",
        "MOBILE_REMINDERS_ENABLED=true",
        f"ERP_API_TOKEN={secrets.token_urlsafe(32)}",
        f"MOBILE_API_TOKEN={secrets.token_urlsafe(32)}",
        f"MOBILE_VAPID_PUBLIC_KEY={vapid['public_key']}",
        f"MOBILE_VAPID_PRIVATE_PKCS8_B64={vapid['private_pkcs8_b64']}",
        "MOBILE_VAPID_SUBJECT=mailto:notifications@localhost.invalid",
        "# Paste free-tier Turso database credentials before deploying to ephemeral containers:",
        "ERP_LIBSQL_URL=",
        "ERP_LIBSQL_AUTH_TOKEN=",
        "MOBILE_PUBLIC_BASE_URL=",
        "",
    ]
    target.write_text("\n".join(lines), encoding="utf-8")
    if os.name == "nt":
        user = os.getenv("USERNAME", "")
        if user:
            subprocess.run(["icacls", str(target), "/inheritance:r", "/grant:r", f"{user}:(R,W)"], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    else:
        os.chmod(target, 0o600)
    return target


def main() -> None:
    path = prepare_cloud_env()
    required_files = [
        ROOT / "server" / "Dockerfile.gateway",
        ROOT / "render.yaml",
        ROOT / ".github" / "workflows" / "erp-reminder-tick.yml",
    ]
    missing = [p.relative_to(ROOT).as_posix() for p in required_files if not p.is_file()]
    if missing:
        raise SystemExit(f"Missing cloud deployment files: {missing}")
    display_path = path.relative_to(ROOT).as_posix() if path.is_relative_to(ROOT) else path.name
    print(
        json.dumps(
            {
                "status": "prepared",
                "env_file_created": display_path,
                "secrets_printed": False,
                "artifacts_present": [p.relative_to(ROOT).as_posix() for p in required_files],
                "main_backend_exposed": False,
            }
        )
    )


if __name__ == "__main__":
    main()
