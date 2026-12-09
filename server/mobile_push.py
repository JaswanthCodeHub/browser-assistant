"""Free-infrastructure mobile push dispatcher, daily pending summaries, and cloud reminder scheduler."""
from datetime import date, datetime, timezone
import json
import os
from typing import Any, Callable

import httpx

from erp_extractor import (
    fetch_readonly_cloud_erp,
    get_default_erp_timezone,
    is_date_only_iso,
    is_deadline_past,
    reconcile_submissions,
    validate_safe_outbound_url,
)
from erp_store import ErpMonitorStore
from local_security import configured_secrets, env_flag, redact
from web_push_crypto import encrypt_web_push_payload, load_or_create_vapid_keys, sign_vapid_jwt


def build_daily_summary(store: ErpMonitorStore, *, now: datetime | None = None) -> dict[str, Any]:
    ts = now or datetime.now(timezone.utc)
    ist = get_default_erp_timezone()
    ts_ist = ts.astimezone(ist)
    all_items = store.list_submissions(limit=300)
    pending: list[dict[str, Any]] = []
    overdue: list[dict[str, Any]] = []
    submitted: list[dict[str, Any]] = []
    unknown: list[dict[str, Any]] = []
    due_24h: list[dict[str, Any]] = []

    for item in all_items:
        if item["status"] == "SUBMITTED":
            submitted.append(item)
            continue
        if item["status"] == "UNKNOWN":
            unknown.append(item)
            continue
        due_at = item.get("due_at")
        is_overdue = item["status"] == "OVERDUE"
        if due_at:
            if is_date_only_iso(due_at):
                try:
                    due_day = date.fromisoformat(due_at)
                    if due_day < ts_ist.date():
                        is_overdue = True
                    elif (due_day - ts_ist.date()).days <= 1:
                        due_24h.append(item)
                except ValueError:
                    pass
            else:
                try:
                    due_dt = datetime.fromisoformat(due_at)
                    if due_dt.tzinfo is None:
                        due_dt = due_dt.replace(tzinfo=ist)
                    delta = (due_dt - ts).total_seconds()
                    if delta < 0:
                        is_overdue = True
                    elif delta <= 86400:
                        due_24h.append(item)
                except ValueError:
                    pass
        if is_overdue:
            overdue.append(item)
        else:
            pending.append(item)

    top_lines = [
        f"- {item['subject']}: {item['title']} (due {item['due_at'] or item['raw_deadline_text'] or 'TBD'})"
        for item in (overdue + pending)[:5]
    ]
    summary_text = (
        f"Pending: {len(pending)} · Overdue: {len(overdue)} · Due <24h: {len(due_24h)} · Completed: {len(submitted)}"
        + (f" · Unknown: {len(unknown)}" if unknown else "")
        + ("\n" + "\n".join(top_lines) if top_lines else "\nNo pending submissions.")
    )
    return {
        "generated_at": ts.astimezone(timezone.utc).isoformat(),
        "pending_count": len(pending),
        "overdue_count": len(overdue),
        "due_24h_count": len(due_24h),
        "completed_count": len(submitted),
        "unknown_count": len(unknown),
        "pending_items": (overdue + pending)[:20],
        "summary_text": summary_text,
    }


def _in_quiet_hours(now: datetime, quiet_start: int, quiet_end: int) -> bool:
    hour = now.astimezone(timezone.utc).hour
    if quiet_start == quiet_end:
        return False
    if quiet_start < quiet_end:
        return quiet_start <= hour < quiet_end
    return hour >= quiet_start or hour < quiet_end


