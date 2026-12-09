"""Isolated SQLite storage for Smart ERP Monitoring & Mobile Reminders (erp_monitor.db)."""
from base64 import b64decode, b64encode
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import secrets
import sqlite3
import threading
from typing import Any
from urllib.parse import urlsplit
from urllib.request import Request as UrlRequest, urlopen

from local_security import configured_secrets, env_flag, sanitize_data


def _normalize_libsql_url(raw_url: str) -> str:
    text = str(raw_url or "").strip()
    if not text:
        return ""
    if text.startswith("libsql://"):
        text = "https://" + text[len("libsql://") :]
    from erp_extractor import validate_safe_outbound_url

    allow_local = env_flag("ERP_ALLOW_LOCAL_LIBSQL", False)
    return validate_safe_outbound_url(text, allow_loopback=allow_local).rstrip("/")


def _encode_hrana_arg(val: Any) -> dict[str, Any]:
    if val is None:
        return {"type": "null"}
    if isinstance(val, bool):
        return {"type": "integer", "value": "1" if val else "0"}
    if isinstance(val, int):
        return {"type": "integer", "value": str(val)}
    if isinstance(val, float):
        return {"type": "float", "value": val}
    if isinstance(val, (bytes, bytearray)):
        return {"type": "blob", "base64": b64encode(bytes(val)).decode("ascii")}
    return {"type": "text", "value": str(val)}


def _decode_hrana_cell(cell: Any) -> Any:
    if not isinstance(cell, dict):
        return cell
    ctype = cell.get("type")
    if ctype == "null" or ctype is None:
        return None
    if ctype == "integer":
        return int(cell["value"])
    if ctype == "float":
        return float(cell["value"])
    if ctype == "blob":
        return b64decode(cell["base64"])
    return cell.get("value")


class _LibsqlRow:
    def __init__(self, cols: tuple[str, ...], vals: tuple[Any, ...]):
        self._cols = cols
        self._vals = vals
        self._map = dict(zip(cols, vals))

    def keys(self) -> tuple[str, ...]:
        return self._cols

    def __getitem__(self, item: int | str) -> Any:
        if isinstance(item, int):
            return self._vals[item]
        return self._map[item]

    def __iter__(self):
        return iter(self._vals)


class _LibsqlCursor:
    def __init__(self, rows: list[_LibsqlRow], rowcount: int):
        self._rows = rows
        self.rowcount = rowcount

    def fetchone(self) -> _LibsqlRow | None:
        return self._rows[0] if self._rows else None

    def fetchall(self) -> list[_LibsqlRow]:
        return list(self._rows)


class _LibsqlConnection:
    """Minimal synchronous Hrana HTTP v2 /v2/pipeline wrapper for sqlite3-compatible Store calls."""

    def __init__(self, base_url: str, auth_token: str = "", *, timeout_seconds: float = 12.0):
        self._pipeline_url = f"{base_url.rstrip('/')}/v2/pipeline"
        self._auth_token = auth_token
        self._timeout = timeout_seconds
        self._baton: str | None = None

    def _post_pipeline(self, requests: list[dict[str, Any]]) -> dict[str, Any]:
        payload = json.dumps({"baton": self._baton, "requests": requests}).encode("utf-8")
        headers = {"Content-Type": "application/json"}
        if self._auth_token:
            headers["Authorization"] = f"Bearer {self._auth_token}"
        req = UrlRequest(self._pipeline_url, data=payload, headers=headers, method="POST")
        with urlopen(req, timeout=self._timeout) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        if data.get("baton"):
            self._baton = data["baton"]
        for item in data.get("results") or []:
            if item.get("type") == "error":
                msg = (item.get("error") or {}).get("message") or "libSQL execution failed"
                raise sqlite3.OperationalError(msg)
        return data

    def open_tx(self) -> None:
        self._post_pipeline([
            {"type": "execute", "stmt": {"sql": "PRAGMA foreign_keys=ON"}},
            {"type": "execute", "stmt": {"sql": "BEGIN IMMEDIATE"}},
        ])

    def execute(self, sql: str, params: tuple[Any, ...] | list[Any] = ()) -> _LibsqlCursor:
        stmt: dict[str, Any] = {"sql": sql}
        if params:
            stmt["args"] = [_encode_hrana_arg(p) for p in params]
        data = self._post_pipeline([{"type": "execute", "stmt": stmt}])
        res_block = ((data.get("results") or [{}])[0].get("response") or {}).get("result") or {}
        cols = tuple(str(c.get("name", "")) for c in (res_block.get("cols") or []))
        parsed_rows = [
            _LibsqlRow(cols, tuple(_decode_hrana_cell(cell) for cell in raw_row))
            for raw_row in (res_block.get("rows") or [])
        ]
        affected = int(res_block.get("affected_row_count") or 0)
        return _LibsqlCursor(parsed_rows, affected)

    def commit_and_close(self) -> None:
        try:
            if self._baton:
                self._post_pipeline([{"type": "execute", "stmt": {"sql": "COMMIT"}}, {"type": "close"}])
        finally:
            self._baton = None

    def rollback_and_close(self) -> None:
        try:
            if self._baton:
                self._post_pipeline([{"type": "execute", "stmt": {"sql": "ROLLBACK"}}, {"type": "close"}])
        except Exception:
            pass
        finally:
            self._baton = None


