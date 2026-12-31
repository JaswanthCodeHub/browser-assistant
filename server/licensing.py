"""Razorpay licensing, freemium feature gating, and server-side daily quota enforcement.

Disabled by default (`LICENSING_ENABLED=false`) so local developer setups keep working
without payment configuration. When enabled for hosted Chrome Web Store deployments:
- Raw license keys are NEVER stored; only SHA-256 digests (`license_hash`) are persisted.
- Free tier allows `FREE_DAILY_TEXT_LIMIT` (default 10) text/ask scans per UTC day.
- Pro tier unlocks Vision Scan, Coding solutions, Reflective Journal, and Agentic V3
  (bounded by `PRO_DAILY_LIMIT`, default 500, as an abuse/cost safety cap).
- Razorpay Checkout orders are created via the official Orders API, verified via
  constant-time HMAC-SHA256 signatures, and synchronized via signed webhooks.
"""
from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import hmac
import html
import os
from pathlib import Path
import secrets
import sqlite3
import threading
import time
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse
import httpx
from pydantic import BaseModel, Field

from local_security import env_flag

PRO_ONLY_FEATURES = frozenset({"vision_scan", "coding", "journal", "agentic"})
ALL_FEATURES = ("text_scan", "vision_scan", "coding", "journal", "agentic")
RAZORPAY_ORDERS_URL = "https://api.razorpay.com/v1/orders"

PLANS: dict[str, dict[str, Any]] = {
    "pro_monthly": {
        "id": "pro_monthly",
        "label": "Pro Monthly",
        "amount_paise": 19900,
        "currency": "INR",
        "days": 30,
    },
    "pro_yearly": {
        "id": "pro_yearly",
        "label": "Pro Yearly",
        "amount_paise": 149900,
        "currency": "INR",
        "days": 365,
    },
}

_SCHEMA = """
CREATE TABLE IF NOT EXISTS licenses (
    license_hash TEXT PRIMARY KEY,
    key_prefix TEXT NOT NULL,
    plan TEXT NOT NULL DEFAULT 'pro',
    email TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    razorpay_order_id TEXT UNIQUE,
    razorpay_payment_id TEXT UNIQUE,
    daily_limit INTEGER NOT NULL DEFAULT 500,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_usage (
    subject_id TEXT NOT NULL,
    usage_date TEXT NOT NULL,
    feature TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (subject_id, usage_date, feature)
);

CREATE TABLE IF NOT EXISTS razorpay_orders (
    order_id TEXT PRIMARY KEY,
    email TEXT NOT NULL DEFAULT '',
    plan_id TEXT NOT NULL,
    amount_paise INTEGER NOT NULL,
    currency TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'created',
    razorpay_payment_id TEXT,
    license_prefix TEXT,
    created_at INTEGER NOT NULL,
    paid_at INTEGER
);
"""


def licensing_enabled() -> bool:
    return env_flag("LICENSING_ENABLED", False)


