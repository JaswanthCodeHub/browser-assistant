# Mobile Reminders, Isolated HTTPS Gateway, and Laptop-Off Architecture

Browser Assistant separates local question solving from remote ERP reminder notifications so the unrestricted local backend is never exposed publicly.

## Security Boundaries

1. **Isolated Mobile Gateway ([mobile_gateway.py](../server/mobile_gateway.py)):** Exposes only `/erp/*`, `/mobile/*`, and `/gateway/health`. Legacy routes (`/solve`, `/solve-vision`, `/history`, `/automation-history`, `/journal`, `/agent/*`, `/mcp/*`) are physically omitted (`404`).
2. **Bearer Authentication:** `/erp/*` requires `ERP_API_TOKEN` and `/mobile/*` control endpoints require `MOBILE_API_TOKEN`. Paired mobile devices receive scoped Bearer tokens stored only as SHA-256 hashes in isolated `erp_monitor.db`.
3. **Zero Credential/Cookie Uploads:** Only assignment titles, subjects, normalized deadlines, status, and query-stripped URLs are synchronized. Passwords and browser session cookies never leave the browser.

## Genuine Closed-App Background Push vs. Open-PWA Sync

- **W3C Web Push (`web_push`):** Uses OpenSSL 3 ECDSA P-256 VAPID keys ([web_push_crypto.py](../server/web_push_crypto.py)) and RFC 8291 `aes128gcm` encryption over an HTTPS origin (`PushManager.subscribe`) so notifications arrive in Chrome/Safari even when the PWA tab is closed.
- **Free HTTPS Push Webhook (`http_push` / `ntfy.sh`):** Delivers alerts to a user-chosen HTTPS topic (e.g., `https://ntfy.sh/<private-topic>`) or UnifiedPush endpoint when browser Web Push is unavailable on a given handset or tunnel.
- **Open-PWA Inbox (`pwa_inbox`):** Updates when the `/mobile/app` PWA is open; it is explicitly labeled as foreground-only and is not treated as closed-app push.

## Laptop-Off Free-Tier Deployment Options

Do **not** rely on an in-memory `asyncio` timer inside a free web container that spins down after ~15 minutes of idle time (or loses ephemeral SQLite on restart). Use persistent storage (`ERP_LIBSQL_URL`) + an external cron wake-up hitting `POST /erp/reminders/tick` with `Authorization: Bearer <ERP_API_TOKEN>`:

| Architecture | Cost | Persistence | Cron / Laptop-Off Scheduler | Best Fit |
| --- | --- | --- | --- | --- |
| **Render / Koyeb Free Container ([Dockerfile.gateway](../server/Dockerfile.gateway) + [render.yaml](../render.yaml)) + Turso libSQL (`ERP_LIBSQL_URL`) + [erp-reminder-tick.yml](../.github/workflows/erp-reminder-tick.yml)** | `$0` free tier | Durable external libSQL HTTPS DB + DB-stored VAPID keys | GitHub Actions 15-min cron (`POST /erp/reminders/tick` with cold-start retry) | True laptop-off trusted HTTPS gateway without paying for disks or always-on VMs |
| **Always-on Local / Home Machine + HTTPS Reverse Proxy / Cloudflare Tunnel -> [mobile_gateway.py](../server/mobile_gateway.py)** | `$0` (existing hardware) | Local WAL `erp_monitor.db` | Local OS cron / Task Scheduler calling `POST /erp/reminders/tick` | Keeping all ERP deadlines off third-party clouds while your laptop sleeps |

## Preparing Free-Tier Cloud Deployment

1. Run `python scripts/prepare_cloud_gateway.py` locally to generate fresh isolated `ERP_API_TOKEN`, `MOBILE_API_TOKEN`, and ECDSA P-256 `MOBILE_VAPID_*` values inside gitignored `.cache/cloud/gateway-cloud.env`.
2. Create a free-tier database (e.g., Turso libSQL `libsql://...turso.io`) and place its `ERP_LIBSQL_URL` and `ERP_LIBSQL_AUTH_TOKEN` into your cloud host's environment variables alongside the generated gateway tokens.
3. Deploy **only** [Dockerfile.gateway](../server/Dockerfile.gateway) (configured in [render.yaml](../render.yaml)) so `main.py`, `scan_history.db`, `journal_syllabus.json`, and AI keys are never present on the cloud host.
4. Set GitHub repository variable `MOBILE_GATEWAY_URL` (`https://<your-gateway-host>`) and secret `ERP_API_TOKEN` so [erp-reminder-tick.yml](../.github/workflows/erp-reminder-tick.yml) runs `POST /erp/reminders/tick` every 15 minutes cleanly across container sleeps.
5. In the Chrome extension **Mobile Connection** section, enter your trusted HTTPS gateway URL, check **Sync ERP deadlines & mobile pairing directly to this HTTPS Gateway (laptop-off cloud mode)**, click **Save ERP & Mobile settings**, click **Generate QR Code**, and scan on your phone to enable W3C Web Push or an `ntfy.sh` HTTPS topic.

## Connecting Your Phone Locally (LAN HTTPS)

1. Point extension **Mobile Connection** -> **Optional HTTPS Mobile Gateway / Tunnel URL** at `https://<YOUR-LAN-IP>:8443` while keeping cloud-gateway direct sync **unchecked** (extension syncs through local `http://127.0.0.1:8010` sharing `erp_monitor.db`).
2. Click **Generate QR Code** (valid for 10 minutes, single-use nonce), scan on your phone, and either use an `https://ntfy.sh/<private-topic>` webhook (`http_push`) on self-signed LAN certs or enable W3C Web Push (`web_push`) on trusted CA HTTPS.
3. Click **Send Test Notification** from the extension popup to confirm real device delivery.
