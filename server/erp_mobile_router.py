"""Feature-flagged FastAPI routers for Smart ERP Monitoring and Installable Mobile PWA Reminders."""
import os
from typing import Any, Literal
from urllib.parse import urlencode, urlsplit

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import HTMLResponse, JSONResponse, Response
from pydantic import BaseModel, Field

from erp_extractor import fetch_readonly_cloud_erp, reconcile_submissions, validate_safe_outbound_url
from erp_store import ErpMonitorStore, strip_sensitive_url
from local_security import env_flag, require_bearer_token
from mobile_push import build_daily_summary, dispatch_notification_to_devices, run_scheduler_tick
from mobile_qr import render_qr_data_url, render_qr_svg
from web_push_crypto import load_or_create_vapid_keys


class LocalSyncSubmissionItem(BaseModel):
    title: str = Field(min_length=2, max_length=300)
    subject: str = Field(default="General", max_length=200)
    due_at: str | None = Field(default=None, max_length=120)
    deadline: str | None = Field(default=None, max_length=120)
    status: str = Field(default="PENDING", max_length=80)
    url: str = Field(default="", max_length=2048)
    assignment_id: str | None = Field(default=None, max_length=120)


class LocalErpSyncRequest(BaseModel):
    origin_url: str = Field(min_length=4, max_length=2048)
    items: list[LocalSyncSubmissionItem] = Field(default_factory=list, max_length=200)


class PairingStartRequest(BaseModel):
    device_hint: str = Field(default="", max_length=80)
    base_url: str | None = Field(default=None, max_length=512)


class WebPushKeys(BaseModel):
    p256dh: str = Field(min_length=40, max_length=256)
    auth: str = Field(min_length=16, max_length=128)


class WebPushSubscription(BaseModel):
    endpoint: str = Field(min_length=8, max_length=1024)
    keys: WebPushKeys


class PairingCompleteRequest(BaseModel):
    pairing_id: str = Field(min_length=4, max_length=64)
    code: str = Field(min_length=8, max_length=128)
    device_name: str = Field(default="Mobile PWA", min_length=1, max_length=80)
    channel: Literal["pwa_inbox", "http_push", "web_push"] = "pwa_inbox"
    push_endpoint: str = Field(default="", max_length=512)
    subscription: WebPushSubscription | None = None


class DeviceSubscriptionRequest(BaseModel):
    channel: Literal["pwa_inbox", "http_push", "web_push"] | None = None
    push_endpoint: str = Field(default="", max_length=512)
    subscription: WebPushSubscription | None = None


class NotificationPreferencesRequest(BaseModel):
    lead_hours: list[int] | None = None
    daily_summary_enabled: bool | None = None
    daily_summary_hour_utc: int | None = Field(default=None, ge=0, le=23)
    quiet_start_hour: int | None = Field(default=None, ge=0, le=23)
    quiet_end_hour: int | None = Field(default=None, ge=0, le=23)
    notify_new_assignments: bool | None = None
    notify_deadline_changes: bool | None = None
    notify_daily_summary: bool | None = None


def _require_erp_access(request: Request) -> None:
    if not env_flag("ERP_MONITOR_ENABLED", False):
        raise HTTPException(status_code=404, detail="Not Found")
    require_bearer_token(request.headers.get("authorization", ""), "ERP_API_TOKEN", label="ERP")


def _require_mobile_flag() -> None:
    if not env_flag("MOBILE_REMINDERS_ENABLED", False):
        raise HTTPException(status_code=404, detail="Not Found")


def _require_mobile_admin(request: Request) -> None:
    _require_mobile_flag()
    require_bearer_token(request.headers.get("authorization", ""), "MOBILE_API_TOKEN", label="Mobile")


def _build_pairing_base_url(request: Request, explicit_base: str | None) -> str:
    candidate = (explicit_base or os.getenv("MOBILE_PUBLIC_BASE_URL", "")).strip()
    if not candidate:
        candidate = str(request.base_url).rstrip("/")
        forwarded_proto = (request.headers.get("x-forwarded-proto") or "").split(",", 1)[0].strip().lower()
        if forwarded_proto == "https" and candidate.startswith("http://"):
            candidate = "https://" + candidate[len("http://") :]
    parsed = urlsplit(candidate)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password:
        raise HTTPException(422, detail={"code": "invalid_base_url", "message": "Invalid base URL for mobile QR pairing."})
    return f"{parsed.scheme}://{parsed.netloc}".rstrip("/")