def _int_env(name: str, default: int, minimum: int = 0) -> int:
    raw = (os.getenv(name) or "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return max(minimum, value)


def free_daily_text_limit() -> int:
    return _int_env("FREE_DAILY_TEXT_LIMIT", 10, minimum=0)


def pro_daily_limit() -> int:
    return _int_env("PRO_DAILY_LIMIT", 500, minimum=1)


def razorpay_key_id() -> str:
    return (os.getenv("RAZORPAY_KEY_ID") or "").strip()


def razorpay_key_secret() -> str:
    return (os.getenv("RAZORPAY_KEY_SECRET") or "").strip()


def razorpay_webhook_secret() -> str:
    return (os.getenv("RAZORPAY_WEBHOOK_SECRET") or "").strip()


def billing_admin_token() -> str:
    return (os.getenv("BILLING_ADMIN_TOKEN") or "").strip()


def razorpay_configured() -> bool:
    return bool(razorpay_key_id() and razorpay_key_secret())


def public_upgrade_url(request: Request | None = None) -> str:
    configured = (os.getenv("BILLING_CHECKOUT_URL") or "").strip()
    if configured:
        return configured
    if request is not None:
        base = str(request.base_url).rstrip("/")
        return f"{base}/billing/checkout"
    return "/billing/checkout"


def configured_plans() -> dict[str, dict[str, Any]]:
    monthly_paise = _int_env("PRO_MONTHLY_AMOUNT_PAISE", PLANS["pro_monthly"]["amount_paise"], minimum=100)
    yearly_paise = _int_env("PRO_YEARLY_AMOUNT_PAISE", PLANS["pro_yearly"]["amount_paise"], minimum=100)
    monthly_days = _int_env("PRO_PLAN_DAYS", PLANS["pro_monthly"]["days"], minimum=1)
    return {
        "pro_monthly": {**PLANS["pro_monthly"], "amount_paise": monthly_paise, "days": monthly_days},
        "pro_yearly": {**PLANS["pro_yearly"], "amount_paise": yearly_paise},
    }


def _utc_day(now_ts: float | None = None) -> str:
    dt = datetime.fromtimestamp(time.time() if now_ts is None else now_ts, tz=timezone.utc)
    return dt.strftime("%Y-%m-%d")


def _next_utc_reset_iso(now_ts: float | None = None) -> str:
    dt = datetime.fromtimestamp(time.time() if now_ts is None else now_ts, tz=timezone.utc)
    next_midnight = datetime(dt.year, dt.month, dt.day, tzinfo=timezone.utc).timestamp() + 86400
    return datetime.fromtimestamp(next_midnight, tz=timezone.utc).isoformat()


def hash_license_key(raw_key: str) -> str:
    return hashlib.sha256(raw_key.strip().upper().encode("utf-8")).hexdigest()


def generate_license_key() -> tuple[str, str, str]:
    raw = f"BA-PRO-{secrets.token_hex(4).upper()}-{secrets.token_hex(4).upper()}-{secrets.token_hex(4).upper()}"
    return raw, raw[:11], hash_license_key(raw)


def verify_razorpay_payment_signature(order_id: str, payment_id: str, signature: str, secret: str) -> bool:
    if not order_id or not payment_id or not signature or not secret:
        return False
    expected = hmac.new(
        secret.encode("utf-8"),
        f"{order_id}|{payment_id}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(expected, signature.strip())


def verify_razorpay_webhook_signature(raw_body: bytes, signature: str, secret: str) -> bool:
    if not raw_body or not signature or not secret:
        return False
    expected = hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature.strip())


def client_subject_id(request: Request) -> str:
    client_id = (request.headers.get("x-client-id") or "").strip()
    if client_id and 8 <= len(client_id) <= 128:
        digest = hashlib.sha256(f"cid:{client_id}".encode("utf-8")).hexdigest()[:32]
        return f"client:{digest}"
    host = request.client.host if request.client else "unknown"
    digest = hashlib.sha256(f"ip:{host}".encode("utf-8")).hexdigest()[:32]
    return f"ip:{digest}"


def _default_db_path() -> Path:
    explicit = (os.getenv("BILLING_DB_PATH") or "").strip()
    if explicit:
        return Path(explicit)
    hist = (os.getenv("HISTORY_DB_PATH") or "").strip()
    if hist:
        return Path(hist).with_name("billing.db")
    return Path(__file__).with_name("billing.db")


class BillingStore:
    def __init__(self, db_path: Path | None = None):
        self._db_path = db_path
        self._lock = threading.Lock()
        self._initialized_path: Path | None = None

    @property
    def db_path(self) -> Path:
        return self._db_path if self._db_path is not None else _default_db_path()

    def _connect(self) -> sqlite3.Connection:
        path = self.db_path
        path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(path, timeout=5)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA busy_timeout=5000")
        if self._initialized_path != path:
            conn.executescript(_SCHEMA)
            self._initialized_path = path
        return conn

    def get_license(self, raw_key: str) -> dict[str, Any] | None:
        cleaned = (raw_key or "").strip()
        if not cleaned or len(cleaned) < 12 or len(cleaned) > 128:
            return None
        digest = hash_license_key(cleaned)
        with self._lock:
            conn = self._connect()
            try:
                row = conn.execute(
                    "SELECT license_hash, key_prefix, plan, email, status, razorpay_order_id, "
                    "razorpay_payment_id, daily_limit, created_at, expires_at FROM licenses WHERE license_hash = ?",
                    (digest,),
                ).fetchone()
                return dict(row) if row else None
            finally:
                conn.close()

    def validate_license(self, raw_key: str, now_ts: int | None = None) -> tuple[bool, dict[str, Any] | None, str]:
        if not raw_key or not raw_key.strip():
            return False, None, "missing"
        lic = self.get_license(raw_key)
        if not lic:
            return False, None, "invalid"
        now = int(time.time()) if now_ts is None else int(now_ts)
        if lic["status"] != "active":
            return False, lic, str(lic["status"])
        if int(lic["expires_at"]) <= now:
            return False, lic, "expired"
        return True, lic, "active"

    def issue_license(
        self,
        *,
        email: str = "",
        days: int = 30,
        daily_limit: int | None = None,
        razorpay_order_id: str | None = None,
        razorpay_payment_id: str | None = None,
    ) -> tuple[str, dict[str, Any]]:
        raw_key, key_prefix, key_hash = generate_license_key()
        now = int(time.time())
        expires_at = now + max(1, int(days)) * 86400
        cap = max(1, int(daily_limit if daily_limit is not None else pro_daily_limit()))
        clean_email = (email or "").strip()[:160]
        with self._lock:
            conn = self._connect()
            try:
                conn.execute(
                    "INSERT INTO licenses (license_hash, key_prefix, plan, email, status, razorpay_order_id, "
                    "razorpay_payment_id, daily_limit, created_at, expires_at) VALUES (?, ?, 'pro', ?, 'active', ?, ?, ?, ?, ?)",
                    (key_hash, key_prefix, clean_email, razorpay_order_id, razorpay_payment_id, cap, now, expires_at),
                )
                conn.commit()
            finally:
                conn.close()
        return raw_key, {
            "key_prefix": key_prefix,
            "plan": "pro",
            "email": clean_email,
            "status": "active",
            "daily_limit": cap,
            "created_at": now,
            "expires_at": expires_at,
        }

    def revoke_license(self, *, key_prefix: str = "", raw_key: str = "", razorpay_payment_id: str = "", razorpay_order_id: str = "") -> int:
        with self._lock:
            conn = self._connect()
            try:
                if raw_key:
                    cur = conn.execute("UPDATE licenses SET status = 'revoked' WHERE license_hash = ?", (hash_license_key(raw_key),))
                elif razorpay_payment_id:
                    cur = conn.execute("UPDATE licenses SET status = 'revoked' WHERE razorpay_payment_id = ?", (razorpay_payment_id,))
                elif razorpay_order_id:
                    cur = conn.execute("UPDATE licenses SET status = 'revoked' WHERE razorpay_order_id = ?", (razorpay_order_id,))
                elif key_prefix:
                    cur = conn.execute("UPDATE licenses SET status = 'revoked' WHERE key_prefix = ?", (key_prefix.strip().upper(),))
                else:
                    return 0
                conn.commit()
                return int(cur.rowcount or 0)
            finally:
                conn.close()

    def create_order_record(self, order_id: str, email: str, plan: dict[str, Any]) -> None:
        now = int(time.time())
        with self._lock:
            conn = self._connect()
            try:
                conn.execute(
                    "INSERT INTO razorpay_orders (order_id, email, plan_id, amount_paise, currency, status, created_at) "
                    "VALUES (?, ?, ?, ?, ?, 'created', ?)",
                    (order_id, (email or "").strip()[:160], plan["id"], int(plan["amount_paise"]), plan["currency"], now),
                )
                conn.commit()
            finally:
                conn.close()

    def get_order_record(self, order_id: str) -> dict[str, Any] | None:
        with self._lock:
            conn = self._connect()
            try:
                row = conn.execute("SELECT * FROM razorpay_orders WHERE order_id = ?", (order_id,)).fetchone()
                return dict(row) if row else None
            finally:
                conn.close()

    def fulfill_paid_order(self, order_id: str, payment_id: str, email: str = "") -> tuple[bool, str | None, dict[str, Any] | None]:
        """Atomically mark an order paid and issue a single Pro license key.

        Returns `(newly_issued, raw_key_or_none, license_meta_or_none)`.
        """
        with self._lock:
            conn = self._connect()
            try:
                conn.execute("BEGIN IMMEDIATE")
                order = conn.execute("SELECT * FROM razorpay_orders WHERE order_id = ?", (order_id,)).fetchone()
                if not order:
                    conn.rollback()
                    return False, None, None
                if order["status"] == "paid":
                    existing = conn.execute(
                        "SELECT key_prefix, plan, email, status, daily_limit, created_at, expires_at "
                        "FROM licenses WHERE razorpay_order_id = ?",
                        (order_id,),
                    ).fetchone()
                    conn.rollback()
                    return False, None, dict(existing) if existing else None
                plan = configured_plans().get(order["plan_id"], configured_plans()["pro_monthly"])
                raw_key, key_prefix, key_hash = generate_license_key()
                now = int(time.time())
                expires_at = now + max(1, int(plan["days"])) * 86400
                cap = pro_daily_limit()
                clean_email = (email or order["email"] or "").strip()[:160]
                conn.execute(
                    "INSERT INTO licenses (license_hash, key_prefix, plan, email, status, razorpay_order_id, "
                    "razorpay_payment_id, daily_limit, created_at, expires_at) VALUES (?, ?, 'pro', ?, 'active', ?, ?, ?, ?, ?)",
                    (key_hash, key_prefix, clean_email, order_id, payment_id, cap, now, expires_at),
                )
                conn.execute(
                    "UPDATE razorpay_orders SET status = 'paid', razorpay_payment_id = ?, license_prefix = ?, paid_at = ? WHERE order_id = ?",
                    (payment_id, key_prefix, now, order_id),
                )
                conn.commit()
                return True, raw_key, {
                    "key_prefix": key_prefix,
                    "plan": "pro",
                    "email": clean_email,
                    "status": "active",
                    "daily_limit": cap,
                    "created_at": now,
                    "expires_at": expires_at,
                }
            except sqlite3.IntegrityError:
                conn.rollback()
                return False, None, None
            finally:
                conn.close()

    def usage_for_day(self, subject_id: str, feature: str, usage_date: str | None = None) -> int:
        day = usage_date or _utc_day()
        with self._lock:
            conn = self._connect()
            try:
                row = conn.execute(
                    "SELECT count FROM daily_usage WHERE subject_id = ? AND usage_date = ? AND feature = ?",
                    (subject_id, day, feature),
                ).fetchone()
                return int(row["count"]) if row else 0
            finally:
                conn.close()

    def total_usage_for_day(self, subject_id: str, usage_date: str | None = None) -> int:
        day = usage_date or _utc_day()
        with self._lock:
            conn = self._connect()
            try:
                row = conn.execute(
                    "SELECT COALESCE(SUM(count), 0) AS total FROM daily_usage WHERE subject_id = ? AND usage_date = ?",
                    (subject_id, day),
                ).fetchone()
                return int(row["total"]) if row else 0
            finally:
                conn.close()

    def reserve_usage(self, subject_id: str, feature: str, limit: int, *, total_cap: bool = False) -> tuple[bool, int, str]:
        day = _utc_day()
        with self._lock:
            conn = self._connect()
            try:
                conn.execute("BEGIN IMMEDIATE")
                if total_cap:
                    row = conn.execute(
                        "SELECT COALESCE(SUM(count), 0) AS used FROM daily_usage WHERE subject_id = ? AND usage_date = ?",
                        (subject_id, day),
                    ).fetchone()
                else:
                    row = conn.execute(
                        "SELECT count AS used FROM daily_usage WHERE subject_id = ? AND usage_date = ? AND feature = ?",
                        (subject_id, day, feature),
                    ).fetchone()
                used = int(row["used"]) if row else 0
                if used >= limit:
                    conn.rollback()
                    return False, used, day
                conn.execute(
                    "INSERT INTO daily_usage (subject_id, usage_date, feature, count) VALUES (?, ?, ?, 1) "
                    "ON CONFLICT(subject_id, usage_date, feature) DO UPDATE SET count = count + 1",
                    (subject_id, day, feature),
                )
                conn.commit()
                return True, used + 1, day
            finally:
                conn.close()

    def release_usage(self, subject_id: str, feature: str, usage_date: str) -> None:
        with self._lock:
            conn = self._connect()
            try:
                conn.execute(
                    "UPDATE daily_usage SET count = MAX(0, count - 1) WHERE subject_id = ? AND usage_date = ? AND feature = ?",
                    (subject_id, usage_date, feature),
                )
                conn.commit()
            finally:
                conn.close()


_shared_store = BillingStore()


def get_billing_store() -> BillingStore:
    return _shared_store


def build_status_snapshot(request: Request, store: BillingStore | None = None, raw_key_override: str | None = None) -> dict[str, Any]:
    billing = store or get_billing_store()
    enabled = licensing_enabled()
    raw_key = raw_key_override if raw_key_override is not None else (request.headers.get("x-license-key") or "")
    valid, lic, lic_status = billing.validate_license(raw_key)
    free_limit = free_daily_text_limit()
    if valid and lic is not None:
        subject_id = f"lic:{lic['license_hash']}"
        daily_cap = int(lic["daily_limit"])
        total_used = billing.total_usage_for_day(subject_id)
        remaining_total = max(0, daily_cap - total_used)
        limits = {
            feat: {
                "used": billing.usage_for_day(subject_id, feat),
                "total_used": total_used,
                "limit": daily_cap,
                "remaining": remaining_total,
                "allowed": remaining_total > 0,
                "pro_only": feat in PRO_ONLY_FEATURES,
            }
            for feat in ALL_FEATURES
        }
        return {
            "licensing_enabled": enabled,
            "plan": "pro",
            "license_valid": True,
            "license_status": "active",
            "key_prefix": lic["key_prefix"],
            "expires_at": int(lic["expires_at"]),
            "razorpay_configured": razorpay_configured(),
            "upgrade_url": public_upgrade_url(request),
            "plans": configured_plans(),
            "reset_at": _next_utc_reset_iso(),
            "limits": limits,
        }

    subject_id = client_subject_id(request)
    text_used = billing.usage_for_day(subject_id, "text_scan")
    text_remaining = max(0, free_limit - text_used)
    limits = {}
    for feat in ALL_FEATURES:
        if feat == "text_scan":
            limits[feat] = {
                "used": text_used,
                "limit": free_limit,
                "remaining": text_remaining,
                "allowed": (not enabled) or text_remaining > 0,
                "pro_only": False,
            }
        else:
            limits[feat] = {
                "used": 0,
                "limit": 0 if enabled else None,
                "remaining": 0 if enabled else None,
                "allowed": not enabled,
                "pro_only": True,
            }
    return {
        "licensing_enabled": enabled,
        "plan": "free",
        "license_valid": False,
        "license_status": lic_status,
        "key_prefix": lic["key_prefix"] if lic else "",
        "expires_at": int(lic["expires_at"]) if lic else None,
        "razorpay_configured": razorpay_configured(),
        "upgrade_url": public_upgrade_url(request),
        "plans": configured_plans(),
        "reset_at": _next_utc_reset_iso(),
        "limits": limits,
    }


def check_and_consume_feature(
    request: Request,
    feature: str,
    store: BillingStore | None = None,
) -> tuple[bool, tuple[str, str, str] | None, JSONResponse | None]:
    """Enforce freemium feature gates & daily quotas when `LICENSING_ENABLED=true`.

    Returns `(allowed, reservation_token_for_release, error_response)`.
    """
    if not licensing_enabled():
        return True, None, None
    billing = store or get_billing_store()
    raw_key = request.headers.get("x-license-key") or ""
    valid, lic, _lic_status = billing.validate_license(raw_key)
    upgrade_url = public_upgrade_url(request)

    if valid and lic is not None:
        subject_id = f"lic:{lic['license_hash']}"
        cap = int(lic["daily_limit"])
        ok, used, day = billing.reserve_usage(subject_id, feature, cap, total_cap=True)
        if not ok:
            return False, None, JSONResponse(
                status_code=429,
                content={
                    "detail": {
                        "code": "quota_exceeded",
                        "feature": feature,
                        "plan": "pro",
                        "used": used,
                        "limit": cap,
                        "remaining": 0,
                        "reset_at": _next_utc_reset_iso(),
                        "upgrade_url": upgrade_url,
                        "message": f"Daily Pro safety limit reached ({cap}/day). Resets at midnight UTC.",
                    }
                },
            )
        return True, (subject_id, feature, day), None

    if feature in PRO_ONLY_FEATURES:
        pretty = {
            "vision_scan": "Vision Scan",
            "coding": "Coding Solutions",
            "journal": "Reflective Journal",
            "agentic": "Agentic V3",
        }.get(feature, feature)
        return False, None, JSONResponse(
            status_code=402,
            content={
                "detail": {
                    "code": "upgrade_required",
                    "feature": feature,
                    "plan": "free",
                    "upgrade_url": upgrade_url,
                    "message": f"{pretty} requires Browser Assistant Pro. Upgrade via Razorpay and activate your license key in the popup.",
                }
            },
        )

    free_limit = free_daily_text_limit()
    subject_id = client_subject_id(request)
    ok, used, day = billing.reserve_usage(subject_id, feature, free_limit, total_cap=False)
    if not ok:
        return False, None, JSONResponse(
            status_code=429,
            content={
                "detail": {
                    "code": "quota_exceeded",
                    "feature": feature,
                    "plan": "free",
                    "used": used,
                    "limit": free_limit,
                    "remaining": 0,
                    "reset_at": _next_utc_reset_iso(),
                    "upgrade_url": upgrade_url,
                    "message": f"Daily free Text Scan limit reached ({free_limit}/day). Upgrade to Pro via Razorpay for higher limits and Vision/Coding/Journal/Agentic.",
                }
            },
        )
    return True, (subject_id, feature, day), None


def _require_admin(request: Request) -> None:
    expected = billing_admin_token()
    if not expected:
        raise HTTPException(503, detail={"code": "billing_admin_disabled", "message": "Set BILLING_ADMIN_TOKEN before calling billing admin routes."})
    scheme, _, supplied = (request.headers.get("authorization") or "").partition(" ")
    if scheme.lower() != "bearer" or not supplied or not hmac.compare_digest(supplied.encode("utf-8"), expected.encode("utf-8")):
        raise HTTPException(401, detail={"code": "unauthorized", "message": "Valid billing admin bearer token required."})


class CreateOrderRequest(BaseModel):
    plan_id: str = Field(default="pro_monthly", max_length=32)
    email: str = Field(default="", max_length=160)


class VerifyPaymentRequest(BaseModel):
    razorpay_order_id: str = Field(min_length=4, max_length=80)
    razorpay_payment_id: str = Field(min_length=4, max_length=80)
    razorpay_signature: str = Field(min_length=16, max_length=256)
    email: str = Field(default="", max_length=160)


class ActivateLicenseRequest(BaseModel):
    license_key: str = Field(min_length=8, max_length=128)


class AdminIssueRequest(BaseModel):
    email: str = Field(default="", max_length=160)
    days: int = Field(default=30, ge=1, le=3650)
    daily_limit: int | None = Field(default=None, ge=1, le=10000)


class AdminRevokeRequest(BaseModel):
    key_prefix: str = Field(default="", max_length=32)
    license_key: str = Field(default="", max_length=128)
    razorpay_payment_id: str = Field(default="", max_length=80)
    razorpay_order_id: str = Field(default="", max_length=80)


def _render_checkout_html(plans: dict[str, dict[str, Any]], configured: bool, enabled: bool) -> str:
    options = []
    for plan in plans.values():
        rupees = int(plan["amount_paise"]) / 100
        options.append(
            f'<option value="{html.escape(plan["id"])}">{html.escape(plan["label"])} — ₹{rupees:.0f} ({int(plan["days"])} days)</option>'
        )
    options_html = "".join(options)
    notice = ""
    if not configured:
        notice = '<p class="warn">Razorpay keys are not configured on this server yet. Set <code>RAZORPAY_KEY_ID</code> and <code>RAZORPAY_KEY_SECRET</code> in <code>server/.env</code>.</p>'
    elif not enabled:
        notice = '<p class="warn">Licensing is currently disabled (<code>LICENSING_ENABLED=false</code>). Payments remain available once enabled.</p>'
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Browser Assistant Pro — Razorpay Checkout</title>
<style>
  :root {{ color-scheme: light dark; font-family: Inter, system-ui, sans-serif; }}
  body {{ margin: 0; padding: 32px 16px; display: grid; place-items: center; background: #f8fafc; color: #111315; }}
  .card {{ width: 100%; max-width: 440px; border: 1px solid #cbd5e1; border-radius: 12px; padding: 20px; background: #fff; box-sizing: border-box; }}
  h1 {{ margin: 0 0 6px; font-size: 20px; }}
  p {{ margin: 0 0 12px; font-size: 13px; color: #475569; line-height: 1.45; }}
  ul {{ margin: 0 0 14px; padding-left: 18px; font-size: 13px; color: #1e293b; }}
  label {{ display: block; font-size: 12px; font-weight: 600; margin: 10px 0 4px; }}
  input, select, button {{ width: 100%; box-sizing: border-box; padding: 9px 10px; border-radius: 8px; border: 1px solid #94a3b8; font: inherit; font-size: 13px; }}
  button {{ margin-top: 14px; background: #111315; color: #fff; border-color: #111315; font-weight: 700; cursor: pointer; }}
  button:disabled {{ opacity: 0.5; cursor: not-allowed; }}
  .warn {{ padding: 8px 10px; border: 1px solid #b45309; border-radius: 8px; color: #92400e; background: #fffbeb; font-size: 12px; }}
  .key-box {{ margin-top: 14px; padding: 12px; border: 1px solid #15803d; border-radius: 8px; background: #f0fdf4; display: none; }}
  .key-box code {{ display: block; word-break: break-all; font-size: 14px; font-weight: 700; margin: 6px 0; color: #14532d; }}
  #msg {{ margin-top: 10px; font-size: 12px; color: #b91c1c; }}
  @media (prefers-color-scheme: dark) {{
    body {{ background: #0f172a; color: #f1f5f9; }}
    .card {{ background: #111827; border-color: #334155; }}
    p, ul {{ color: #cbd5e1; }}
    input, select {{ background: #0f172a; color: #f1f5f9; border-color: #475569; }}
    button {{ background: #f1f5f9; color: #0f172a; border-color: #f1f5f9; }}
  }}
</style>
</head>
<body>
<main class="card">
  <h1>Browser Assistant Pro</h1>
  <p>Unlock full features with UPI, cards, or netbanking via Razorpay. Your license key appears immediately after payment verification.</p>
  <ul>
    <li>Free tier: {free_daily_text_limit()} Text Scans / day</li>
    <li>Pro tier: Vision Scan, Coding Solutions, Reflective Journal &amp; Agentic V3 ({pro_daily_limit()} calls/day safety cap)</li>
  </ul>
  {notice}
  <label for="plan">Select plan</label>
  <select id="plan">{options_html}</select>
  <label for="email">Email (for receipt / recovery)</label>
  <input id="email" type="email" placeholder="you@example.com" autocomplete="email">
  <button id="pay-btn" type="button" {"disabled" if not configured else ""}>Pay with Razorpay</button>
  <div id="msg" role="alert"></div>
  <section id="key-box" class="key-box" aria-live="polite">
    <strong>Payment verified! Save your Pro license key:</strong>
    <code id="license-out"></code>
    <button id="copy-btn" type="button">Copy license key</button>
    <p style="margin-top:8px;margin-bottom:0">Paste this key into the Browser Assistant popup → Plan &amp; Limits → Activate.</p>
  </section>
</main>
<script src="https://checkout.razorpay.com/v1/checkout.js"></script>
<script>
const payBtn = document.getElementById('pay-btn');
const msg = document.getElementById('msg');
const keyBox = document.getElementById('key-box');
const licenseOut = document.getElementById('license-out');
document.getElementById('copy-btn').addEventListener('click', async () => {{
  try {{ await navigator.clipboard.writeText(licenseOut.textContent); msg.style.color = '#15803d'; msg.textContent = 'License key copied!'; }}
  catch {{ msg.textContent = 'Select and copy the license key manually.'; }}
}});
payBtn.addEventListener('click', async () => {{
  msg.style.color = '#b91c1c'; msg.textContent = ''; payBtn.disabled = true;
  try {{
    const email = document.getElementById('email').value.trim();
    const plan_id = document.getElementById('plan').value;
    const orderRes = await fetch('/billing/order', {{
      method: 'POST', headers: {{ 'Content-Type': 'application/json' }},
      body: JSON.stringify({{ plan_id, email }}),
    }});
    const order = await orderRes.json();
    if (!orderRes.ok) throw new Error(order?.detail?.message || order?.detail || 'Could not create order.');
    if (typeof Razorpay !== 'function') throw new Error('Razorpay Checkout script failed to load.');
    const rzp = new Razorpay({{
      key: order.key_id,
      amount: order.amount_paise,
      currency: order.currency,
      name: 'Browser Assistant',
      description: order.plan_label,
      order_id: order.order_id,
      prefill: email ? {{ email }} : {{}},
      handler: async (resp) => {{
        const verifyRes = await fetch('/billing/verify', {{
          method: 'POST', headers: {{ 'Content-Type': 'application/json' }},
          body: JSON.stringify({{
            razorpay_order_id: resp.razorpay_order_id,
            razorpay_payment_id: resp.razorpay_payment_id,
            razorpay_signature: resp.razorpay_signature,
            email,
          }}),
        }});
        const result = await verifyRes.json();
        if (!verifyRes.ok) {{ msg.textContent = result?.detail?.message || 'Verification failed.'; payBtn.disabled = false; return; }}
        licenseOut.textContent = result.license_key || ('Issued (' + (result.key_prefix || 'check receipt') + ')');
        keyBox.style.display = 'block';
        payBtn.disabled = false;
      }},
      modal: {{ ondismiss: () => {{ payBtn.disabled = false; }} }},
    }});
    rzp.open();
  }} catch (err) {{
    msg.textContent = err.message || 'Payment could not start.';
    payBtn.disabled = false;
  }}
}});
</script>
</body>
</html>"""


def create_billing_router(store: BillingStore | None = None) -> APIRouter:
    router = APIRouter(prefix="/billing", tags=["billing"])
    billing = store or get_billing_store()

    @router.get("/status")
    async def billing_status(request: Request):
        return build_status_snapshot(request, billing)

    @router.post("/activate")
    async def billing_activate(body: ActivateLicenseRequest, request: Request):
        valid, lic, lic_status = billing.validate_license(body.license_key)
        if not valid or lic is None:
            raise HTTPException(
                status_code=403,
                detail={
                    "code": f"license_{lic_status}",
                    "message": {
                        "expired": "This license key has expired. Renew via Razorpay to continue Pro access.",
                        "revoked": "This license key has been revoked.",
                    }.get(lic_status, "Invalid license key. Check the key and try again."),
                },
            )
        return build_status_snapshot(request, billing, raw_key_override=body.license_key)

    @router.get("/checkout", response_class=HTMLResponse)
    async def billing_checkout():
        return HTMLResponse(_render_checkout_html(configured_plans(), razorpay_configured(), licensing_enabled()))

    @router.post("/order")
    async def billing_create_order(body: CreateOrderRequest):
        if not razorpay_configured():
            raise HTTPException(
                status_code=503,
                detail={"code": "razorpay_not_configured", "message": "Razorpay keys are not configured on this backend."},
            )
        plans = configured_plans()
        plan = plans.get(body.plan_id)
        if not plan:
            raise HTTPException(status_code=422, detail={"code": "invalid_plan", "message": f"Unknown plan: {body.plan_id}"})
        receipt = f"ba_{secrets.token_hex(6)}"
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.post(
                RAZORPAY_ORDERS_URL,
                auth=(razorpay_key_id(), razorpay_key_secret()),
                json={
                    "amount": int(plan["amount_paise"]),
                    "currency": plan["currency"],
                    "receipt": receipt,
                    "notes": {"plan_id": plan["id"], "email": (body.email or "").strip()[:120]},
                },
            )
        if resp.status_code >= 400:
            raise HTTPException(
                status_code=502,
                detail={"code": "razorpay_order_failed", "message": f"Razorpay order creation failed (HTTP {resp.status_code})."},
            )
        order_data = resp.json()
        order_id = str(order_data.get("id") or "")
        if not order_id:
            raise HTTPException(status_code=502, detail={"code": "razorpay_order_invalid", "message": "Razorpay did not return an order ID."})
        billing.create_order_record(order_id, body.email, plan)
        return {
            "order_id": order_id,
            "key_id": razorpay_key_id(),
            "amount_paise": int(plan["amount_paise"]),
            "currency": plan["currency"],
            "plan_id": plan["id"],
            "plan_label": plan["label"],
        }

    @router.post("/verify")
    async def billing_verify_payment(body: VerifyPaymentRequest):
        secret = razorpay_key_secret()
        if not secret:
            raise HTTPException(status_code=503, detail={"code": "razorpay_not_configured", "message": "Razorpay secret is not configured."})
        if not verify_razorpay_payment_signature(
            body.razorpay_order_id,
            body.razorpay_payment_id,
            body.razorpay_signature,
            secret,
        ):
            raise HTTPException(status_code=400, detail={"code": "invalid_signature", "message": "Razorpay payment signature verification failed."})
        order = billing.get_order_record(body.razorpay_order_id)
        if not order:
            raise HTTPException(status_code=404, detail={"code": "order_not_found", "message": "Order record not found."})
        newly_issued, raw_key, meta = billing.fulfill_paid_order(body.razorpay_order_id, body.razorpay_payment_id, body.email)
        if not newly_issued:
            if meta:
                return {"ok": True, "already_issued": True, "key_prefix": meta["key_prefix"], "expires_at": meta["expires_at"]}
            raise HTTPException(status_code=409, detail={"code": "order_already_processed", "message": "Payment was already processed."})
        return {"ok": True, "already_issued": False, "license_key": raw_key, **(meta or {})}

    @router.post("/webhook")
    async def billing_webhook(request: Request):
        secret = razorpay_webhook_secret()
        if not secret:
            raise HTTPException(status_code=503, detail={"code": "webhook_not_configured", "message": "RAZORPAY_WEBHOOK_SECRET is not configured."})
        raw_body = await request.body()
        sig = request.headers.get("x-razorpay-signature") or ""
        if not verify_razorpay_webhook_signature(raw_body, sig, secret):
            raise HTTPException(status_code=400, detail={"code": "invalid_webhook_signature", "message": "Invalid Razorpay webhook signature."})
        import json as _json
        try:
            event = _json.loads(raw_body.decode("utf-8"))
        except Exception as exc:
            raise HTTPException(status_code=400, detail={"code": "invalid_json", "message": "Malformed webhook JSON."}) from exc
        event_name = str(event.get("event") or "")
        payment_entity = ((event.get("payload") or {}).get("payment") or {}).get("entity") or {}
        order_id = str(payment_entity.get("order_id") or "")
        payment_id = str(payment_entity.get("id") or "")
        email = str(payment_entity.get("email") or "")
        if event_name in {"payment.captured", "order.paid"} and order_id and payment_id:
            billing.fulfill_paid_order(order_id, payment_id, email)
            return {"ok": True, "event": event_name}
        if event_name in {"payment.refunded", "refund.processed", "subscription.cancelled", "subscription.halted"}:
            revoked = billing.revoke_license(razorpay_payment_id=payment_id, razorpay_order_id=order_id)
            return {"ok": True, "event": event_name, "revoked": revoked}
        return {"ok": True, "ignored": event_name}

    @router.post("/admin/issue")
    async def billing_admin_issue(body: AdminIssueRequest, request: Request):
        _require_admin(request)
        raw_key, meta = billing.issue_license(email=body.email, days=body.days, daily_limit=body.daily_limit)
        return {"ok": True, "license_key": raw_key, **meta}

    @router.post("/admin/revoke")
    async def billing_admin_revoke(body: AdminRevokeRequest, request: Request):
        _require_admin(request)
        revoked = billing.revoke_license(
            key_prefix=body.key_prefix,
            raw_key=body.license_key,
            razorpay_payment_id=body.razorpay_payment_id,
            razorpay_order_id=body.razorpay_order_id,
        )
        return {"ok": True, "revoked": revoked}

    return router