def resolve_erp_db_path(custom_path: str | Path | None = None) -> Path:
    if custom_path is not None:
        return Path(custom_path)
    env_path = os.getenv("ERP_MONITOR_DB_PATH", "").strip()
    if env_path:
        return Path(env_path)
    return Path(__file__).with_name("erp_monitor.db")


def strip_sensitive_url(raw_url: str) -> tuple[str, str]:
    """Return (origin, clean_url_without_query_or_fragment); reject invalid/credential URLs."""
    parsed = urlsplit(str(raw_url or "").strip())
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ValueError("ERP URL must use http:// or https:// with a valid hostname.")
    if parsed.username or parsed.password:
        raise ValueError("ERP URLs containing embedded credentials are forbidden.")
    origin = f"{parsed.scheme}://{parsed.netloc}".lower()
    path = parsed.path or "/"
    return origin, f"{origin}{path}"


def hash_secret_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def _utc_iso(dt: datetime | None = None) -> str:
    current = dt or datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    return current.astimezone(timezone.utc).isoformat()


class ErpMonitorStore:
    """Dedicated SQLite / Turso libSQL HTTPS store for ERP submission tracking and mobile pairing."""

    def __init__(
        self,
        db_path: str | Path | None = None,
        *,
        libsql_url: str | None = None,
        libsql_token: str | None = None,
    ):
        self._explicit_db_path = Path(db_path) if db_path is not None else None
        self._explicit_libsql_url = libsql_url
        self._explicit_libsql_token = libsql_token
        self._init_lock = threading.Lock()
        self._initialized_target: str | None = None

    @property
    def db_path(self) -> Path:
        return resolve_erp_db_path(self._explicit_db_path)

    @property
    def libsql_url(self) -> str:
        raw = self._explicit_libsql_url if self._explicit_libsql_url is not None else os.getenv("ERP_LIBSQL_URL", "")
        return _normalize_libsql_url(raw) if raw.strip() else ""

    @property
    def libsql_token(self) -> str:
        raw = self._explicit_libsql_token if self._explicit_libsql_token is not None else os.getenv("ERP_LIBSQL_AUTH_TOKEN", "")
        return str(raw or "").strip()

    @property
    def storage_mode(self) -> str:
        return "libsql_https" if self.libsql_url else "sqlite_local"

    @contextmanager
    def _connect(self):
        remote_url = self.libsql_url
        if remote_url:
            conn = _LibsqlConnection(remote_url, self.libsql_token)
            conn.open_tx()
            try:
                yield conn
            except Exception:
                conn.rollback_and_close()
                raise
            else:
                conn.commit_and_close()
            return
        path = self.db_path
        path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(path, timeout=5.0)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA foreign_keys=ON")
            with conn:
                yield conn
        finally:
            conn.close()

    @staticmethod
    def _clean(value: Any) -> Any:
        return sanitize_data(value, configured_secrets())

    def initialize(self) -> None:
        target = self.libsql_url or str(self.db_path.resolve())
        if self._initialized_target == target:
            return
        with self._init_lock:
            if self._initialized_target == target:
                return
            is_remote = bool(self.libsql_url)
            with self._connect() as conn:
                if not is_remote:
                    conn.execute("PRAGMA journal_mode=WAL")
                conn.execute(
                    """CREATE TABLE IF NOT EXISTS erp_submissions (
                    id TEXT PRIMARY KEY,
                    origin TEXT NOT NULL,
                    assignment_key TEXT NOT NULL,
                    title TEXT NOT NULL,
                    subject TEXT NOT NULL DEFAULT '',
                    due_at TEXT,
                    raw_deadline_text TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL CHECK(status IN ('PENDING', 'SUBMITTED', 'OVERDUE', 'UNKNOWN')),
                    source TEXT NOT NULL,
                    page_url TEXT NOT NULL,
                    details_json TEXT NOT NULL DEFAULT '{}',
                    first_seen_at TEXT NOT NULL,
                    last_seen_at TEXT NOT NULL,
                    completed_at TEXT,
                    updated_at TEXT NOT NULL,
                    UNIQUE(origin, assignment_key)
                )"""
                )
                conn.execute(
                    """CREATE TABLE IF NOT EXISTS erp_notifications (
                    id TEXT PRIMARY KEY,
                    dedupe_key TEXT UNIQUE,
                    submission_id TEXT,
                    notif_type TEXT NOT NULL,
                    title TEXT NOT NULL,
                    body TEXT NOT NULL,
                    due_at TEXT,
                    status TEXT NOT NULL CHECK(status IN ('SCHEDULED', 'PENDING_DELIVERY', 'DELIVERED', 'CANCELLED', 'FAILED')),
                    channel TEXT NOT NULL DEFAULT 'all',
                    scheduled_for TEXT NOT NULL,
                    delivered_at TEXT,
                    delivery_detail TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    FOREIGN KEY(submission_id) REFERENCES erp_submissions(id) ON DELETE CASCADE
                )"""
                )
                conn.execute(
                    "CREATE INDEX IF NOT EXISTS idx_erp_notif_status ON erp_notifications(status, scheduled_for)"
                )
                sub_sql_row = conn.execute(
                    "SELECT sql FROM sqlite_master WHERE type='table' AND name='erp_submissions'"
                ).fetchone()
                sub_sql = str(sub_sql_row[0] or "") if sub_sql_row else ""
                if sub_sql and "'UNKNOWN'" not in sub_sql:
                    conn.execute(
                        """CREATE TABLE erp_submissions_v2 (
                        id TEXT PRIMARY KEY,
                        origin TEXT NOT NULL,
                        assignment_key TEXT NOT NULL,
                        title TEXT NOT NULL,
                        subject TEXT NOT NULL DEFAULT '',
                        due_at TEXT,
                        raw_deadline_text TEXT NOT NULL DEFAULT '',
                        status TEXT NOT NULL CHECK(status IN ('PENDING', 'SUBMITTED', 'OVERDUE', 'UNKNOWN')),
                        source TEXT NOT NULL,
                        page_url TEXT NOT NULL,
                        details_json TEXT NOT NULL DEFAULT '{}',
                        first_seen_at TEXT NOT NULL,
                        last_seen_at TEXT NOT NULL,
                        completed_at TEXT,
                        updated_at TEXT NOT NULL,
                        UNIQUE(origin, assignment_key)
                    )"""
                    )
                    conn.execute(
                        """INSERT INTO erp_submissions_v2
                        (id, origin, assignment_key, title, subject, due_at, raw_deadline_text,
                         status, source, page_url, details_json, first_seen_at, last_seen_at, completed_at, updated_at)
                        SELECT id, origin, assignment_key, title, subject, due_at, raw_deadline_text,
                               status, source, page_url, details_json, first_seen_at, last_seen_at, completed_at, updated_at
                        FROM erp_submissions"""
                    )
                    conn.execute("DROP TABLE IF EXISTS erp_notifications_tmp")
                    conn.execute("CREATE TABLE erp_notifications_tmp AS SELECT * FROM erp_notifications")
                    conn.execute("DROP TABLE erp_notifications")
                    conn.execute("DROP TABLE erp_submissions")
                    conn.execute("ALTER TABLE erp_submissions_v2 RENAME TO erp_submissions")
                    conn.execute(
                        """CREATE TABLE erp_notifications (
                        id TEXT PRIMARY KEY,
                        dedupe_key TEXT UNIQUE,
                        submission_id TEXT,
                        notif_type TEXT NOT NULL,
                        title TEXT NOT NULL,
                        body TEXT NOT NULL,
                        due_at TEXT,
                        status TEXT NOT NULL CHECK(status IN ('SCHEDULED', 'PENDING_DELIVERY', 'DELIVERED', 'CANCELLED', 'FAILED')),
                        channel TEXT NOT NULL DEFAULT 'all',
                        scheduled_for TEXT NOT NULL,
                        delivered_at TEXT,
                        delivery_detail TEXT NOT NULL DEFAULT '',
                        created_at TEXT NOT NULL,
                        FOREIGN KEY(submission_id) REFERENCES erp_submissions(id) ON DELETE CASCADE
                    )"""
                    )
                    conn.execute(
                        """INSERT INTO erp_notifications
                        (id, dedupe_key, submission_id, notif_type, title, body, due_at, status,
                         channel, scheduled_for, delivered_at, delivery_detail, created_at)
                        SELECT id, dedupe_key, submission_id, notif_type, title, body, due_at, status,
                               channel, scheduled_for, delivered_at, delivery_detail, created_at
                        FROM erp_notifications_tmp"""
                    )
                    conn.execute("DROP TABLE erp_notifications_tmp")
                    conn.execute(
                        "CREATE INDEX IF NOT EXISTS idx_erp_notif_status ON erp_notifications(status, scheduled_for)"
                    )
                conn.execute(
                    """CREATE TABLE IF NOT EXISTS mobile_pairing_sessions (
                    id TEXT PRIMARY KEY,
                    nonce_hash TEXT NOT NULL UNIQUE,
                    device_hint TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    expires_at TEXT NOT NULL,
                    consumed_at TEXT
                )"""
                )
                conn.execute(
                    """CREATE TABLE IF NOT EXISTS mobile_devices (
                    id TEXT PRIMARY KEY,
                    device_name TEXT NOT NULL,
                    device_token_hash TEXT NOT NULL UNIQUE,
                    channel TEXT NOT NULL CHECK(channel IN ('pwa_inbox', 'http_push', 'web_push')),
                    push_endpoint TEXT NOT NULL DEFAULT '',
                    push_subscription_json TEXT NOT NULL DEFAULT '',
                    connected INTEGER NOT NULL DEFAULT 1,
                    paired_at TEXT NOT NULL,
                    last_seen_at TEXT,
                    last_test_at TEXT,
                    disconnected_at TEXT
                )"""
                )
                cols = {row[1] for row in conn.execute("PRAGMA table_info(mobile_devices)").fetchall()}
                if "push_subscription_json" not in cols:
                    conn.execute("ALTER TABLE mobile_devices RENAME TO mobile_devices_old")
                    conn.execute(
                        """CREATE TABLE mobile_devices (
                        id TEXT PRIMARY KEY,
                        device_name TEXT NOT NULL,
                        device_token_hash TEXT NOT NULL UNIQUE,
                        channel TEXT NOT NULL CHECK(channel IN ('pwa_inbox', 'http_push', 'web_push')),
                        push_endpoint TEXT NOT NULL DEFAULT '',
                        push_subscription_json TEXT NOT NULL DEFAULT '',
                        connected INTEGER NOT NULL DEFAULT 1,
                        paired_at TEXT NOT NULL,
                        last_seen_at TEXT,
                        last_test_at TEXT,
                        disconnected_at TEXT
                    )"""
                    )
                    conn.execute(
                        """INSERT INTO mobile_devices
                       (id, device_name, device_token_hash, channel, push_endpoint, connected, paired_at, last_seen_at, last_test_at, disconnected_at)
                       SELECT id, device_name, device_token_hash, channel, push_endpoint, connected, paired_at, last_seen_at, last_test_at, disconnected_at
                       FROM mobile_devices_old"""
                    )
                    conn.execute("DROP TABLE mobile_devices_old")
                conn.execute(
                    """CREATE TABLE IF NOT EXISTS mobile_preferences (
                    id INTEGER PRIMARY KEY CHECK(id = 1),
                    lead_hours_json TEXT NOT NULL DEFAULT '[24, 6, 1]',
                    daily_summary_enabled INTEGER NOT NULL DEFAULT 1,
                    daily_summary_hour_utc INTEGER NOT NULL DEFAULT 3,
                    quiet_start_hour INTEGER NOT NULL DEFAULT 23,
                    quiet_end_hour INTEGER NOT NULL DEFAULT 7,
                    notify_new_assignments INTEGER NOT NULL DEFAULT 1,
                    notify_deadline_changes INTEGER NOT NULL DEFAULT 1,
                    notify_daily_summary INTEGER NOT NULL DEFAULT 1,
                    updated_at TEXT NOT NULL
                )"""
                )
                conn.execute(
                    """CREATE TABLE IF NOT EXISTS erp_sync_runs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    source TEXT NOT NULL,
                    origin TEXT NOT NULL,
                    status TEXT NOT NULL,
                    discovered_count INTEGER NOT NULL DEFAULT 0,
                    new_count INTEGER NOT NULL DEFAULT 0,
                    changed_count INTEGER NOT NULL DEFAULT 0,
                    completed_count INTEGER NOT NULL DEFAULT 0,
                    error TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL
                )"""
                )
                conn.execute(
                    """CREATE TABLE IF NOT EXISTS erp_system_kv (
                    k TEXT PRIMARY KEY,
                    value_json TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )"""
                )
                conn.execute(
                    """CREATE TABLE IF NOT EXISTS erp_scheduler_locks (
                    lock_name TEXT PRIMARY KEY,
                    owner_id TEXT NOT NULL,
                    acquired_at TEXT NOT NULL,
                    expires_at TEXT NOT NULL
                )"""
                )
            self._initialized_target = target

    def get_kv(self, key: str) -> Any | None:
        self.initialize()
        with self._connect() as conn:
            row = conn.execute("SELECT value_json FROM erp_system_kv WHERE k = ?", (key[:128],)).fetchone()
        if row is None:
            return None
        try:
            return json.loads(row["value_json"])
        except ValueError:
            return None

    def set_kv(self, key: str, value: Any) -> None:
        self.initialize()
        now = _utc_iso()
        serialized = json.dumps(value)
        with self._connect() as conn:
            conn.execute(
                """INSERT INTO erp_system_kv (k, value_json, updated_at)
                   VALUES (?, ?, ?)
                   ON CONFLICT(k) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at""",
                (key[:128], serialized, now),
            )

    def acquire_scheduler_lock(
        self,
        lock_name: str,
        *,
        ttl_seconds: int = 90,
        now: datetime | None = None,
    ) -> str | None:
        self.initialize()
        ts = now or datetime.now(timezone.utc)
        owner_id = secrets.token_hex(12)
        acquired = _utc_iso(ts)
        expires = _utc_iso(ts + timedelta(seconds=max(10, min(600, int(ttl_seconds)))))
        with self._connect() as conn:
            cur = conn.execute(
                """INSERT INTO erp_scheduler_locks (lock_name, owner_id, acquired_at, expires_at)
                   VALUES (?, ?, ?, ?)
                   ON CONFLICT(lock_name) DO UPDATE SET
                       owner_id = excluded.owner_id,
                       acquired_at = excluded.acquired_at,
                       expires_at = excluded.expires_at
                   WHERE erp_scheduler_locks.expires_at <= excluded.acquired_at""",
                (lock_name[:64], owner_id, acquired, expires),
            )
            if cur.rowcount == 0:
                return None
            row = conn.execute(
                "SELECT owner_id FROM erp_scheduler_locks WHERE lock_name = ?",
                (lock_name[:64],),
            ).fetchone()
            return owner_id if (row is not None and row["owner_id"] == owner_id) else None

    def release_scheduler_lock(self, lock_name: str, owner_id: str) -> None:
        if not owner_id:
            return
        self.initialize()
        with self._connect() as conn:
            conn.execute(
                "DELETE FROM erp_scheduler_locks WHERE lock_name = ? AND owner_id = ?",
                (lock_name[:64], owner_id),
            )

    def get_preferences(self) -> dict[str, Any]:
        self.initialize()
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM mobile_preferences WHERE id = 1").fetchone()
            if row is None:
                now = _utc_iso()
                conn.execute(
                    """INSERT OR IGNORE INTO mobile_preferences (id, updated_at) VALUES (1, ?)""",
                    (now,),
                )
                row = conn.execute("SELECT * FROM mobile_preferences WHERE id = 1").fetchone()
        return {
            "lead_hours": json.loads(row["lead_hours_json"]),
            "daily_summary_enabled": bool(row["daily_summary_enabled"]),
            "daily_summary_hour_utc": int(row["daily_summary_hour_utc"]),
            "quiet_start_hour": int(row["quiet_start_hour"]),
            "quiet_end_hour": int(row["quiet_end_hour"]),
            "notify_new_assignments": bool(row["notify_new_assignments"]),
            "notify_deadline_changes": bool(row["notify_deadline_changes"]),
            "notify_daily_summary": bool(row["notify_daily_summary"]),
            "updated_at": row["updated_at"],
        }

    def update_preferences(self, updates: dict[str, Any]) -> dict[str, Any]:
        current = self.get_preferences()
        lead_hours = updates.get("lead_hours", current["lead_hours"])
        clean_hours = sorted({int(h) for h in lead_hours if 1 <= int(h) <= 168}, reverse=True) or [24, 6, 1]
        daily_enabled = int(bool(updates.get("daily_summary_enabled", current["daily_summary_enabled"])))
        daily_hour = max(0, min(23, int(updates.get("daily_summary_hour_utc", current["daily_summary_hour_utc"]))))
        quiet_start = max(0, min(23, int(updates.get("quiet_start_hour", current["quiet_start_hour"]))))
        quiet_end = max(0, min(23, int(updates.get("quiet_end_hour", current["quiet_end_hour"]))))
        notify_new = int(bool(updates.get("notify_new_assignments", current["notify_new_assignments"])))
        notify_changed = int(bool(updates.get("notify_deadline_changes", current["notify_deadline_changes"])))
        notify_daily = int(bool(updates.get("notify_daily_summary", current["notify_daily_summary"])))
        now = _utc_iso()
        with self._connect() as conn:
            conn.execute(
                """UPDATE mobile_preferences
                   SET lead_hours_json = ?, daily_summary_enabled = ?, daily_summary_hour_utc = ?,
                       quiet_start_hour = ?, quiet_end_hour = ?, notify_new_assignments = ?,
                       notify_deadline_changes = ?, notify_daily_summary = ?, updated_at = ?
                   WHERE id = 1""",
                (
                    json.dumps(clean_hours),
                    daily_enabled,
                    daily_hour,
                    quiet_start,
                    quiet_end,
                    notify_new,
                    notify_changed,
                    notify_daily,
                    now,
                ),
            )
        return self.get_preferences()

    def create_pairing_session(self, *, device_hint: str = "", ttl_seconds: int = 600, now: datetime | None = None) -> dict[str, Any]:
        self.initialize()
        ts = now or datetime.now(timezone.utc)
        expires = ts + timedelta(seconds=max(60, min(1800, int(ttl_seconds))))
        pairing_id = secrets.token_hex(8)
        raw_code = secrets.token_urlsafe(18)
        with self._connect() as conn:
            conn.execute(
                """INSERT INTO mobile_pairing_sessions (id, nonce_hash, device_hint, created_at, expires_at)
                   VALUES (?, ?, ?, ?, ?)""",
                (pairing_id, hash_secret_token(raw_code), str(device_hint or "")[:80], _utc_iso(ts), _utc_iso(expires)),
            )
        return {
            "pairing_id": pairing_id,
            "code": raw_code,
            "expires_at": _utc_iso(expires),
        }

    def redeem_pairing_session(
        self,
        *,
        pairing_id: str,
        code: str,
        device_name: str,
        channel: str = "pwa_inbox",
        push_endpoint: str = "",
        push_subscription: dict[str, Any] | None = None,
        now: datetime | None = None,
    ) -> dict[str, Any] | None:
        self.initialize()
        ts = now or datetime.now(timezone.utc)
        clean_channel = channel if channel in {"pwa_inbox", "http_push", "web_push"} else "pwa_inbox"
        sub_json = json.dumps(self._clean(push_subscription)) if push_subscription else ""
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM mobile_pairing_sessions WHERE id = ?",
                (pairing_id,),
            ).fetchone()
            if row is None or row["consumed_at"] is not None:
                return None
            exp = datetime.fromisoformat(row["expires_at"])
            if ts > exp:
                return None
            if not secrets.compare_digest(row["nonce_hash"], hash_secret_token(code)):
                return None
            conn.execute(
                "UPDATE mobile_pairing_sessions SET consumed_at = ? WHERE id = ?",
                (_utc_iso(ts), pairing_id),
            )
            device_id = secrets.token_hex(8)
            raw_device_token = secrets.token_urlsafe(24)
            conn.execute(
                """INSERT INTO mobile_devices
                   (id, device_name, device_token_hash, channel, push_endpoint, push_subscription_json, connected, paired_at, last_seen_at)
                   VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)""",
                (
                    device_id,
                    str(device_name or "Mobile Device")[:80],
                    hash_secret_token(raw_device_token),
                    clean_channel,
                    str(push_endpoint or "")[:512],
                    sub_json,
                    _utc_iso(ts),
                    _utc_iso(ts),
                ),
            )
        return {
            "device_id": device_id,
            "device_name": str(device_name or "Mobile Device")[:80],
            "channel": clean_channel,
            "supports_background_push": clean_channel in {"web_push", "http_push"},
            "device_token": raw_device_token,
            "paired_at": _utc_iso(ts),
        }

    def authenticate_device_token(self, raw_token: str) -> dict[str, Any] | None:
        self.initialize()
        if not raw_token:
            return None
        digest = hash_secret_token(raw_token)
        now = _utc_iso()
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM mobile_devices WHERE device_token_hash = ? AND connected = 1",
                (digest,),
            ).fetchone()
            if row is None:
                return None
            conn.execute("UPDATE mobile_devices SET last_seen_at = ? WHERE id = ?", (now, row["id"]))
        return self._device_row_to_dict(row)

    @staticmethod
    def _device_row_to_dict(row: sqlite3.Row, *, include_subscription: bool = False) -> dict[str, Any]:
        sub_raw = row["push_subscription_json"] if "push_subscription_json" in row.keys() else ""
        sub_obj = {}
        if sub_raw:
            try:
                sub_obj = json.loads(sub_raw)
            except ValueError:
                sub_obj = {}
        channel = row["channel"]
        result = {
            "id": row["id"],
            "device_name": row["device_name"],
            "channel": channel,
            "supports_background_push": channel in {"web_push", "http_push"},
            "has_push_endpoint": bool(row["push_endpoint"] or sub_obj.get("endpoint")),
            "push_endpoint": row["push_endpoint"] if row["push_endpoint"] else "",
            "connected": bool(row["connected"]),
            "paired_at": row["paired_at"],
            "last_seen_at": row["last_seen_at"],
            "last_test_at": row["last_test_at"],
            "disconnected_at": row["disconnected_at"],
        }
        if include_subscription and sub_obj:
            result["push_subscription"] = sub_obj
        return result

    def update_device_push_channel(
        self,
        device_id: str,
        *,
        channel: str,
        push_endpoint: str = "",
        push_subscription: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        self.initialize()
        clean_channel = channel if channel in {"pwa_inbox", "http_push", "web_push"} else "pwa_inbox"
        sub_json = json.dumps(self._clean(push_subscription)) if push_subscription else ""
        with self._connect() as conn:
            conn.execute(
                """UPDATE mobile_devices
                   SET channel = ?, push_endpoint = ?, push_subscription_json = ?, last_seen_at = ?
                   WHERE id = ? AND connected = 1""",
                (clean_channel, str(push_endpoint or "")[:512], sub_json, _utc_iso(), device_id),
            )
            row = conn.execute("SELECT * FROM mobile_devices WHERE id = ?", (device_id,)).fetchone()
        return self._device_row_to_dict(row) if row else None

    def list_devices(self, *, active_only: bool = False, include_subscription: bool = False) -> list[dict[str, Any]]:
        self.initialize()
        sql = "SELECT * FROM mobile_devices " + ("WHERE connected = 1 " if active_only else "") + "ORDER BY paired_at DESC"
        with self._connect() as conn:
            rows = conn.execute(sql).fetchall()
        return [self._device_row_to_dict(r, include_subscription=include_subscription) for r in rows]

    def get_device(self, device_id: str, *, include_subscription: bool = False) -> dict[str, Any] | None:
        self.initialize()
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM mobile_devices WHERE id = ?", (device_id,)).fetchone()
        return self._device_row_to_dict(row, include_subscription=include_subscription) if row else None

    def mark_device_tested(self, device_id: str, now: datetime | None = None) -> None:
        self.initialize()
        with self._connect() as conn:
            conn.execute("UPDATE mobile_devices SET last_test_at = ? WHERE id = ?", (_utc_iso(now), device_id))

    def disconnect_device(self, device_id: str, now: datetime | None = None) -> bool:
        self.initialize()
        ts = _utc_iso(now)
        with self._connect() as conn:
            cur = conn.execute(
                """UPDATE mobile_devices
                   SET connected = 0, push_endpoint = '', push_subscription_json = '', disconnected_at = ?
                   WHERE id = ? AND connected = 1""",
                (ts, device_id),
            )
            return cur.rowcount > 0

    @staticmethod
    def _submission_row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "origin": row["origin"],
            "assignment_key": row["assignment_key"],
            "title": row["title"],
            "subject": row["subject"],
            "due_at": row["due_at"],
            "raw_deadline_text": row["raw_deadline_text"],
            "status": row["status"],
            "source": row["source"],
            "page_url": row["page_url"],
            "details": json.loads(row["details_json"]),
            "first_seen_at": row["first_seen_at"],
            "last_seen_at": row["last_seen_at"],
            "completed_at": row["completed_at"],
            "updated_at": row["updated_at"],
        }

    def list_submissions(self, *, status_filter: str | None = None, limit: int = 100) -> list[dict[str, Any]]:
        self.initialize()
        bounded = max(1, min(500, int(limit)))
        with self._connect() as conn:
            if status_filter:
                rows = conn.execute(
                    "SELECT * FROM erp_submissions WHERE status = ? ORDER BY COALESCE(due_at, '9999') ASC, updated_at DESC LIMIT ?",
                    (status_filter, bounded),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM erp_submissions ORDER BY CASE status WHEN 'OVERDUE' THEN 0 WHEN 'PENDING' THEN 1 WHEN 'UNKNOWN' THEN 2 ELSE 3 END, COALESCE(due_at, '9999') ASC LIMIT ?",
                    (bounded,),
                ).fetchall()
        return [self._submission_row_to_dict(r) for r in rows]

    def get_submission_by_key(self, origin: str, assignment_key: str) -> dict[str, Any] | None:
        self.initialize()
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM erp_submissions WHERE origin = ? AND assignment_key = ?",
                (origin, assignment_key),
            ).fetchone()
        return self._submission_row_to_dict(row) if row else None

    def upsert_submission(
        self,
        *,
        origin: str,
        assignment_key: str,
        title: str,
        subject: str,
        due_at: str | None,
        raw_deadline_text: str,
        status: str,
        source: str,
        page_url: str,
        details: dict[str, Any] | None = None,
        now: datetime | None = None,
    ) -> dict[str, Any]:
        self.initialize()
        ts = _utc_iso(now)
        clean_origin, clean_url = strip_sensitive_url(page_url or origin)
        safe_details = json.dumps(self._clean(details or {}), ensure_ascii=False)
        existing = self.get_submission_by_key(clean_origin, assignment_key)
        with self._connect() as conn:
            if existing is None:
                sub_id = secrets.token_hex(8)
                completed_at = ts if status == "SUBMITTED" else None
                conn.execute(
                    """INSERT INTO erp_submissions
                       (id, origin, assignment_key, title, subject, due_at, raw_deadline_text,
                        status, source, page_url, details_json, first_seen_at, last_seen_at, completed_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        sub_id,
                        clean_origin,
                        assignment_key,
                        title[:300],
                        subject[:200],
                        due_at,
                        raw_deadline_text[:120],
                        status,
                        source,
                        clean_url,
                        safe_details,
                        ts,
                        ts,
                        completed_at,
                        ts,
                    ),
                )
            else:
                sub_id = existing["id"]
                completed_at = ts if status == "SUBMITTED" and not existing["completed_at"] else existing["completed_at"]
                if status != "SUBMITTED":
                    completed_at = None
                conn.execute(
                    """UPDATE erp_submissions
                       SET title = ?, subject = ?, due_at = ?, raw_deadline_text = ?, status = ?,
                           source = ?, page_url = ?, details_json = ?, last_seen_at = ?,
                           completed_at = ?, updated_at = ?
                       WHERE id = ?""",
                    (
                        title[:300],
                        subject[:200],
                        due_at,
                        raw_deadline_text[:120],
                        status,
                        source,
                        clean_url,
                        safe_details,
                        ts,
                        completed_at,
                        ts,
                        sub_id,
                    ),
                )
            row = conn.execute("SELECT * FROM erp_submissions WHERE id = ?", (sub_id,)).fetchone()
        return self._submission_row_to_dict(row)

    def queue_notification(
        self,
        *,
        notif_type: str,
        title: str,
        body: str,
        scheduled_for: datetime | str | None = None,
        submission_id: str | None = None,
        due_at: str | None = None,
        dedupe_key: str | None = None,
        status: str = "PENDING_DELIVERY",
        channel: str = "all",
        now: datetime | None = None,
    ) -> dict[str, Any] | None:
        self.initialize()
        ts = _utc_iso(now)
        sched = scheduled_for if isinstance(scheduled_for, str) else _utc_iso(scheduled_for or now)
        notif_id = secrets.token_hex(8)
        clean_title = str(self._clean(title))[:200]
        clean_body = str(self._clean(body))[:600]
        with self._connect() as conn:
            if dedupe_key:
                existing = conn.execute(
                    "SELECT * FROM erp_notifications WHERE dedupe_key = ?",
                    (dedupe_key,),
                ).fetchone()
                if existing is not None:
                    return None
            cur = conn.execute(
                """INSERT OR IGNORE INTO erp_notifications
                   (id, dedupe_key, submission_id, notif_type, title, body, due_at, status, channel, scheduled_for, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (notif_id, dedupe_key, submission_id, notif_type, clean_title, clean_body, due_at, status, channel, sched, ts),
            )
            if cur.rowcount == 0:
                return None
            row = conn.execute("SELECT * FROM erp_notifications WHERE id = ?", (notif_id,)).fetchone()
        return dict(row)

    def cancel_reminders_for_submission(self, submission_id: str, *, reason: str = "Verified submission completed") -> int:
        self.initialize()
        with self._connect() as conn:
            cur = conn.execute(
                """UPDATE erp_notifications
                   SET status = 'CANCELLED', delivery_detail = ?
                   WHERE submission_id = ?
                     AND status IN ('SCHEDULED', 'PENDING_DELIVERY')
                     AND (notif_type LIKE 'REMINDER_%' OR notif_type IN ('NEW_ASSIGNMENT', 'DEADLINE_CHANGED'))""",
                (reason[:200], submission_id),
            )
            return cur.rowcount

    def cancel_scheduled_lead_reminders(self, submission_id: str, *, reason: str = "Superseded by deadline change") -> int:
        self.initialize()
        with self._connect() as conn:
            cur = conn.execute(
                """UPDATE erp_notifications
                   SET status = 'CANCELLED', delivery_detail = ?
                   WHERE submission_id = ?
                     AND status IN ('SCHEDULED', 'PENDING_DELIVERY')
                     AND notif_type LIKE 'REMINDER_%'""",
                (reason[:200], submission_id),
            )
            return cur.rowcount

    def promote_due_scheduled(self, now: datetime | None = None) -> int:
        self.initialize()
        cutoff = _utc_iso(now)
        with self._connect() as conn:
            cur = conn.execute(
                """UPDATE erp_notifications
                   SET status = 'PENDING_DELIVERY'
                   WHERE status = 'SCHEDULED' AND scheduled_for <= ?""",
                (cutoff,),
            )
            return cur.rowcount

    def list_notifications(self, *, status: str | None = None, limit: int = 50) -> list[dict[str, Any]]:
        self.initialize()
        bounded = max(1, min(200, int(limit)))
        with self._connect() as conn:
            if status:
                rows = conn.execute(
                    "SELECT * FROM erp_notifications WHERE status = ? ORDER BY created_at DESC LIMIT ?",
                    (status, bounded),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM erp_notifications ORDER BY created_at DESC LIMIT ?",
                    (bounded,),
                ).fetchall()
        return [dict(r) for r in rows]

    def mark_notification_delivered(self, notif_id: str, *, status: str, detail: str, now: datetime | None = None) -> None:
        self.initialize()
        ts = _utc_iso(now)
        with self._connect() as conn:
            conn.execute(
                """UPDATE erp_notifications
                   SET status = ?, delivered_at = ?, delivery_detail = ?
                   WHERE id = ?""",
                (status, ts if status == "DELIVERED" else None, str(self._clean(detail))[:300], notif_id),
            )

    def record_sync_run(
        self,
        *,
        source: str,
        origin: str,
        status: str,
        discovered_count: int = 0,
        new_count: int = 0,
        changed_count: int = 0,
        completed_count: int = 0,
        error: str = "",
        now: datetime | None = None,
    ) -> None:
        self.initialize()
        with self._connect() as conn:
            conn.execute(
                """INSERT INTO erp_sync_runs
                   (source, origin, status, discovered_count, new_count, changed_count, completed_count, error, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    source,
                    origin[:256],
                    status,
                    discovered_count,
                    new_count,
                    changed_count,
                    completed_count,
                    str(self._clean(error))[:300],
                    _utc_iso(now),
                ),
            )

    def list_sync_runs(self, limit: int = 10) -> list[dict[str, Any]]:
        self.initialize()
        bounded = max(1, min(100, int(limit)))
        with self._connect() as conn:
            rows = conn.execute("SELECT * FROM erp_sync_runs ORDER BY id DESC LIMIT ?", (bounded,)).fetchall()
        return [dict(r) for r in rows]