def _render_mobile_pwa_html() -> str:
    return """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#111315">
<title>Browser Assistant Mobile</title>
<link rel="manifest" href="/mobile/app/manifest.webmanifest">
<link rel="icon" href="/mobile/app/icon.svg" type="image/svg+xml">
<style>
  :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
  body { margin: 0; padding: 16px; background: #0f1113; color: #f3f4f6; }
  main { max-width: 520px; margin: 0 auto; display: grid; gap: 12px; }
  section { border: 1px solid #2b3036; border-radius: 12px; padding: 14px; background: #161a1e; }
  h1, h2 { margin: 0 0 8px; font-size: 16px; }
  p, small { margin: 4px 0; color: #b5bcc4; }
  input, button { width: 100%; box-sizing: border-box; font: inherit; padding: 9px 11px; border-radius: 8px; margin-top: 6px; }
  input { border: 1px solid #394048; background: #0f1113; color: #f3f4f6; }
  button { border: 1px solid #f3f4f6; background: #f3f4f6; color: #111315; font-weight: 600; cursor: pointer; }
  button.secondary { background: transparent; color: #f3f4f6; border-color: #4b5563; }
  .item { padding: 8px 0; border-top: 1px solid #2b3036; }
  .badge { display: inline-block; padding: 2px 6px; font-size: 11px; border-radius: 999px; border: 1px solid #6b7280; }
  .badge.overdue { border-color: #ef4444; color: #fca5a5; }
  .badge.submitted { border-color: #22c55e; color: #86efac; }
</style>
</head>
<body>
<main>
  <section>
    <h1>Browser Assistant Mobile Reminders</h1>
    <p id="conn-state">Checking device pairing status...</p>
    <p id="bg-push-badge">Background Push: Checking...</p>
    <small id="push-note">Open-PWA inbox polling is foreground only. Enable W3C Web Push (HTTPS) or an ntfy.sh HTTPS topic for closed-app delivery.</small>
  </section>
  <section id="pair-card">
    <h2>Pair Device &amp; Background Push</h2>
    <input id="pair-id" placeholder="Pairing ID">
    <input id="pair-code" placeholder="One-time pairing code">
    <input id="device-name" value="Mobile PWA" placeholder="Device label">
    <input id="push-url" placeholder="Optional free closed-app push URL (e.g. https://ntfy.sh/your-private-topic)">
    <button id="pair-btn" type="button">Pair Mobile Device</button>
    <button id="webpush-btn" type="button" class="secondary">Enable Closed-App Background Push (Web Push)</button>
    <button id="save-push-url-btn" type="button" class="secondary">Save HTTPS Push Webhook (ntfy.sh)</button>
    <button id="notif-btn" type="button" class="secondary">Request Browser Notification Permission</button>
    <p id="pair-msg"></p>
  </section>
  <section id="summary-card">
    <h2>Daily Summary</h2>
    <pre id="summary-text" style="white-space:pre-wrap;margin:0;font:inherit;color:#e5e7eb;">Pair device to load pending submissions.</pre>
    <button id="refresh-btn" type="button" class="secondary">Sync Now</button>
  </section>
  <section>
    <h2>Pending Submissions</h2>
    <div id="subs-list"><small>No submissions loaded.</small></div>
  </section>
  <section>
    <h2>Recent Reminders</h2>
    <div id="notif-list"><small>No notifications yet.</small></div>
  </section>
</main>
<script>
const STORAGE_KEY = 'ba_mobile_device_auth';
const SEEN_KEY = 'ba_mobile_seen_notifs';
let swReg = null;
async function initSw() {
  if ('serviceWorker' in navigator) {
    try { swReg = await navigator.serviceWorker.register('/mobile/app/sw.js', {scope: '/mobile/'}); } catch {}
  }
}
function loadAuth() {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch { return null; }
}
function saveAuth(auth) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(auth));
}
async function notifyUser(item) {
  let seen = [];
  try { seen = JSON.parse(localStorage.getItem(SEEN_KEY) || '[]'); } catch {}
  if (seen.includes(item.id)) return;
  seen.push(item.id);
  localStorage.setItem(SEEN_KEY, JSON.stringify(seen.slice(-80)));
  if (Notification?.permission !== 'granted') return;
  if (swReg?.showNotification) {
    await swReg.showNotification(item.title, {body: item.body, tag: item.id});
  } else {
    new Notification(item.title, {body: item.body, tag: item.id});
  }
}
async function syncInbox() {
  const auth = loadAuth();
  const stateEl = document.getElementById('conn-state');
  if (!auth?.device_token) {
    stateEl.textContent = 'Not paired. Scan extension QR code or enter pairing details below.';
    return;
  }
  const resp = await fetch('/mobile/inbox', {headers: {Authorization: 'Bearer ' + auth.device_token}});
  if (resp.status === 401) {
    localStorage.removeItem(STORAGE_KEY);
    stateEl.textContent = 'Device disconnected or token revoked.';
    return;
  }
  if (!resp.ok) { stateEl.textContent = 'Sync unavailable (' + resp.status + ')'; return; }
  const data = await resp.json();
  const ch = data.device?.channel || 'pwa_inbox';
  const bgOk = Boolean(data.device?.supports_background_push);
  stateEl.textContent = 'Connected: ' + (data.device?.device_name || 'Mobile PWA');
  document.getElementById('bg-push-badge').textContent = bgOk
    ? ('Closed-App Background Push: Active (' + ch + ')')
    : 'Foreground Sync Only (closed-app push NOT active yet)';
  document.getElementById('summary-text').textContent = data.summary?.summary_text || 'No pending submissions.';
  const subsList = document.getElementById('subs-list');
  subsList.innerHTML = '';
  for (const s of (data.submissions || [])) {
    const div = document.createElement('div');
    div.className = 'item';
    const cls = s.status === 'OVERDUE' ? 'overdue' : s.status === 'SUBMITTED' ? 'submitted' : '';
    const title = document.createElement('strong');
    title.textContent = s.title;
    const badge = document.createElement('span');
    badge.className = 'badge ' + cls;
    badge.textContent = s.status;
    const meta = document.createElement('div');
    meta.innerHTML = '';
    const sm = document.createElement('small');
    sm.textContent = s.subject + ' · ' + (s.due_at || s.raw_deadline_text || 'TBD');
    div.append(title, ' ', badge, sm);
    subsList.appendChild(div);
  }
  if (!subsList.children.length) subsList.innerHTML = '<small>No tracked submissions yet.</small>';
  const notifList = document.getElementById('notif-list');
  notifList.innerHTML = '';
  for (const n of (data.notifications || [])) {
    const div = document.createElement('div');
    div.className = 'item';
    const t = document.createElement('strong');
    t.textContent = n.title;
    const b = document.createElement('p');
    b.textContent = n.body;
    div.append(t, b);
    notifList.appendChild(div);
    if (n.status === 'DELIVERED' || n.status === 'PENDING_DELIVERY') await notifyUser(n);
  }
  if (!notifList.children.length) notifList.innerHTML = '<small>No reminders yet.</small>';
}
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const b64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  return Uint8Array.from([...raw].map(ch => ch.charCodeAt(0)));
}
async function subscribeWebPush() {
  if (!swReg || !('PushManager' in window)) throw new Error('PushManager unavailable on this origin/browser (use HTTPS or ntfy.sh).');
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('Notification permission is ' + perm);
  const vk = await fetch('/mobile/vapid-public-key').then(r => r.json());
  if (!vk?.public_key) throw new Error('Server VAPID key unavailable.');
  const sub = await swReg.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(vk.public_key)});
  return sub.toJSON();
}
document.getElementById('webpush-btn').onclick = async () => {
  const msg = document.getElementById('pair-msg');
  try {
    const auth = loadAuth();
    if (!auth?.device_token) throw new Error('Pair your device first.');
    const subscription = await subscribeWebPush();
    const res = await fetch('/mobile/devices/subscription', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + auth.device_token},
      body: JSON.stringify({channel: 'web_push', subscription}),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.detail?.message || 'Could not save Web Push subscription.');
    msg.textContent = 'Closed-app W3C Web Push enabled on this device.';
    await syncInbox();
  } catch (err) {
    msg.textContent = (err && err.message) ? err.message : 'Web Push setup unavailable.';
  }
};
document.getElementById('save-push-url-btn').onclick = async () => {
  const msg = document.getElementById('pair-msg');
  try {
    const auth = loadAuth();
    if (!auth?.device_token) throw new Error('Pair your device first.');
    const push_endpoint = document.getElementById('push-url').value.trim();
    if (!push_endpoint) throw new Error('Enter your HTTPS push webhook URL first (e.g. https://ntfy.sh/your-private-topic).');
    const res = await fetch('/mobile/devices/subscription', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + auth.device_token},
      body: JSON.stringify({channel: 'http_push', push_endpoint}),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.detail?.message || 'Could not save HTTPS push URL.');
    msg.textContent = 'Closed-app HTTPS push URL saved on this device.';
    await syncInbox();
  } catch (err) {
    msg.textContent = (err && err.message) ? err.message : 'Push URL update failed.';
  }
};
document.getElementById('pair-btn').onclick = async () => {
  const pairing_id = document.getElementById('pair-id').value.trim();
  const code = document.getElementById('pair-code').value.trim();
  const device_name = document.getElementById('device-name').value.trim() || 'Mobile PWA';
  const push_endpoint = document.getElementById('push-url').value.trim();
  const channel = push_endpoint ? 'http_push' : 'pwa_inbox';
  const res = await fetch('/mobile/pairing/complete', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({pairing_id, code, device_name, channel, push_endpoint}),
  });
  const body = await res.json().catch(() => ({}));
  const msg = document.getElementById('pair-msg');
  if (!res.ok) {
    msg.textContent = body?.detail?.message || body?.detail || 'Pairing failed.';
    return;
  }
  saveAuth(body);
  msg.textContent = 'Paired successfully as ' + body.device_name;
  await syncInbox();
};
document.getElementById('notif-btn').onclick = async () => {
  if (!('Notification' in window)) return;
  const perm = await Notification.requestPermission();
  document.getElementById('pair-msg').textContent = 'Notification permission: ' + perm;
};
document.getElementById('refresh-btn').onclick = () => { void syncInbox(); };
const qp = new URLSearchParams(location.search);
if (qp.get('pair')) document.getElementById('pair-id').value = qp.get('pair');
if (qp.get('code')) document.getElementById('pair-code').value = qp.get('code');
void initSw().then(async () => {
  const hasPair = Boolean(qp.get('pair') && qp.get('code'));
  if (hasPair && !loadAuth()) {
    document.getElementById('pair-btn').click();
  } else {
    await syncInbox();
    if (hasPair && !loadAuth()) {
      document.getElementById('pair-btn').click();
    }
  }
});
setInterval(() => { void syncInbox(); }, 15000);
</script>
</body>
</html>"""


