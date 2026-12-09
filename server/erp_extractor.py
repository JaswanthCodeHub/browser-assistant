"""Automatic ERP submission & deadline discovery, cloud read-only fetcher, and reconciliation engine."""
from datetime import datetime, timedelta, timezone
import hashlib
import ipaddress
import os
import re
from typing import Any
from urllib.parse import urlsplit

import httpx

from erp_store import ErpMonitorStore, strip_sensitive_url
from local_security import env_flag, sanitize_transport_payload


_SUBMITTED_RE = re.compile(r"\b(submitted|turned\s*in|completed|graded|done|verified)\b", re.I)
_OVERDUE_RE = re.compile(r"\b(overdue|past\s*due|missed)\b", re.I)
_DATE_FORMATS = (
    "%Y-%m-%d %H:%M:%S",
    "%Y-%m-%d %H:%M",
    "%Y-%m-%d %I:%M %p",
    "%Y-%m-%d",
    "%d %b %Y %H:%M",
    "%d %b %Y %I:%M %p",
    "%d %b %Y",
    "%d %B %Y %H:%M",
    "%d %B %Y %I:%M %p",
    "%d %B %Y",
    "%b %d, %Y %H:%M",
    "%b %d, %Y %I:%M %p",
    "%b %d, %Y",
    "%B %d, %Y %I:%M %p",
    "%B %d, %Y",
    "%d-%m-%Y %H:%M",
    "%d-%m-%Y %I:%M %p",
    "%d-%m-%Y",
    "%d/%m/%Y %H:%M",
    "%d/%m/%Y %I:%M %p",
    "%d/%m/%Y",
)


def validate_safe_outbound_url(raw_url: str, *, allow_loopback: bool = False) -> str:
    """Enforce HTTPS (or permitted loopback in test mode) and block SSRF destinations."""
    parsed = urlsplit(str(raw_url or "").strip())
    if parsed.username or parsed.password or not parsed.hostname:
        raise ValueError("Outbound URL must not embed credentials and requires a valid hostname.")
    if parsed.scheme not in {"http", "https"}:
        raise ValueError("Outbound URL must use https:// (or loopback http:// when authorized).")
    host = parsed.hostname.strip().lower().rstrip(".").split("%")[0]
    is_loop = host in {"localhost", "::1"} or host.endswith(".localhost")
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_loopback:
            is_loop = True
        elif ip.is_private or ip.is_link_local or ip.is_multicast or ip.is_reserved or ip.is_unspecified:
            raise ValueError("Outbound private/link-local/metadata IP addresses are blocked.")
    except ValueError as exc:
        if "blocked" in str(exc):
            raise
        if host.endswith((".local", ".internal")) or host in {"metadata", "metadata.google.internal"}:
            raise ValueError("Outbound internal/metadata hostnames are blocked.")
    if is_loop and not allow_loopback:
        raise ValueError("Outbound loopback destinations are blocked unless explicitly enabled.")
    if not is_loop and parsed.scheme != "https":
        raise ValueError("Non-loopback outbound URLs must use https://.")
    return parsed.geturl()


def parse_deadline_iso(raw_deadline: str | None, *, default_tz: timezone = timezone.utc) -> str | None:
    """Parse common ISO-8601 or human LMS/ERP date strings into normalized UTC ISO-8601."""
    text = str(raw_deadline or "").strip()
    if not text:
        return None
    text = re.sub(r"^(due|deadline|submit\s*by|closes?)\s*[:\-]?\s*", "", text, flags=re.I).strip()
    iso_candidate = text[:-1] + "+00:00" if text.endswith("Z") else text
    try:
        dt = datetime.fromisoformat(iso_candidate)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=default_tz)
        return dt.astimezone(timezone.utc).isoformat()
    except ValueError:
        pass
    cleaned = re.sub(r"\s+", " ", text.replace(",", ", ")).replace(" ,", ",").strip()
    for fmt in _DATE_FORMATS:
        try:
            dt = datetime.strptime(cleaned, fmt)
            if fmt in {"%Y-%m-%d", "%d %b %Y", "%b %d, %Y", "%d-%m-%Y", "%d/%m/%Y"}:
                dt = dt.replace(hour=23, minute=59)
            dt = dt.replace(tzinfo=default_tz)
            return dt.astimezone(timezone.utc).isoformat()
        except ValueError:
            continue
    return None


