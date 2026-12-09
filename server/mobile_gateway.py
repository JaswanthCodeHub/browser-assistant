"""Isolated HTTPS Mobile & ERP Reminder Gateway ASGI app.

Exposes ONLY Phase 3 /erp/* and /mobile/* routes plus /gateway/health.
Legacy /solve, /solve-vision, /history, /automation-history, /journal, /agent/*,
and /mcp/* endpoints are physically omitted so external/LAN mobile access
can NEVER reach the unrestricted local solver or scan history database.
"""
from pathlib import Path
import os
import sys

from dotenv import load_dotenv
from fastapi import FastAPI

if not os.getenv("BROWSER_ASSISTANT_DISABLE_DOTENV") and "unittest" not in sys.modules:
    load_dotenv(Path(__file__).with_name(".env"))

from erp_mobile_router import create_erp_router, create_mobile_router  # noqa: E402
from erp_store import ErpMonitorStore  # noqa: E402
from local_security import env_flag, install_local_guards  # noqa: E402


def create_mobile_gateway_app() -> FastAPI:
    if not env_flag("ERP_MONITOR_ENABLED", False) and not env_flag("MOBILE_REMINDERS_ENABLED", False):
        # Preserve default-disabled behavior cleanly when mounted without flags.
        pass
    gateway = FastAPI(title="Browser Assistant Mobile Gateway", version="2.9.62")
    install_local_guards(
        gateway,
        public_paths=("/gateway/health",),
        allow_extension_cors=True,
        allow_mobile_public_host=True,
    )
    store = ErpMonitorStore()

    @gateway.get("/gateway/health")
    def gateway_health():
        return {
            "status": "ok",
            "version": gateway.version,
            "mode": "mobile_gateway_only",
            "erp_monitor_enabled": env_flag("ERP_MONITOR_ENABLED", False),
            "mobile_reminders_enabled": env_flag("MOBILE_REMINDERS_ENABLED", False),
            "persistent_storage_mode": store.storage_mode,
            "legacy_solver_exposed": False,
        }

    gateway.include_router(create_erp_router(store_provider=lambda: store))
    gateway.include_router(create_mobile_router(store_provider=lambda: store))
    return gateway


app = create_mobile_gateway_app()


if __name__ == "__main__":
    import uvicorn
    from web_push_crypto import ensure_local_tls_cert

    # Cloud reverse-proxy platforms inject $PORT and terminate TLS at edge;
    # standalone local runs bind HTTPS self-signed TLS on MOBILE_GATEWAY_PORT (8443).
    injected_port = os.getenv("PORT", "").strip()
    if injected_port:
        host = os.getenv("MOBILE_GATEWAY_HOST", "0.0.0.0")
        port = int(injected_port)
        if env_flag("MOBILE_GATEWAY_SSL", False):
            tls_dir = Path(os.getenv("MOBILE_GATEWAY_TLS_DIR") or (Path(__file__).resolve().parent.parent / ".cache" / "tls"))
            san_ips = tuple(ip.strip() for ip in os.getenv("MOBILE_GATEWAY_SAN_IPS", "127.0.0.1").split(",") if ip.strip())
            cert_file, key_file = ensure_local_tls_cert(tls_dir, san_ips=san_ips)
            uvicorn.run(app, host=host, port=port, ssl_certfile=str(cert_file), ssl_keyfile=str(key_file))
        else:
            uvicorn.run(app, host=host, port=port)
    else:
        host = os.getenv("MOBILE_GATEWAY_HOST", "127.0.0.1")
        port = int(os.getenv("MOBILE_GATEWAY_PORT", "8443"))
        tls_dir = Path(os.getenv("MOBILE_GATEWAY_TLS_DIR") or (Path(__file__).resolve().parent.parent / ".cache" / "tls"))
        san_ips = tuple(
            ip.strip()
            for ip in os.getenv("MOBILE_GATEWAY_SAN_IPS", "127.0.0.1").split(",")
            if ip.strip()
        )
        cert_file, key_file = ensure_local_tls_cert(tls_dir, san_ips=san_ips)
        uvicorn.run(
            app,
            host=host,
            port=port,
            ssl_certfile=str(cert_file),
            ssl_keyfile=str(key_file),
        )