def create_erp_router(store_provider=None) -> APIRouter:
    default_store = ErpMonitorStore()

    def get_store() -> ErpMonitorStore:
        return store_provider() if store_provider else default_store

    router = APIRouter(
        prefix="/erp",
        tags=["erp"],
        dependencies=[Depends(_require_erp_access)],
    )

    @router.get("/status")
    def erp_status(store: ErpMonitorStore = Depends(get_store)):
        subs = store.list_submissions(limit=500)
        notifs = store.list_notifications(limit=200)
        runs = store.list_sync_runs(limit=5)
        cloud_url = os.getenv("ERP_CLOUD_READONLY_URL", "").strip()
        return {
            "enabled": True,
            "persistent_storage_mode": store.storage_mode,
            "cloud_readonly_configured": bool(cloud_url),
            "cloud_readonly_origin": strip_sensitive_url(cloud_url)[0] if cloud_url else "",
            "counts": {
                "total": len(subs),
                "pending": sum(1 for s in subs if s["status"] == "PENDING"),
                "overdue": sum(1 for s in subs if s["status"] == "OVERDUE"),
                "submitted": sum(1 for s in subs if s["status"] == "SUBMITTED"),
                "unknown": sum(1 for s in subs if s["status"] == "UNKNOWN"),
                "scheduled_reminders": sum(
                    1
                    for n in notifs
                    if n["notif_type"].startswith("REMINDER_") and n["status"] in {"SCHEDULED", "PENDING_DELIVERY"}
                ),
                "pending_deliveries": sum(1 for n in notifs if n["status"] == "PENDING_DELIVERY"),
                "cancelled_reminders": sum(1 for n in notifs if n["status"] == "CANCELLED"),
            },
            "last_sync": runs[0] if runs else None,
        }

    @router.get("/submissions")
    def erp_submissions(
        status: Literal["PENDING", "SUBMITTED", "OVERDUE", "UNKNOWN"] | None = Query(default=None),
        limit: int = Query(default=100, ge=1, le=500),
        store: ErpMonitorStore = Depends(get_store),
    ):
        return {"items": store.list_submissions(status_filter=status, limit=limit)}

    @router.post("/sync/local")
    def erp_sync_local(req: LocalErpSyncRequest, store: ErpMonitorStore = Depends(get_store)):
        try:
            outcome = reconcile_submissions(
                store,
                origin_url=req.origin_url,
                candidates=[item.model_dump() for item in req.items],
                source="local_browser",
            )
            return outcome
        except ValueError as exc:
            raise HTTPException(422, detail={"code": "invalid_erp_payload", "message": str(exc)}) from exc

    @router.post("/sync/cloud")
    async def erp_sync_cloud(store: ErpMonitorStore = Depends(get_store)):
        try:
            origin, candidates = await fetch_readonly_cloud_erp()
            return reconcile_submissions(store, origin_url=origin, candidates=candidates, source="cloud_readonly")
        except ValueError as exc:
            raise HTTPException(422, detail={"code": "cloud_erp_config", "message": str(exc)}) from exc
        except Exception as exc:
            store.record_sync_run(source="cloud_readonly", origin="cloud", status="error", error=str(exc))
            raise HTTPException(502, detail={"code": "cloud_erp_error", "message": str(exc)}) from exc

    @router.post("/reminders/tick")
    async def erp_reminders_tick(store: ErpMonitorStore = Depends(get_store)):
        return await run_scheduler_tick(store)

    return router