def normalize_submission_status(raw_status: str | None, due_at: str | None, *, now: datetime | None = None) -> str:
    text = str(raw_status or "").strip()
    if _SUBMITTED_RE.search(text):
        return "SUBMITTED"
    current = now or datetime.now(timezone.utc)
    if due_at:
        try:
            due_dt = datetime.fromisoformat(due_at)
            if due_dt.tzinfo is None:
                due_dt = due_dt.replace(tzinfo=timezone.utc)
            if due_dt < current:
                return "OVERDUE"
        except ValueError:
            pass
    if _OVERDUE_RE.search(text):
        return "OVERDUE"
    return "PENDING"


def normalize_submission_record(
    raw: dict[str, Any],
    *,
    default_origin: str,
    now: datetime | None = None,
) -> dict[str, Any] | None:
    """Convert raw extracted DOM/API assignment object into a strict normalized record."""
    safe = sanitize_transport_payload(raw)
    title = str(safe.get("title") or safe.get("name") or safe.get("assignment_name") or "").strip()
    if not title or len(title) < 2:
        return None
    subject = str(safe.get("subject") or safe.get("course") or safe.get("course_name") or safe.get("module") or "General").strip()
    raw_deadline = str(safe.get("due_at") or safe.get("deadline") or safe.get("due_date") or safe.get("raw_deadline_text") or "").strip()
    due_at = parse_deadline_iso(raw_deadline)
    raw_url = str(safe.get("page_url") or safe.get("url") or default_origin).strip()
    origin, clean_url = strip_sensitive_url(raw_url)
    raw_id = str(safe.get("assignment_key") or safe.get("assignment_id") or safe.get("id") or "").strip()
    if raw_id:
        assignment_key = re.sub(r"[^a-zA-Z0-9_.:-]", "_", raw_id)[:64]
    else:
        sig = f"{origin}|{subject.lower()}|{title.lower()}"
        assignment_key = hashlib.sha256(sig.encode("utf-8")).hexdigest()[:24]
    status = normalize_submission_status(str(safe.get("status") or safe.get("state") or ""), due_at, now=now)
    return {
        "origin": origin,
        "page_url": clean_url,
        "assignment_key": assignment_key,
        "title": title[:300],
        "subject": subject[:200],
        "due_at": due_at,
        "raw_deadline_text": raw_deadline[:120],
        "status": status,
        "details": {
            "source_kind": str(safe.get("source_kind") or "auto"),
        },
    }


def _schedule_lead_reminders(
    store: ErpMonitorStore,
    submission: dict[str, Any],
    *,
    lead_hours: list[int],
    now: datetime,
) -> int:
    due_at = submission.get("due_at")
    if not due_at or submission["status"] == "SUBMITTED":
        return 0
    try:
        due_dt = datetime.fromisoformat(due_at)
        if due_dt.tzinfo is None:
            due_dt = due_dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return 0
    scheduled = 0
    for hours in lead_hours:
        if hours not in {24, 6, 1} and not (1 <= hours <= 168):
            continue
        notif_type = f"REMINDER_{hours}H" if hours in {24, 6, 1} else f"REMINDER_{hours}H"
        trigger_at = due_dt - timedelta(hours=hours)
        if due_dt <= now:
            continue
        effective_sched = trigger_at if trigger_at > now else now
        initial_status = "PENDING_DELIVERY" if effective_sched <= now else "SCHEDULED"
        dedupe = f"rem:{submission['id']}:{due_dt.isoformat()}:{hours}"
        created = store.queue_notification(
            notif_type=notif_type,
            title=f"Due in {hours}h: {submission['title']}",
            body=f"{submission['subject']} submission due at {due_dt.isoformat()}.",
            scheduled_for=effective_sched,
            submission_id=submission["id"],
            due_at=due_dt.isoformat(),
            dedupe_key=dedupe,
            status=initial_status,
            now=now,
        )
        if created:
            scheduled += 1
    return scheduled