async def dispatch_notification_to_devices(
    store: ErpMonitorStore,
    notification: dict[str, Any],
    *,
    http_post: Callable[..., Any] | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Deliver notification across paired devices, clearly separating real closed-app push from open PWA sync."""
    ts = now or datetime.now(timezone.utc)
    devices = store.list_devices(active_only=True, include_subscription=True)
    if not devices:
        return {"delivered": False, "background_push_verified": False, "mode": "no_connected_devices", "device_count": 0}

    allow_loop_push = env_flag("MOBILE_ALLOW_LOCAL_PUSH_WEBHOOK", False)
    http_ok = 0
    webpush_ok = 0
    pwa_fg = 0
    errors: list[str] = []
    vapid_keys: dict[str, str] | None = None

    for dev in devices:
        if dev["channel"] == "web_push" and dev.get("push_subscription"):
            try:
                sub = dev["push_subscription"]
                endpoint = validate_safe_outbound_url(sub.get("endpoint", ""), allow_loopback=allow_loop_push)
                p256dh = str((sub.get("keys") or {}).get("p256dh") or "")
                auth = str((sub.get("keys") or {}).get("auth") or "")
                if vapid_keys is None:
                    vapid_keys = load_or_create_vapid_keys(store.db_path.parent, store=store)
                raw_json = json.dumps(
                    {
                        "title": notification["title"],
                        "body": notification["body"],
                        "type": notification["notif_type"],
                        "due_at": notification.get("due_at"),
                        "id": notification["id"],
                    }
                ).encode("utf-8")
                body_bytes = encrypt_web_push_payload(raw_json, p256dh_b64=p256dh, auth_b64=auth)
                vapid_headers = sign_vapid_jwt(
                    endpoint,
                    private_pkcs8_b64=vapid_keys["private_pkcs8_b64"],
                    public_key_b64=vapid_keys["public_key"],
                    subject=os.getenv("MOBILE_VAPID_SUBJECT", "mailto:notifications@localhost.invalid"),
                )
                req_headers = {
                    **vapid_headers,
                    "Content-Type": "application/octet-stream",
                    "Content-Encoding": "aes128gcm",
                    "TTL": "86400",
                    "Urgency": "high",
                }
                if http_post is not None:
                    res = await http_post(endpoint, body_bytes, headers=req_headers)
                    status_code = getattr(res, "status_code", 201)
                else:
                    async with httpx.AsyncClient(timeout=10.0, follow_redirects=False) as client:
                        res = await client.post(endpoint, content=body_bytes, headers=req_headers)
                        status_code = res.status_code
                if 300 <= status_code < 400:
                    raise RuntimeError("Web Push endpoint attempted blocked redirect.")
                if status_code in {404, 410}:
                    store.disconnect_device(dev["id"], now=ts)
                    raise RuntimeError(f"Push subscription expired (HTTP {status_code}); device disconnected.")
                if status_code >= 400:
                    raise RuntimeError(f"HTTP {status_code}")
                webpush_ok += 1
            except Exception as exc:
                errors.append(f"{dev['device_name']} (web_push): {redact(exc, configured_secrets())}")
        elif dev["channel"] == "http_push" and dev["push_endpoint"]:
            try:
                safe_endpoint = validate_safe_outbound_url(dev["push_endpoint"], allow_loopback=allow_loop_push)
                payload = {
                    "title": notification["title"],
                    "message": notification["body"],
                    "type": notification["notif_type"],
                    "due_at": notification.get("due_at"),
                }
                req_headers = {
                    "Title": str(notification["title"])[:180],
                    "Priority": "high" if notification["notif_type"] in {"DEADLINE_CHANGED", "REMINDER_1H"} else "default",
                    "Tags": "bell,calendar",
                }
                if http_post is not None:
                    try:
                        res = await http_post(safe_endpoint, payload, headers=req_headers)
                    except TypeError:
                        res = await http_post(safe_endpoint, payload)
                    status_code = getattr(res, "status_code", 200)
                else:
                    async with httpx.AsyncClient(timeout=8.0, follow_redirects=False) as client:
                        res = await client.post(safe_endpoint, json=payload, headers=req_headers)
                        status_code = res.status_code
                if 300 <= status_code < 400:
                    raise RuntimeError("Push endpoint attempted blocked redirect.")
                if status_code >= 400:
                    raise RuntimeError(f"HTTP {status_code}")
                http_ok += 1
            except Exception as exc:
                errors.append(f"{dev['device_name']} (http_push): {redact(exc, configured_secrets())}")
        else:
            pwa_fg += 1

    bg_count = webpush_ok + http_ok
    if bg_count > 0:
        detail = f"web_push={webpush_ok}, http_push={http_ok}, pwa_foreground={pwa_fg}" + (f", errors={len(errors)}" if errors else "")
        store.mark_notification_delivered(notification["id"], status="DELIVERED", detail=detail, now=ts)
        return {
            "delivered": True,
            "background_push_verified": True,
            "mode": "web_push" if (webpush_ok and not http_ok) else ("http_push" if (http_ok and not webpush_ok) else "hybrid_background_push"),
            "web_push_devices": webpush_ok,
            "http_push_devices": http_ok,
            "foreground_pwa_devices": pwa_fg,
            "errors": errors,
        }

    if pwa_fg > 0 and not errors:
        detail = f"pwa_foreground_only={pwa_fg} (not closed-app background push)"
        store.mark_notification_delivered(notification["id"], status="DELIVERED", detail=detail, now=ts)
        return {
            "delivered": True,
            "background_push_verified": False,
            "mode": "pwa_foreground_only",
            "web_push_devices": 0,
            "http_push_devices": 0,
            "foreground_pwa_devices": pwa_fg,
            "errors": [],
        }

    store.mark_notification_delivered(
        notification["id"],
        status="FAILED",
        detail="; ".join(errors) or "Push delivery failed",
        now=ts,
    )
    return {"delivered": False, "background_push_verified": False, "mode": "failed", "errors": errors}


async def run_scheduler_tick(
    store: ErpMonitorStore,
    *,
    now: datetime | None = None,
    cloud_fetcher=None,
    http_post: Callable[..., Any] | None = None,
) -> dict[str, Any]:
    """Run one cloud/local monitoring tick with atomic lease locking and deduplicated reminder dispatch."""
    ts = now or datetime.now(timezone.utc)
    lock_owner = store.acquire_scheduler_lock("reminder_tick", ttl_seconds=90, now=ts)
    if lock_owner is None:
        return {
            "tick_at": ts.astimezone(timezone.utc).isoformat(),
            "skipped_concurrent_tick": True,
            "cloud_synced": False,
            "cloud_error": "",
            "promoted_reminders": 0,
            "daily_summary_queued": False,
            "delivered_notifications": 0,
            "summary": build_daily_summary(store, now=ts),
        }

    try:
        cloud_synced = False
        cloud_error = ""

        cloud_url = os.getenv("ERP_CLOUD_READONLY_URL", "").strip()
        if env_flag("ERP_MONITOR_ENABLED", False) and (cloud_fetcher is not None or cloud_url):
            try:
                origin, items = await (cloud_fetcher() if cloud_fetcher is not None else fetch_readonly_cloud_erp())
                reconcile_submissions(store, origin_url=origin, candidates=items, source="cloud_readonly", now=ts)
                cloud_synced = True
            except Exception as exc:
                cloud_error = redact(exc, configured_secrets())
                store.record_sync_run(
                    source="cloud_readonly",
                    origin=cloud_url or "cloud",
                    status="error",
                    error=cloud_error,
                    now=ts,
                )

        # Mark overdue unsubmitted assignments cleanly (respecting Asia/Kolkata date-only deadlines)
        for sub in store.list_submissions(status_filter="PENDING", limit=500):
            due_at = sub.get("due_at")
            if is_deadline_past(due_at, now=ts):
                store.upsert_submission(
                    origin=sub["origin"],
                    assignment_key=sub["assignment_key"],
                    title=sub["title"],
                    subject=sub["subject"],
                    due_at=sub["due_at"],
                    raw_deadline_text=sub["raw_deadline_text"],
                    status="OVERDUE",
                    source=sub["source"],
                    page_url=sub["page_url"],
                    details=sub["details"],
                    now=ts,
                )

        promoted = store.promote_due_scheduled(now=ts)
        prefs = store.get_preferences()
        summary = build_daily_summary(store, now=ts)
        daily_queued = False

        if (
            prefs["daily_summary_enabled"]
            and prefs["notify_daily_summary"]
            and ts.astimezone(timezone.utc).hour == prefs["daily_summary_hour_utc"]
            and not _in_quiet_hours(ts, prefs["quiet_start_hour"], prefs["quiet_end_hour"])
        ):
            day_key = f"daily:{ts.astimezone(timezone.utc).strftime('%Y-%m-%d')}"
            queued = store.queue_notification(
                notif_type="DAILY_SUMMARY",
                title=f"Daily Pending Summary ({summary['pending_count']} pending, {summary['overdue_count']} overdue)",
                body=summary["summary_text"],
                dedupe_key=day_key,
                status="PENDING_DELIVERY",
                now=ts,
            )
            daily_queued = queued is not None

        delivered_count = 0
        if env_flag("MOBILE_REMINDERS_ENABLED", False) and store.list_devices(active_only=True):
            pending_notifs = store.list_notifications(status="PENDING_DELIVERY", limit=50)
            for notif in pending_notifs:
                outcome = await dispatch_notification_to_devices(store, notif, http_post=http_post, now=ts)
                if outcome.get("delivered"):
                    delivered_count += 1

        return {
            "tick_at": ts.astimezone(timezone.utc).isoformat(),
            "skipped_concurrent_tick": False,
            "cloud_synced": cloud_synced,
            "cloud_error": cloud_error,
            "promoted_reminders": promoted,
            "daily_summary_queued": daily_queued,
            "delivered_notifications": delivered_count,
            "summary": summary,
        }
    finally:
        store.release_scheduler_lock("reminder_tick", lock_owner)