def create_mobile_router(store_provider=None) -> APIRouter:
    default_store = ErpMonitorStore()

    def get_store() -> ErpMonitorStore:
        return store_provider() if store_provider else default_store

    router = APIRouter(prefix="/mobile", tags=["mobile"])

    @router.get("/app", include_in_schema=False)
    def mobile_pwa_page(_: None = Depends(_require_mobile_flag)):
        return HTMLResponse(_render_mobile_pwa_html())

    @router.get("/app/manifest.webmanifest", include_in_schema=False)
    def mobile_pwa_manifest(_: None = Depends(_require_mobile_flag)):
        return JSONResponse(
            {
                "name": "Browser Assistant Reminders",
                "short_name": "BA Reminders",
                "start_url": "/mobile/app",
                "scope": "/mobile/",
                "display": "standalone",
                "background_color": "#0f1113",
                "theme_color": "#111315",
                "icons": [{"src": "/mobile/app/icon.svg", "sizes": "any", "type": "image/svg+xml"}],
            },
            media_type="application/manifest+json",
        )

    @router.get("/app/icon.svg", include_in_schema=False)
    def mobile_pwa_icon(_: None = Depends(_require_mobile_flag)):
        svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#111315"/><text x="32" y="40" text-anchor="middle" fill="#f3f4f6" font-family="system-ui,sans-serif" font-weight="700" font-size="24">BA</text></svg>'
        return Response(content=svg, media_type="image/svg+xml")

    @router.get("/app/sw.js", include_in_schema=False)
    def mobile_pwa_sw(_: None = Depends(_require_mobile_flag)):
        js = (
            "self.addEventListener('install', e => self.skipWaiting());\n"
            "self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));\n"
            "self.addEventListener('push', e => {\n"
            "  let data = {title: 'Browser Assistant', body: 'Submission reminder'};\n"
            "  try { if (e.data) data = Object.assign(data, e.data.json()); } catch {}\n"
            "  e.waitUntil(self.registration.showNotification(data.title, {body: data.body}));\n"
            "});\n"
            "self.addEventListener('notificationclick', e => {\n"
            "  e.notification.close();\n"
            "  e.waitUntil(self.clients.openWindow('/mobile/app'));\n"
            "});\n"
        )
        return Response(content=js, media_type="application/javascript", headers={"Service-Worker-Allowed": "/mobile/"})

    @router.get("/vapid-public-key")
    def mobile_vapid_public_key(_: None = Depends(_require_mobile_flag), store: ErpMonitorStore = Depends(get_store)):
        keys = load_or_create_vapid_keys(store.db_path.parent, store=store)
        return {"public_key": keys["public_key"], "web_push_supported": True}

    @router.post("/pairing/start", dependencies=[Depends(_require_mobile_admin)])
    def mobile_pairing_start(req: PairingStartRequest, request: Request, store: ErpMonitorStore = Depends(get_store)):
        base_url = _build_pairing_base_url(request, req.base_url)
        session = store.create_pairing_session(device_hint=req.device_hint)
        pair_url = f"{base_url}/mobile/app?{urlencode({'pair': session['pairing_id'], 'code': session['code']})}"
        return {
            "pairing_id": session["pairing_id"],
            "code": session["code"],
            "expires_at": session["expires_at"],
            "pair_url": pair_url,
            "qr_svg": render_qr_svg(pair_url),
            "qr_data_url": render_qr_data_url(pair_url),
        }

    @router.post("/pairing/complete", dependencies=[Depends(_require_mobile_flag)])
    def mobile_pairing_complete(req: PairingCompleteRequest, store: ErpMonitorStore = Depends(get_store)):
        allow_loop = env_flag("MOBILE_ALLOW_LOCAL_PUSH_WEBHOOK", False)
        endpoint = req.push_endpoint.strip()
        sub_dict = req.subscription.model_dump() if req.subscription else None
        if sub_dict:
            try:
                sub_dict["endpoint"] = validate_safe_outbound_url(sub_dict["endpoint"], allow_loopback=allow_loop)
            except ValueError as exc:
                raise HTTPException(422, detail={"code": "invalid_web_push", "message": str(exc)}) from exc
            resolved_channel = "web_push"
            endpoint = sub_dict["endpoint"]
        elif endpoint:
            try:
                endpoint = validate_safe_outbound_url(endpoint, allow_loopback=allow_loop)
            except ValueError as exc:
                raise HTTPException(422, detail={"code": "invalid_push_endpoint", "message": str(exc)}) from exc
            resolved_channel = "http_push"
        else:
            resolved_channel = "pwa_inbox"
        paired = store.redeem_pairing_session(
            pairing_id=req.pairing_id,
            code=req.code,
            device_name=req.device_name,
            channel=resolved_channel,
            push_endpoint=endpoint,
            push_subscription=sub_dict,
        )
        if not paired:
            raise HTTPException(401, detail={"code": "invalid_pairing", "message": "Pairing session is invalid, expired, or already used."})
        return paired

    @router.post("/devices/subscription", dependencies=[Depends(_require_mobile_flag)])
    def mobile_update_subscription(req: DeviceSubscriptionRequest, request: Request, store: ErpMonitorStore = Depends(get_store)):
        scheme, _, token = request.headers.get("authorization", "").partition(" ")
        device = store.authenticate_device_token(token) if scheme.lower() == "bearer" else None
        if not device:
            raise HTTPException(401, detail={"code": "device_unauthorized", "message": "Valid paired device Bearer token required."})
        allow_loop = env_flag("MOBILE_ALLOW_LOCAL_PUSH_WEBHOOK", False)
        endpoint = req.push_endpoint.strip()
        sub_dict = req.subscription.model_dump() if req.subscription else None
        if sub_dict:
            try:
                sub_dict["endpoint"] = validate_safe_outbound_url(sub_dict["endpoint"], allow_loopback=allow_loop)
            except ValueError as exc:
                raise HTTPException(422, detail={"code": "invalid_web_push", "message": str(exc)}) from exc
            updated = store.update_device_push_channel(
                device["id"], channel="web_push", push_endpoint=sub_dict["endpoint"], push_subscription=sub_dict
            )
            return updated
        if endpoint:
            try:
                endpoint = validate_safe_outbound_url(endpoint, allow_loopback=allow_loop)
            except ValueError as exc:
                raise HTTPException(422, detail={"code": "invalid_push_endpoint", "message": str(exc)}) from exc
            updated = store.update_device_push_channel(device["id"], channel="http_push", push_endpoint=endpoint)
            return updated
        raise HTTPException(422, detail={"code": "missing_subscription", "message": "Provide a Web Push subscription or HTTPS push URL."})

    @router.get("/inbox", dependencies=[Depends(_require_mobile_flag)])
    def mobile_inbox(request: Request, store: ErpMonitorStore = Depends(get_store)):
        scheme, _, token = request.headers.get("authorization", "").partition(" ")
        device = store.authenticate_device_token(token) if scheme.lower() == "bearer" else None
        if not device:
            raise HTTPException(401, detail={"code": "device_unauthorized", "message": "Valid paired device Bearer token required."})
        return {
            "device": device,
            "summary": build_daily_summary(store),
            "submissions": store.list_submissions(limit=50),
            "notifications": store.list_notifications(limit=30),
        }

    @router.get("/devices", dependencies=[Depends(_require_mobile_admin)])
    def mobile_devices(store: ErpMonitorStore = Depends(get_store)):
        return {"items": store.list_devices()}

    @router.post("/devices/{device_id}/test", dependencies=[Depends(_require_mobile_admin)])
    async def mobile_send_test(device_id: str, store: ErpMonitorStore = Depends(get_store)):
        device = store.get_device(device_id)
        if not device or not device["connected"]:
            raise HTTPException(404, detail={"code": "device_not_found", "message": "Connected mobile device not found."})
        notif = store.queue_notification(
            notif_type="TEST_NOTIFICATION",
            title="Browser Assistant Test Notification",
            body=f"Mobile reminders verified for {device['device_name']}.",
            status="PENDING_DELIVERY",
        )
        outcome = await dispatch_notification_to_devices(store, notif)
        store.mark_device_tested(device_id)
        return {"notification": notif, "delivery": outcome}

    @router.delete("/devices/{device_id}", dependencies=[Depends(_require_mobile_admin)])
    def mobile_disconnect_device(device_id: str, store: ErpMonitorStore = Depends(get_store)):
        ok = store.disconnect_device(device_id)
        if not ok:
            raise HTTPException(404, detail={"code": "device_not_found", "message": "Active mobile device not found."})
        return {"disconnected": True, "device_id": device_id}

    @router.get("/preferences", dependencies=[Depends(_require_mobile_admin)])
    def mobile_get_preferences(store: ErpMonitorStore = Depends(get_store)):
        return store.get_preferences()

    @router.put("/preferences", dependencies=[Depends(_require_mobile_admin)])
    def mobile_put_preferences(req: NotificationPreferencesRequest, store: ErpMonitorStore = Depends(get_store)):
        updates = {k: v for k, v in req.model_dump().items() if v is not None}
        return store.update_preferences(updates)

    @router.get("/summary", dependencies=[Depends(_require_mobile_admin)])
    def mobile_summary(store: ErpMonitorStore = Depends(get_store)):
        return build_daily_summary(store)

    @router.get("/notifications", dependencies=[Depends(_require_mobile_admin)])
    def mobile_notifications(
        limit: int = Query(default=50, ge=1, le=200),
        store: ErpMonitorStore = Depends(get_store),
    ):
        return {"items": store.list_notifications(limit=limit)}

    return router