def reconcile_submissions(
    store: ErpMonitorStore,
    *,
    origin_url: str,
    candidates: list[dict[str, Any]],
    source: str,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Persist discovered ERP submissions and compute diffs, new alerts, deadline shifts, and cancellations."""
    ts = now or datetime.now(timezone.utc)
    clean_origin, _ = strip_sensitive_url(origin_url)
    prefs = store.get_preferences()
    lead_hours = list(prefs["lead_hours"])
    new_count = 0
    changed_count = 0
    completed_count = 0
    cancelled_reminders = 0
    discovered: list[dict[str, Any]] = []

    for candidate in candidates:
        norm = normalize_submission_record(candidate, default_origin=clean_origin, now=ts)
        if norm is None:
            continue
        prev = store.get_submission_by_key(norm["origin"], norm["assignment_key"])
        saved = store.upsert_submission(
            origin=norm["origin"],
            assignment_key=norm["assignment_key"],
            title=norm["title"],
            subject=norm["subject"],
            due_at=norm["due_at"],
            raw_deadline_text=norm["raw_deadline_text"],
            status=norm["status"],
            source=source,
            page_url=norm["page_url"],
            details=norm["details"],
            now=ts,
        )
        discovered.append(saved)

        if prev is None:
            if saved["status"] == "SUBMITTED":
                completed_count += 1
            else:
                new_count += 1
                if prefs["notify_new_assignments"]:
                    due_label = saved["due_at"] or saved["raw_deadline_text"] or "No deadline detected"
                    store.queue_notification(
                        notif_type="NEW_ASSIGNMENT",
                        title=f"New assignment: {saved['title']}",
                        body=f"{saved['subject']} · Due: {due_label}",
                        submission_id=saved["id"],
                        due_at=saved["due_at"],
                        dedupe_key=f"new:{saved['id']}",
                        status="PENDING_DELIVERY",
                        now=ts,
                    )
                _schedule_lead_reminders(store, saved, lead_hours=lead_hours, now=ts)
            continue

        # Existing assignment updated: check completion vs deadline change
        if saved["status"] == "SUBMITTED":
            if prev["status"] != "SUBMITTED":
                completed_count += 1
            cancelled_reminders += store.cancel_reminders_for_submission(
                saved["id"], reason="Verified submission completed"
            )
            continue

        if prev["due_at"] != saved["due_at"] and saved["due_at"] is not None:
            changed_count += 1
            cancelled_reminders += store.cancel_scheduled_lead_reminders(
                saved["id"], reason="Deadline updated"
            )
            if prefs["notify_deadline_changes"]:
                store.queue_notification(
                    notif_type="DEADLINE_CHANGED",
                    title=f"Deadline updated: {saved['title']}",
                    body=f"{saved['subject']} moved from {prev['due_at'] or 'unset'} to {saved['due_at']}.",
                    submission_id=saved["id"],
                    due_at=saved["due_at"],
                    dedupe_key=f"chg:{saved['id']}:{saved['due_at']}",
                    status="PENDING_DELIVERY",
                    now=ts,
                )
            _schedule_lead_reminders(store, saved, lead_hours=lead_hours, now=ts)

    store.record_sync_run(
        source=source,
        origin=clean_origin,
        status="ok",
        discovered_count=len(discovered),
        new_count=new_count,
        changed_count=changed_count,
        completed_count=completed_count,
        now=ts,
    )
    return {
        "origin": clean_origin,
        "source": source,
        "discovered_count": len(discovered),
        "new_count": new_count,
        "changed_count": changed_count,
        "completed_count": completed_count,
        "cancelled_reminders": cancelled_reminders,
        "submissions": discovered,
    }


async def fetch_readonly_cloud_erp(
    cloud_url: str | None = None,
    cloud_token: str | None = None,
    *,
    http_client: httpx.AsyncClient | None = None,
) -> tuple[str, list[dict[str, Any]]]:
    """Fetch authorized read-only JSON assignment feed without cookies or passwords."""
    target = (cloud_url if cloud_url is not None else os.getenv("ERP_CLOUD_READONLY_URL", "")).strip()
    if not target:
        raise ValueError("ERP_CLOUD_READONLY_URL is not configured.")
    token = (cloud_token if cloud_token is not None else os.getenv("ERP_CLOUD_READONLY_TOKEN", "")).strip()
    allow_loop = env_flag("ERP_ALLOW_LOCAL_CLOUD_FIXTURE", False)
    safe_url = validate_safe_outbound_url(target, allow_loopback=allow_loop)
    origin, _ = strip_sensitive_url(safe_url)
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"

    if http_client is not None:
        resp = await http_client.get(safe_url, headers=headers, follow_redirects=False)
    else:
        async with httpx.AsyncClient(timeout=15.0, follow_redirects=False) as client:
            resp = await client.get(safe_url, headers=headers)
    if 300 <= resp.status_code < 400:
        raise RuntimeError("Cloud ERP endpoint attempted a blocked redirect.")
    resp.raise_for_status()
    payload = resp.json()
    raw_items: Any = payload
    if isinstance(payload, dict):
        raw_items = (
            payload.get("assignments")
            or payload.get("submissions")
            or payload.get("items")
            or []
        )
    if not isinstance(raw_items, list):
        raise ValueError("Cloud ERP JSON response must contain an assignments/items list.")
    clean_items = [sanitize_transport_payload(item) for item in raw_items if isinstance(item, dict)]
    return origin, clean_items
