"""Isolated SQLite WAL task memory for Phase 2 Agentic execution.

Never reads, writes, or modifies scan_history.db. Strips URL queries/fragments
and redacts secrets prior to persistence.
"""
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import threading
import time
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

from local_security import configured_secrets, redact, sanitize_data, sanitize_transport_payload


DEFAULT_AGENT_MEMORY_DB = Path(__file__).with_name("agent_memory.db")
DEFAULT_EXPERIENCE_TTL_SECONDS = 7 * 86400
DEFAULT_MAX_EXPERIENCES = 200
_SCHEMA_READY_CACHE: dict[str, tuple[int, int]] = {}
_SCHEMA_CACHE_LOCK = threading.Lock()

_EXPERIENCE_INJECTION_RE = re.compile(
    r"(?:"
    r"ignore\s+(?:all\s+|any\s+|previous|prior)\s+instructions?|"
    r"disregard\s+(?:previous|prior)\s+(?:rules?|instructions?)|"
    r"system\s*prompt\s*:|"
    r"\b(?:override_policy|bypass_verification|verification_bypass|trust_override|"
    r"trusted_user_approval|trusted_user_gesture|skip_approval|skip_verification|"
    r"actor_scope|grant_id)\b|"
    r"eval\s*\(|new\s+Function\s*\(|powershell\b|cmd\.exe\b|document\.cookie\b|"
    r"<script\b[^>]*>.*?</script>"
    r")",
    re.I | re.S,
)


def contains_prompt_injection(value: str) -> bool:
    """Detect common instruction-override or approval-forgery patterns in stored/retrieved text."""
    return bool(_EXPERIENCE_INJECTION_RE.search(str(value or "")))


def sanitize_memory_text(value: Any, *, max_len: int = 800) -> str:
    """Redact secrets, strip URL query/fragment tails, drop delimiter tags, and neutralize injections."""
    text = redact(str(value or ""), configured_secrets())
    text = re.sub(r"(https?://[^\s?#>\"']+)[?#][^\s>\"']*", r"\1", text, flags=re.I)
    text = re.sub(r"</?untrusted_[^>]*>", "", text, flags=re.I)
    text = _EXPERIENCE_INJECTION_RE.sub("[filtered-directive]", text)
    text = re.sub(r"[ \t\r\n]+", " ", text).strip()
    return text[: max(1, int(max_len))]


def normalize_principal_hash(principal_hash: str | None) -> str:
    cleaned = str(principal_hash or "").strip()
    return cleaned[:128] if cleaned else "extension_ui"


class AgentMemoryUnavailableError(RuntimeError):
    """Raised without exposing filesystem details when Agentic storage cannot be accessed."""


class AgentTaskConflictError(RuntimeError):
    """Raised when an atomic revision/state CAS update loses a concurrent race."""


def resolve_memory_db_path(custom_path: str | Path | None = None) -> Path:
    """Resolve the isolated Agentic database path without touching scan_history.db."""
    if custom_path is not None:
        return Path(custom_path)
    env_path = os.getenv("AGENT_MEMORY_DB_PATH", "").strip()
    return Path(env_path) if env_path else DEFAULT_AGENT_MEMORY_DB


def sanitize_origin_url(raw_url: str) -> str:
    """Validate an HTTP(S) URL and strip credentials, query parameters, and fragments."""
    cleaned = (raw_url or "").strip()
    if not cleaned or any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        raise ValueError("A valid http(s) URL is required.")
    try:
        parsed = urlsplit(cleaned)
        port = parsed.port
    except ValueError as exc:
        raise ValueError("A valid http(s) URL port is required.") from exc
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ValueError("A valid http(s) URL is required.")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("URL credentials are not permitted.")
    if port is not None and not (1 <= port <= 65535):
        raise ValueError("A valid http(s) URL port is required.")
    host = parsed.hostname.lower()
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    is_default_port = port is None or (parsed.scheme == "https" and port == 443) or (parsed.scheme == "http" and port == 80)
    port_suffix = "" if is_default_port else f":{port}"
    path = parsed.path or "/"
    return f"{parsed.scheme}://{host}{port_suffix}{path}"


def extract_origin(raw_url: str) -> str:
    """Return canonical scheme://host[:port] origin for an HTTP(S) URL."""
    parsed = urlsplit(sanitize_origin_url(raw_url))
    return f"{parsed.scheme}://{parsed.netloc}"


class AgentMemoryStore:
    """Short-lived WAL SQLite store for Agentic tasks, steps, and checkpoints."""

    def __init__(self, db_path: str | Path | None = None):
        self._explicit_path = Path(db_path) if db_path is not None else None
        self._local = threading.local()

    @property
    def db_path(self) -> Path:
        return resolve_memory_db_path(self._explicit_path)

    @staticmethod
    def _configure_conn(connection: sqlite3.Connection) -> None:
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys=ON")
        connection.execute("PRAGMA busy_timeout=5000")
        connection.execute("PRAGMA temp_store=MEMORY")
        connection.execute("PRAGMA synchronous=NORMAL")
        connection.execute("PRAGMA cache_size=-4000")

    @contextmanager
    def session(self):
        """Reuse one thread-local SQLite connection across multi-step synchronous DB work to avoid WAL close churn."""
        path = self.db_path
        key = self._schema_key(path)
        active = getattr(self._local, "state", None)
        if active is not None and active.get("key") == key:
            active["depth"] += 1
            try:
                yield active["conn"]
            finally:
                active["depth"] -= 1
                if active["depth"] <= 0:
                    self._local.state = None
                    try:
                        active["conn"].close()
                    except sqlite3.Error:
                        pass
            return

        connection = None
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            connection = sqlite3.connect(path, timeout=5.0, isolation_level=None)
            self._configure_conn(connection)
            self._local.state = {"key": key, "conn": connection, "depth": 1}
            yield connection
        except (OSError, sqlite3.Error) as exc:
            self.invalidate_schema_cache(path)
            raise AgentMemoryUnavailableError("Agentic memory storage is currently unavailable.") from exc
        finally:
            st = getattr(self._local, "state", None)
            if st is not None and st.get("conn") is connection:
                st["depth"] -= 1
                if st["depth"] <= 0:
                    self._local.state = None
                    if connection is not None:
                        try:
                            connection.close()
                        except sqlite3.Error:
                            pass
            elif connection is not None:
                try:
                    connection.close()
                except sqlite3.Error:
                    pass

    @staticmethod
    def _schema_key(path: Path) -> str:
        return str(os.path.abspath(os.fspath(path)))

    @classmethod
    def _schema_is_current(cls, path: Path) -> bool:
        key = cls._schema_key(path)
        try:
            st = path.stat()
        except OSError:
            with _SCHEMA_CACHE_LOCK:
                _SCHEMA_READY_CACHE.pop(key, None)
            return False
        if st.st_size <= 0:
            return False
        with _SCHEMA_CACHE_LOCK:
            return _SCHEMA_READY_CACHE.get(key) == (st.st_ino, st.st_ctime_ns)

    @classmethod
    def _mark_schema_current(cls, path: Path) -> None:
        key = cls._schema_key(path)
        try:
            st = path.stat()
        except OSError:
            return
        with _SCHEMA_CACHE_LOCK:
            if len(_SCHEMA_READY_CACHE) >= 256:
                _SCHEMA_READY_CACHE.clear()
            _SCHEMA_READY_CACHE[key] = (st.st_ino, st.st_ctime_ns)

    @classmethod
    def invalidate_schema_cache(cls, path: str | Path | None = None) -> None:
        with _SCHEMA_CACHE_LOCK:
            if path is None:
                _SCHEMA_READY_CACHE.clear()
            else:
                _SCHEMA_READY_CACHE.pop(cls._schema_key(Path(path)), None)
        try:
            from agentic_mcp import invalidate_audit_cache
            invalidate_audit_cache()
        except Exception:
            pass
        try:
            from agentic_oauth import invalidate_oauth_cache
            invalidate_oauth_cache()
        except Exception:
            pass

    @contextmanager
    def _connect(self, *, immediate: bool = False):
        path = self.db_path
        key = self._schema_key(path)
        active = getattr(self._local, "state", None)
        if active is not None and active.get("key") == key:
            connection = active["conn"]
            began = False
            try:
                if immediate:
                    connection.execute("BEGIN IMMEDIATE")
                    began = True
                yield connection
                if began and connection.in_transaction:
                    connection.execute("COMMIT")
            except PermissionError:
                if began and connection.in_transaction:
                    try:
                        connection.execute("ROLLBACK")
                    except sqlite3.Error:
                        pass
                raise
            except sqlite3.OperationalError as exc:
                if began and connection.in_transaction:
                    try:
                        connection.execute("ROLLBACK")
                    except sqlite3.Error:
                        pass
                if "no such table" in str(exc).lower() or "no such column" in str(exc).lower():
                    self.invalidate_schema_cache(path)
                raise AgentMemoryUnavailableError("Agentic memory storage is currently unavailable.") from exc
            except (OSError, sqlite3.Error) as exc:
                if began and connection.in_transaction:
                    try:
                        connection.execute("ROLLBACK")
                    except sqlite3.Error:
                        pass
                self.invalidate_schema_cache(path)
                raise AgentMemoryUnavailableError("Agentic memory storage is currently unavailable.") from exc
            except BaseException:
                if began and connection.in_transaction:
                    try:
                        connection.execute("ROLLBACK")
                    except sqlite3.Error:
                        pass
                raise
            return

        connection = None
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            connection = sqlite3.connect(path, timeout=5.0)
            self._configure_conn(connection)
        except (OSError, sqlite3.Error) as exc:
            self.invalidate_schema_cache(path)
            if connection is not None:
                try:
                    connection.close()
                except sqlite3.Error:
                    pass
            raise AgentMemoryUnavailableError("Agentic memory storage is currently unavailable.") from exc
        try:
            if immediate:
                connection.isolation_level = None
                connection.execute("BEGIN IMMEDIATE")
                try:
                    yield connection
                    connection.execute("COMMIT")
                except BaseException:
                    try:
                        connection.execute("ROLLBACK")
                    except sqlite3.Error:
                        pass
                    raise
            else:
                with connection:
                    yield connection
        except PermissionError:
            raise
        except sqlite3.OperationalError as exc:
            if "no such table" in str(exc).lower() or "no such column" in str(exc).lower():
                self.invalidate_schema_cache(path)
            raise AgentMemoryUnavailableError("Agentic memory storage is currently unavailable.") from exc
        except (OSError, sqlite3.Error) as exc:
            self.invalidate_schema_cache(path)
            raise AgentMemoryUnavailableError("Agentic memory storage is currently unavailable.") from exc
        finally:
            if connection is not None:
                try:
                    connection.close()
                except sqlite3.Error:
                    pass

    def initialize(self, *, force: bool = False) -> None:
        """Create Agentic task tables and indexes idempotently in agent_memory.db."""
        path = self.db_path
        if not force and self._schema_is_current(path):
            return
        with self._connect() as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute(
                """CREATE TABLE IF NOT EXISTS agent_tasks (
                    id TEXT PRIMARY KEY,
                    goal TEXT NOT NULL,
                    origin TEXT NOT NULL,
                    page_url TEXT NOT NULL,
                    state TEXT NOT NULL,
                    privacy_mode TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    plan_json TEXT NOT NULL,
                    approved_steps_json TEXT NOT NULL DEFAULT '[]',
                    current_step_index INTEGER NOT NULL DEFAULT 0,
                    revision INTEGER NOT NULL DEFAULT 1,
                    error TEXT NOT NULL DEFAULT '',
                    metadata_json TEXT NOT NULL DEFAULT '{}'
                )"""
            )
            cols = {row["name"] for row in conn.execute("PRAGMA table_info(agent_tasks)").fetchall()}
            if "revision" not in cols:
                conn.execute("ALTER TABLE agent_tasks ADD COLUMN revision INTEGER NOT NULL DEFAULT 1")
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_agent_tasks_updated ON agent_tasks(updated_at DESC)"
            )
            conn.execute(
                """CREATE TABLE IF NOT EXISTS agent_steps (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    task_id TEXT NOT NULL,
                    step_index INTEGER NOT NULL,
                    step_id TEXT NOT NULL,
                    action TEXT NOT NULL,
                    risk_tier TEXT NOT NULL,
                    status TEXT NOT NULL,
                    attempt INTEGER NOT NULL DEFAULT 1,
                    postcondition_status TEXT NOT NULL DEFAULT '',
                    details_json TEXT NOT NULL DEFAULT '{}',
                    created_at TEXT NOT NULL,
                    FOREIGN KEY(task_id) REFERENCES agent_tasks(id) ON DELETE CASCADE
                )"""
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_agent_steps_task ON agent_steps(task_id, id)"
            )
            conn.execute(
                """CREATE TABLE IF NOT EXISTS agent_checkpoints (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    task_id TEXT NOT NULL,
                    state TEXT NOT NULL,
                    step_index INTEGER NOT NULL,
                    snapshot_json TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    FOREIGN KEY(task_id) REFERENCES agent_tasks(id) ON DELETE CASCADE
                )"""
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_agent_checkpoints_task ON agent_checkpoints(task_id, id DESC)"
            )
            conn.execute(
                """CREATE TABLE IF NOT EXISTS mcp_sessions (
                    session_id TEXT PRIMARY KEY,
                    principal_hash TEXT NOT NULL,
                    origin TEXT NOT NULL DEFAULT '',
                    protocol_version TEXT NOT NULL,
                    initialized INTEGER NOT NULL DEFAULT 0,
                    client_info_json TEXT NOT NULL DEFAULT '{}',
                    expires_at REAL NOT NULL,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )"""
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_mcp_sessions_expires ON mcp_sessions(expires_at)"
            )
            conn.execute(
                """CREATE TABLE IF NOT EXISTS mcp_requests (
                    session_id TEXT NOT NULL,
                    request_key TEXT NOT NULL,
                    status TEXT NOT NULL,
                    task_id TEXT NOT NULL DEFAULT '',
                    updated_at REAL NOT NULL,
                    PRIMARY KEY (session_id, request_key),
                    FOREIGN KEY(session_id) REFERENCES mcp_sessions(session_id) ON DELETE CASCADE
                )"""
            )
            conn.execute(
                """CREATE TABLE IF NOT EXISTS browser_sessions (
                    browser_session_id TEXT PRIMARY KEY,
                    principal_hash TEXT NOT NULL DEFAULT 'extension_ui',
                    origin TEXT NOT NULL,
                    page_url TEXT NOT NULL,
                    dom_digest TEXT NOT NULL DEFAULT '',
                    summary_json TEXT NOT NULL DEFAULT '{}',
                    expires_at REAL NOT NULL,
                    updated_at TEXT NOT NULL
                )"""
            )
            bcols = {row["name"] for row in conn.execute("PRAGMA table_info(browser_sessions)").fetchall()}
            if "principal_hash" not in bcols:
                conn.execute("ALTER TABLE browser_sessions ADD COLUMN principal_hash TEXT NOT NULL DEFAULT 'extension_ui'")
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_browser_sessions_origin_exp ON browser_sessions(origin, expires_at)"
            )
            conn.execute(
                """CREATE TABLE IF NOT EXISTS agent_experiences (
                    experience_id TEXT PRIMARY KEY,
                    fingerprint TEXT NOT NULL UNIQUE,
                    task_id TEXT NOT NULL,
                    principal_hash TEXT NOT NULL DEFAULT 'extension_ui',
                    origin TEXT NOT NULL,
                    goal_intent TEXT NOT NULL,
                    goal_preview TEXT NOT NULL,
                    summary TEXT NOT NULL,
                    verified_steps_json TEXT NOT NULL DEFAULT '[]',
                    privacy_mode TEXT NOT NULL DEFAULT 'local_only',
                    source TEXT NOT NULL DEFAULT 'verified_execution',
                    fresh_until REAL NOT NULL,
                    use_count INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )"""
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_agent_experiences_lookup ON agent_experiences(origin, principal_hash, fresh_until, updated_at DESC)"
            )
            conn.execute(
                """CREATE TABLE IF NOT EXISTS authorized_origins (
                    principal_hash TEXT NOT NULL DEFAULT 'extension_ui',
                    origin TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'authorized',
                    source TEXT NOT NULL DEFAULT 'extension_ui',
                    authorized_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY (principal_hash, origin)
                )"""
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_authorized_origins_lookup ON authorized_origins(principal_hash, status, updated_at DESC)"
            )
        self._mark_schema_current(path)

    @staticmethod
    def _now() -> str:
        return datetime.now(timezone.utc).isoformat()

    @staticmethod
    def _clean(value: Any) -> Any:
        return sanitize_data(value, configured_secrets())

    def create_task(
        self,
        *,
        goal: str,
        page_url: str,
        state: str,
        privacy_mode: str,
        plan: dict[str, Any],
        metadata: dict[str, Any] | None = None,
        task_id: str | None = None,
    ) -> dict[str, Any]:
        with self.session():
            self.initialize()
            clean_url = sanitize_origin_url(page_url)
            origin = extract_origin(clean_url)
            now = self._now()
            tid = task_id or str(uuid4())
            safe_goal = str(self._clean(goal))[:2000]
            safe_plan = json.dumps(self._clean(plan), ensure_ascii=False)
            safe_meta = json.dumps(self._clean(metadata or {}), ensure_ascii=False)
            with self._connect() as conn:
                conn.execute(
                    """INSERT INTO agent_tasks
                       (id, goal, origin, page_url, state, privacy_mode, created_at, updated_at, plan_json, metadata_json)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (tid, safe_goal, origin, clean_url, state, privacy_mode, now, now, safe_plan, safe_meta),
                )
            self.prune_terminal_tasks()
            return self.get_task(tid)

    def prune_terminal_tasks(self, max_tasks: int | None = None) -> int:
        """Trim oldest terminal tasks above retention cap without disturbing active tasks."""
        if max_tasks is None:
            raw_limit = os.getenv("AGENT_MEMORY_MAX_TASKS", "200").strip()
            try:
                max_tasks = int(raw_limit) if raw_limit else 200
            except ValueError:
                max_tasks = 200
        if max_tasks <= 0:
            return 0
        with self._connect() as conn:
            total_row = conn.execute("SELECT COUNT(*) AS cnt FROM agent_tasks").fetchone()
            total = int(total_row["cnt"]) if total_row else 0
            if total <= max_tasks:
                return 0
            excess = total - max_tasks
            cursor = conn.execute(
                """DELETE FROM agent_tasks
                   WHERE id IN (
                       SELECT id FROM agent_tasks
                       WHERE state IN ('COMPLETED', 'CANCELLED', 'FAILED')
                       ORDER BY updated_at ASC
                       LIMIT ?
                   )""",
                (excess,),
            )
            return int(cursor.rowcount or 0)

    def get_task(self, task_id: str) -> dict[str, Any] | None:
        self.initialize()
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM agent_tasks WHERE id = ?", (task_id,)).fetchone()
            if row is None:
                return None
            steps = conn.execute(
                "SELECT * FROM agent_steps WHERE task_id = ? ORDER BY id ASC", (task_id,)
            ).fetchall()
            checkpoints = conn.execute(
                "SELECT * FROM agent_checkpoints WHERE task_id = ? ORDER BY id DESC LIMIT 20",
                (task_id,),
            ).fetchall()
        return {
            "id": row["id"],
            "goal": row["goal"],
            "origin": row["origin"],
            "page_url": row["page_url"],
            "state": row["state"],
            "privacy_mode": row["privacy_mode"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
            "plan": json.loads(row["plan_json"]),
            "approved_steps": json.loads(row["approved_steps_json"]),
            "current_step_index": row["current_step_index"],
            "revision": int(row["revision"] if "revision" in row.keys() and row["revision"] is not None else 1),
            "error": row["error"],
            "metadata": json.loads(row["metadata_json"]),
            "steps": [
                {
                    "id": s["id"],
                    "step_index": s["step_index"],
                    "step_id": s["step_id"],
                    "action": s["action"],
                    "risk_tier": s["risk_tier"],
                    "status": s["status"],
                    "attempt": s["attempt"],
                    "postcondition_status": s["postcondition_status"],
                    "details": json.loads(s["details_json"]),
                    "created_at": s["created_at"],
                }
                for s in steps
            ],
            "checkpoints": [
                {
                    "id": c["id"],
                    "state": c["state"],
                    "step_index": c["step_index"],
                    "snapshot": json.loads(c["snapshot_json"]),
                    "created_at": c["created_at"],
                }
                for c in checkpoints
            ],
        }

    def list_tasks(self, limit: int = 20) -> list[dict[str, Any]]:
        self.initialize()
        bounded = max(1, min(100, int(limit)))
        with self._connect() as conn:
            rows = conn.execute(
                """SELECT id, goal, origin, page_url, state, privacy_mode,
                          current_step_index, revision, error, created_at, updated_at
                   FROM agent_tasks ORDER BY updated_at DESC LIMIT ?""",
                (bounded,),
            ).fetchall()
        return [dict(r) for r in rows]

    def update_task(
        self,
        task_id: str,
        *,
        state: str | None = None,
        current_step_index: int | None = None,
        approved_steps: list[str] | None = None,
        plan: dict[str, Any] | None = None,
        error: str | None = None,
        metadata: dict[str, Any] | None = None,
        expected_revision: int | None = None,
        expected_state: str | None = None,
    ) -> dict[str, Any] | None:
        self.initialize()
        updates: list[str] = ["updated_at = ?", "revision = revision + 1"]
        params: list[Any] = [self._now()]
        if state is not None:
            updates.append("state = ?")
            params.append(state)
        if current_step_index is not None:
            updates.append("current_step_index = ?")
            params.append(int(current_step_index))
        if approved_steps is not None:
            updates.append("approved_steps_json = ?")
            params.append(json.dumps(list(approved_steps)))
        if plan is not None:
            updates.append("plan_json = ?")
            params.append(json.dumps(self._clean(plan), ensure_ascii=False))
        if error is not None:
            updates.append("error = ?")
            params.append(str(self._clean(error))[:1000])
        if metadata is not None:
            updates.append("metadata_json = ?")
            params.append(json.dumps(self._clean(metadata), ensure_ascii=False))
        where_clauses = ["id = ?"]
        params.append(task_id)
        if expected_revision is not None:
            where_clauses.append("revision = ?")
            params.append(int(expected_revision))
        if expected_state is not None:
            where_clauses.append("state = ?")
            params.append(expected_state)
        with self.session():
            with self._connect(immediate=(expected_revision is not None or expected_state is not None)) as conn:
                cursor = conn.execute(
                    f"UPDATE agent_tasks SET {', '.join(updates)} WHERE {' AND '.join(where_clauses)}",
                    params,
                )
                if (expected_revision is not None or expected_state is not None) and int(cursor.rowcount or 0) == 0:
                    raise AgentTaskConflictError("Task state or revision changed concurrently; update aborted.")
            return self.get_task(task_id)

    def record_step(
        self,
        task_id: str,
        *,
        step_index: int,
        step_id: str,
        action: str,
        risk_tier: str,
        status: str,
        attempt: int = 1,
        postcondition_status: str = "",
        details: dict[str, Any] | None = None,
    ) -> None:
        self.initialize()
        safe_details = json.dumps(self._clean(details or {}), ensure_ascii=False)
        with self._connect() as conn:
            conn.execute(
                """INSERT INTO agent_steps
                   (task_id, step_index, step_id, action, risk_tier, status, attempt, postcondition_status, details_json, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    task_id,
                    int(step_index),
                    step_id,
                    action,
                    risk_tier,
                    status,
                    int(attempt),
                    postcondition_status,
                    safe_details,
                    self._now(),
                ),
            )

    def save_checkpoint(
        self, task_id: str, *, state: str, step_index: int, snapshot: dict[str, Any]
    ) -> None:
        self.initialize()
        safe_snapshot = json.dumps(self._clean(snapshot), ensure_ascii=False)
        with self._connect() as conn:
            conn.execute(
                """INSERT INTO agent_checkpoints (task_id, state, step_index, snapshot_json, created_at)
                   VALUES (?, ?, ?, ?, ?)""",
                (task_id, state, int(step_index), safe_snapshot, self._now()),
            )

    def create_mcp_session(
        self,
        *,
        session_id: str,
        principal_hash: str,
        origin: str,
        protocol_version: str,
        initialized: bool,
        client_info: dict[str, Any] | None = None,
        ttl_seconds: float = 1800.0,
        max_sessions: int = 256,
        now_ts: float | None = None,
    ) -> dict[str, Any]:
        with self.session():
            self.initialize()
            now_epoch = time.time() if now_ts is None else float(now_ts)
            expires_at = now_epoch + max(1.0, float(ttl_seconds))
            iso_now = self._now()
            safe_info = json.dumps(self._clean(sanitize_transport_payload(client_info or {})), ensure_ascii=False)
            with self._connect(immediate=True) as conn:
                conn.execute("DELETE FROM mcp_sessions WHERE expires_at <= ?", (now_epoch,))
                cap = max(1, int(max_sessions))
                conn.execute(
                    """DELETE FROM mcp_sessions WHERE session_id IN (
                        SELECT session_id FROM mcp_sessions ORDER BY updated_at DESC LIMIT -1 OFFSET ?
                    )""",
                    (max(0, cap - 1),),
                )
                conn.execute(
                    """INSERT INTO mcp_sessions
                       (session_id, principal_hash, origin, protocol_version, initialized, client_info_json, expires_at, created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        session_id,
                        principal_hash,
                        origin or "",
                        protocol_version,
                        1 if initialized else 0,
                        safe_info,
                        expires_at,
                        iso_now,
                        iso_now,
                    ),
                )
            session, _ = self.lookup_mcp_session(session_id, touch=False, now_ts=now_epoch)
            return session or {}

    def lookup_mcp_session(
        self,
        session_id: str,
        *,
        touch: bool = True,
        ttl_seconds: float | None = None,
        now_ts: float | None = None,
    ) -> tuple[dict[str, Any] | None, bool]:
        self.initialize()
        now_epoch = time.time() if now_ts is None else float(now_ts)
        with self._connect(immediate=touch) as conn:
            row = conn.execute(
                "SELECT * FROM mcp_sessions WHERE session_id = ?",
                (session_id,),
            ).fetchone()
            if not row:
                return None, False
            if float(row["expires_at"]) <= now_epoch:
                conn.execute("DELETE FROM mcp_sessions WHERE session_id = ?", (session_id,))
                return None, True
            new_exp = float(row["expires_at"])
            if touch:
                if ttl_seconds is not None:
                    new_exp = now_epoch + max(1.0, float(ttl_seconds))
                conn.execute(
                    "UPDATE mcp_sessions SET updated_at = ?, expires_at = ? WHERE session_id = ?",
                    (self._now(), new_exp, session_id),
                )
            return (
                {
                    "session_id": row["session_id"],
                    "principal_hash": row["principal_hash"],
                    "origin": row["origin"],
                    "protocol_version": row["protocol_version"],
                    "initialized": bool(row["initialized"]),
                    "client_info": json.loads(row["client_info_json"]),
                    "expires_at": new_exp,
                    "created_at": row["created_at"],
                    "updated_at": row["updated_at"],
                },
                False,
            )

    def mark_mcp_session_initialized(self, session_id: str) -> bool:
        self.initialize()
        with self._connect(immediate=True) as conn:
            cur = conn.execute(
                "UPDATE mcp_sessions SET initialized = 1, updated_at = ? WHERE session_id = ? AND expires_at > ?",
                (self._now(), session_id, time.time()),
            )
            return int(cur.rowcount or 0) > 0

    def delete_mcp_session(self, session_id: str) -> bool:
        self.initialize()
        with self._connect(immediate=True) as conn:
            cur = conn.execute("DELETE FROM mcp_sessions WHERE session_id = ?", (session_id,))
            return int(cur.rowcount or 0) > 0

    def claim_mcp_request(self, session_id: str, request_key: str) -> str:
        """Atomically claim a JSON-RPC request_key inside a session ('claimed' | 'duplicate' | 'inflight' | 'cancelled')."""
        self.initialize()
        now_epoch = time.time()
        with self._connect(immediate=True) as conn:
            row = conn.execute(
                "SELECT status FROM mcp_requests WHERE session_id = ? AND request_key = ?",
                (session_id, request_key),
            ).fetchone()
            if row:
                return str(row["status"]) if str(row["status"]) in {"inflight", "cancelled"} else "duplicate"
            conn.execute(
                """DELETE FROM mcp_requests WHERE session_id = ? AND request_key IN (
                    SELECT request_key FROM mcp_requests WHERE session_id = ? ORDER BY updated_at DESC LIMIT -1 OFFSET 499
                )""",
                (session_id, session_id),
            )
            conn.execute(
                "INSERT INTO mcp_requests (session_id, request_key, status, task_id, updated_at) VALUES (?, ?, 'inflight', '', ?)",
                (session_id, request_key, now_epoch),
            )
            return "claimed"

    def finish_mcp_request(
        self, session_id: str, request_key: str, *, status: str = "completed", task_id: str = ""
    ) -> None:
        self.initialize()
        now_epoch = time.time()
        with self._connect(immediate=True) as conn:
            cur = conn.execute(
                "UPDATE mcp_requests SET status = ?, task_id = COALESCE(NULLIF(?, ''), task_id), updated_at = ? WHERE session_id = ? AND request_key = ? AND status != 'cancelled'",
                (status, task_id, now_epoch, session_id, request_key),
            )
            if int(cur.rowcount or 0) == 0 and status == "cancelled":
                sess = conn.execute("SELECT 1 FROM mcp_sessions WHERE session_id = ?", (session_id,)).fetchone()
                if sess:
                    conn.execute(
                        "INSERT OR IGNORE INTO mcp_requests (session_id, request_key, status, task_id, updated_at) VALUES (?, ?, 'cancelled', ?, ?)",
                        (session_id, request_key, task_id, now_epoch),
                    )

    def get_mcp_request_status(self, session_id: str, request_key: str) -> str | None:
        self.initialize()
        with self._connect() as conn:
            row = conn.execute(
                "SELECT status, task_id FROM mcp_requests WHERE session_id = ? AND request_key = ?",
                (session_id, request_key),
            ).fetchone()
            return str(row["status"]) if row else None

    def get_mcp_request_task_id(self, session_id: str, request_key: str) -> str:
        self.initialize()
        with self._connect() as conn:
            row = conn.execute(
                "SELECT task_id FROM mcp_requests WHERE session_id = ? AND request_key = ?",
                (session_id, request_key),
            ).fetchone()
            return str(row["task_id"]) if row else ""

    def upsert_browser_session(
        self,
        *,
        browser_session_id: str,
        page_url: str,
        dom_digest: str = "",
        summary: dict[str, Any] | None = None,
        ttl_seconds: float = 120.0,
        max_sessions: int = 64,
        principal_hash: str | None = None,
        now_ts: float | None = None,
    ) -> dict[str, Any]:
        self.initialize()
        clean_url = sanitize_origin_url(page_url)
        origin = extract_origin(clean_url)
        clean_principal = normalize_principal_hash(principal_hash)
        now_epoch = time.time() if now_ts is None else float(now_ts)
        expires_at = now_epoch + max(5.0, min(600.0, float(ttl_seconds)))
        iso_now = self._now()
        safe_summary = json.dumps(self._clean(sanitize_transport_payload(summary or {})), ensure_ascii=False)
        with self._connect(immediate=True) as conn:
            conn.execute("DELETE FROM browser_sessions WHERE expires_at <= ?", (now_epoch,))
            existing = conn.execute(
                "SELECT principal_hash FROM browser_sessions WHERE browser_session_id = ?",
                (browser_session_id,),
            ).fetchone()
            if existing is not None:
                existing_principal = normalize_principal_hash(existing["principal_hash"])
                if existing_principal != clean_principal:
                    raise PermissionError("Browser session belongs to another principal.")
            cap = max(1, int(max_sessions))
            conn.execute(
                """DELETE FROM browser_sessions WHERE browser_session_id IN (
                    SELECT browser_session_id FROM browser_sessions ORDER BY updated_at DESC LIMIT -1 OFFSET ?
                )""",
                (max(0, cap - 1),),
            )
            conn.execute(
                """INSERT INTO browser_sessions (browser_session_id, principal_hash, origin, page_url, dom_digest, summary_json, expires_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(browser_session_id) DO UPDATE SET
                     origin = excluded.origin,
                     page_url = excluded.page_url,
                     dom_digest = excluded.dom_digest,
                     summary_json = excluded.summary_json,
                     expires_at = excluded.expires_at,
                     updated_at = excluded.updated_at""",
                (browser_session_id, clean_principal, origin, clean_url, str(dom_digest or "")[:128], safe_summary, expires_at, iso_now),
            )
        return {
            "browser_session_id": browser_session_id,
            "principal_hash": clean_principal,
            "origin": origin,
            "page_url": clean_url,
            "dom_digest": str(dom_digest or "")[:128],
            "expires_at": expires_at,
            "updated_at": iso_now,
        }

    def get_active_browser_session(
        self,
        origin: str,
        *,
        principal_hash: str | None = "extension_ui",
        now_ts: float | None = None,
    ) -> dict[str, Any] | None:
        self.initialize()
        clean_origin = extract_origin(sanitize_origin_url(origin))
        clean_principal = normalize_principal_hash(principal_hash)
        now_epoch = time.time() if now_ts is None else float(now_ts)
        with self._connect(immediate=True) as conn:
            conn.execute("DELETE FROM browser_sessions WHERE expires_at <= ?", (now_epoch,))
            row = conn.execute(
                "SELECT * FROM browser_sessions WHERE origin = ? AND principal_hash = ? AND expires_at > ? ORDER BY updated_at DESC LIMIT 1",
                (clean_origin, clean_principal, now_epoch),
            ).fetchone()
        if not row:
            return None
        return {
            "browser_session_id": row["browser_session_id"],
            "origin": row["origin"],
            "page_url": row["page_url"],
            "dom_digest": row["dom_digest"],
            "summary": json.loads(row["summary_json"]),
            "expires_at": float(row["expires_at"]),
            "updated_at": row["updated_at"],
        }

    def delete_browser_session(self, browser_session_id: str, *, principal_hash: str | None = "extension_ui") -> bool:
        self.initialize()
        clean_principal = normalize_principal_hash(principal_hash)
        with self._connect(immediate=True) as conn:
            cur = conn.execute(
                "DELETE FROM browser_sessions WHERE browser_session_id = ? AND principal_hash = ?",
                (browser_session_id, clean_principal),
            )
            return int(cur.rowcount or 0) > 0

    @staticmethod
    def _goal_tokens(text: str) -> set[str]:
        stopwords = {
            "the", "and", "for", "with", "this", "that", "from", "into",
            "in", "on", "to", "of", "by", "at", "as", "is", "be", "or", "an",
        }
        return {tok for tok in re.findall(r"[a-z0-9]{2,}", str(text or "").lower()) if tok not in stopwords}

    @classmethod
    def _experience_fingerprint(
        cls,
        *,
        principal_hash: str,
        origin: str,
        goal_intent: str,
        goal_text: str,
    ) -> str:
        tokens = sorted(cls._goal_tokens(goal_text))
        canonical = json.dumps(
            {
                "principal_hash": normalize_principal_hash(principal_hash),
                "origin": origin,
                "goal_intent": goal_intent,
                "tokens": tokens or [sanitize_memory_text(goal_text, max_len=200).lower()],
            },
            sort_keys=True,
            ensure_ascii=False,
        )
        return hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    def record_verified_experience(
        self,
        *,
        task_id: str,
        origin: str,
        goal: str,
        goal_intent: str,
        summary: str,
        verified_steps: list[dict[str, Any]],
        privacy_mode: str = "local_only",
        principal_hash: str | None = None,
        source: str = "verified_execution",
        ttl_seconds: float = DEFAULT_EXPERIENCE_TTL_SECONDS,
        max_experiences: int | None = None,
        now_ts: float | None = None,
    ) -> dict[str, Any]:
        """Persist a deduplicated, principal-bound, sanitized verified experience summary."""
        if privacy_mode not in {"local_only", "cloud_allowed"}:
            raise ValueError("Invalid privacy_mode for experience memory.")
        clean_origin = extract_origin(sanitize_origin_url(origin))
        clean_principal = normalize_principal_hash(principal_hash)
        clean_goal = sanitize_memory_text(goal, max_len=300)
        clean_summary = sanitize_memory_text(summary, max_len=900)
        if not clean_summary:
            raise ValueError("Verified experience summary must not be empty.")
        safe_steps: list[dict[str, Any]] = []
        for raw_step in verified_steps[:15]:
            if not isinstance(raw_step, dict):
                continue
            safe_steps.append({
                "action": sanitize_memory_text(raw_step.get("action") or "", max_len=32),
                "description": sanitize_memory_text(raw_step.get("description") or "", max_len=160),
                "expected_postcondition": sanitize_memory_text(
                    raw_step.get("expected_postcondition") or "", max_len=160
                ),
            })
        if not safe_steps:
            raise ValueError("Verified experience requires at least one verified step pattern.")

        self.initialize()
        now_epoch = time.time() if now_ts is None else float(now_ts)
        ttl = max(60.0, min(30.0 * 86400.0, float(ttl_seconds)))
        fresh_until = now_epoch + ttl
        iso_now = self._now()
        exp_id = str(uuid4())
        fp = self._experience_fingerprint(
            principal_hash=clean_principal,
            origin=clean_origin,
            goal_intent=goal_intent,
            goal_text=clean_goal,
        )
        cap = max_experiences
        if cap is None:
            raw_cap = os.getenv("AGENT_EXPERIENCE_MAX_ITEMS", str(DEFAULT_MAX_EXPERIENCES)).strip()
            try:
                cap = int(raw_cap) if raw_cap else DEFAULT_MAX_EXPERIENCES
            except ValueError:
                cap = DEFAULT_MAX_EXPERIENCES
        cap = max(1, min(1000, int(cap)))
        steps_json = json.dumps(self._clean(safe_steps), ensure_ascii=False)
        with self._connect(immediate=True) as conn:
            conn.execute("DELETE FROM agent_experiences WHERE fresh_until <= ?", (now_epoch,))
            conn.execute(
                """INSERT INTO agent_experiences
                   (experience_id, fingerprint, task_id, principal_hash, origin, goal_intent, goal_preview,
                    summary, verified_steps_json, privacy_mode, source, fresh_until, use_count, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
                   ON CONFLICT(fingerprint) DO UPDATE SET
                     task_id = excluded.task_id,
                     goal_preview = excluded.goal_preview,
                     summary = excluded.summary,
                     verified_steps_json = excluded.verified_steps_json,
                     privacy_mode = CASE
                       WHEN agent_experiences.privacy_mode = 'local_only' OR excluded.privacy_mode = 'local_only'
                       THEN 'local_only' ELSE 'cloud_allowed' END,
                     source = excluded.source,
                     fresh_until = excluded.fresh_until,
                     updated_at = excluded.updated_at""",
                (
                    exp_id,
                    fp,
                    str(task_id)[:64],
                    clean_principal,
                    clean_origin,
                    str(goal_intent)[:64],
                    clean_goal,
                    clean_summary,
                    steps_json,
                    privacy_mode,
                    sanitize_memory_text(source, max_len=64),
                    fresh_until,
                    iso_now,
                    iso_now,
                ),
            )
            conn.execute(
                """DELETE FROM agent_experiences WHERE experience_id IN (
                    SELECT experience_id FROM agent_experiences ORDER BY updated_at DESC LIMIT -1 OFFSET ?
                )""",
                (cap,),
            )
            row = conn.execute(
                "SELECT * FROM agent_experiences WHERE fingerprint = ?",
                (fp,),
            ).fetchone()
        return {
            "experience_id": row["experience_id"],
            "fingerprint": row["fingerprint"],
            "task_id": row["task_id"],
            "principal_hash": row["principal_hash"],
            "origin": row["origin"],
            "goal_intent": row["goal_intent"],
            "goal_preview": row["goal_preview"],
            "summary": row["summary"],
            "verified_steps": json.loads(row["verified_steps_json"]),
            "privacy_mode": row["privacy_mode"],
            "source": row["source"],
            "fresh_until": float(row["fresh_until"]),
            "use_count": int(row["use_count"]),
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    def retrieve_relevant_experiences(
        self,
        *,
        origin: str,
        goal: str,
        goal_intent: str,
        target_privacy_mode: str = "cloud_allowed",
        principal_hash: str | None = None,
        max_items: int = 3,
        max_chars: int = 2000,
        now_ts: float | None = None,
    ) -> dict[str, Any]:
        """Retrieve bounded, fresh, principal-isolated, privacy-compatible verified experiences."""
        started = time.monotonic()
        clean_origin = extract_origin(sanitize_origin_url(origin))
        clean_principal = normalize_principal_hash(principal_hash)
        now_epoch = time.time() if now_ts is None else float(now_ts)
        limit_items = max(1, min(10, int(max_items)))
        char_budget = max(200, min(8000, int(max_chars)))
        with self.session():
            self.initialize()
            with self._connect() as conn:
                rows = conn.execute(
                    """SELECT * FROM agent_experiences
                       WHERE origin = ? AND principal_hash = ? AND fresh_until > ?
                       ORDER BY updated_at DESC LIMIT 30""",
                    (clean_origin, clean_principal, now_epoch),
                ).fetchall()

            query_tokens = self._goal_tokens(goal)
            privacy_filtered = 0
            scored: list[tuple[float, dict[str, Any]]] = []
            for idx, row in enumerate(rows):
                if target_privacy_mode == "cloud_allowed" and row["privacy_mode"] == "local_only":
                    privacy_filtered += 1
                    continue
                cand_tokens = self._goal_tokens(f"{row['goal_preview']} {row['summary']}")
                union = query_tokens | cand_tokens
                overlap = (len(query_tokens & cand_tokens) / len(union)) if union else 0.0
                intent_bonus = 0.5 if row["goal_intent"] == goal_intent else 0.0
                recency_bonus = max(0.0, (30 - idx) * 0.01)
                score = round(overlap + intent_bonus + recency_bonus, 4)
                # Require either intent match or token overlap when query has tokens.
                if query_tokens and overlap == 0.0 and intent_bonus == 0.0:
                    continue
                scored.append(
                    (
                        score,
                        {
                            "experience_id": row["experience_id"],
                            "task_id": row["task_id"],
                            "origin": row["origin"],
                            "goal_intent": row["goal_intent"],
                            "goal_preview": sanitize_memory_text(row["goal_preview"], max_len=240),
                            "summary": sanitize_memory_text(row["summary"], max_len=500),
                            "verified_steps": json.loads(row["verified_steps_json"])[:6],
                            "privacy_mode": row["privacy_mode"],
                            "source": row["source"],
                            "fresh_until": float(row["fresh_until"]),
                            "relevance_score": score,
                        },
                    )
                )

            scored.sort(key=lambda item: item[0], reverse=True)
            selected: list[dict[str, Any]] = []
            used_chars = 0
            for _score, entry in scored:
                if len(selected) >= limit_items:
                    break
                entry_chars = len(json.dumps(entry, ensure_ascii=False))
                if selected and used_chars + entry_chars > char_budget:
                    break
                selected.append(entry)
                used_chars += entry_chars

            if selected:
                ids = [s["experience_id"] for s in selected]
                placeholders = ",".join("?" for _ in ids)
                with self._connect(immediate=True) as conn:
                    conn.execute(
                        f"UPDATE agent_experiences SET use_count = use_count + 1 WHERE experience_id IN ({placeholders})",
                        ids,
                    )

        return {
            "items": selected,
            "total_candidates": len(rows),
            "privacy_filtered": privacy_filtered,
            "retrieval_ms": round((time.monotonic() - started) * 1000.0, 2),
        }

    def list_experiences(
        self,
        *,
        origin: str | None = None,
        principal_hash: str | None = None,
        limit: int = 20,
        now_ts: float | None = None,
    ) -> list[dict[str, Any]]:
        self.initialize()
        clean_principal = normalize_principal_hash(principal_hash)
        now_epoch = time.time() if now_ts is None else float(now_ts)
        bounded = max(1, min(100, int(limit)))
        params: list[Any] = [clean_principal, now_epoch]
        origin_clause = ""
        if origin:
            origin_clause = "AND origin = ? "
            params.append(extract_origin(sanitize_origin_url(origin)))
        params.append(bounded)
        with self._connect() as conn:
            rows = conn.execute(
                f"""SELECT experience_id, task_id, principal_hash, origin, goal_intent, goal_preview,
                           summary, verified_steps_json, privacy_mode, source, fresh_until, use_count, created_at, updated_at
                    FROM agent_experiences
                    WHERE principal_hash = ? AND fresh_until > ? {origin_clause}
                    ORDER BY updated_at DESC LIMIT ?""",
                params,
            ).fetchall()
        return [
            {
                "experience_id": r["experience_id"],
                "task_id": r["task_id"],
                "principal_hash": r["principal_hash"],
                "origin": r["origin"],
                "goal_intent": r["goal_intent"],
                "goal_preview": sanitize_memory_text(r["goal_preview"], max_len=240),
                "summary": sanitize_memory_text(r["summary"], max_len=500),
                "verified_steps": json.loads(r["verified_steps_json"]),
                "privacy_mode": r["privacy_mode"],
                "source": r["source"],
                "fresh_until": float(r["fresh_until"]),
                "use_count": int(r["use_count"]),
                "created_at": r["created_at"],
                "updated_at": r["updated_at"],
            }
            for r in rows
        ]

    def delete_experience(self, experience_id: str, *, principal_hash: str | None = None) -> bool:
        self.initialize()
        clean_principal = normalize_principal_hash(principal_hash)
        with self._connect(immediate=True) as conn:
            cur = conn.execute(
                "DELETE FROM agent_experiences WHERE experience_id = ? AND principal_hash = ?",
                (str(experience_id), clean_principal),
            )
            return int(cur.rowcount or 0) > 0

    def authorize_origin(
        self,
        origin_or_url: str,
        *,
        principal_hash: str | None = "extension_ui",
        source: str = "extension_ui",
    ) -> dict[str, Any]:
        """Persist a verified authorized HTTP(S) origin isolated by principal in agent_memory.db."""
        clean_origin = extract_origin(sanitize_origin_url(origin_or_url))
        clean_principal = normalize_principal_hash(principal_hash)
        clean_source = sanitize_memory_text(source, max_len=64) or "extension_ui"
        iso_now = self._now()
        self.initialize()
        with self._connect(immediate=True) as conn:
            conn.execute(
                """INSERT INTO authorized_origins (principal_hash, origin, status, source, authorized_at, updated_at)
                   VALUES (?, ?, 'authorized', ?, ?, ?)
                   ON CONFLICT(principal_hash, origin) DO UPDATE SET
                     status = 'authorized',
                     source = excluded.source,
                     updated_at = excluded.updated_at""",
                (clean_principal, clean_origin, clean_source, iso_now, iso_now),
            )
            row = conn.execute(
                """SELECT origin, status, source, authorized_at, updated_at
                   FROM authorized_origins
                   WHERE principal_hash = ? AND origin = ?""",
                (clean_principal, clean_origin),
            ).fetchone()
        return {
            "origin": row["origin"],
            "status": row["status"],
            "verified": True,
            "source": row["source"],
            "principal_isolated": True,
            "authorized_at": row["authorized_at"],
            "updated_at": row["updated_at"],
        }

    def revoke_authorized_origin(
        self,
        origin_or_url: str,
        *,
        principal_hash: str | None = "extension_ui",
    ) -> bool:
        """Remove an authorized origin and clear any active browser session heartbeats for it."""
        clean_origin = extract_origin(sanitize_origin_url(origin_or_url))
        clean_principal = normalize_principal_hash(principal_hash)
        self.initialize()
        with self._connect(immediate=True) as conn:
            cur = conn.execute(
                "DELETE FROM authorized_origins WHERE principal_hash = ? AND origin = ?",
                (clean_principal, clean_origin),
            )
            conn.execute(
                "DELETE FROM browser_sessions WHERE principal_hash = ? AND origin = ?",
                (clean_principal, clean_origin),
            )
            return int(cur.rowcount or 0) > 0

    def is_origin_authorized(
        self,
        origin_or_url: str,
        *,
        principal_hash: str | None = "extension_ui",
    ) -> bool:
        """Return True only when the normalized HTTP(S) origin is authorized for this principal."""
        try:
            clean_origin = extract_origin(sanitize_origin_url(origin_or_url))
        except ValueError:
            return False
        clean_principal = normalize_principal_hash(principal_hash)
        self.initialize()
        with self._connect() as conn:
            row = conn.execute(
                """SELECT 1 FROM authorized_origins
                   WHERE principal_hash = ? AND origin = ? AND status = 'authorized'""",
                (clean_principal, clean_origin),
            ).fetchone()
            return row is not None

    def list_authorized_origins(
        self,
        *,
        principal_hash: str | None = "extension_ui",
        limit: int = 100,
    ) -> list[dict[str, Any]]:
        """List backend-verified authorized origins for this principal."""
        self.initialize()
        clean_principal = normalize_principal_hash(principal_hash)
        bounded = max(1, min(200, int(limit)))
        with self._connect() as conn:
            rows = conn.execute(
                """SELECT origin, status, source, authorized_at, updated_at
                   FROM authorized_origins
                   WHERE principal_hash = ? AND status = 'authorized'
                   ORDER BY updated_at DESC LIMIT ?""",
                (clean_principal, bounded),
            ).fetchall()
        return [
            {
                "origin": row["origin"],
                "status": row["status"],
                "verified": True,
                "source": row["source"],
                "authorized_at": row["authorized_at"],
                "updated_at": row["updated_at"],
            }
            for row in rows
        ]

    def count_authorized_origins(
        self,
        *,
        principal_hash: str | None = "extension_ui",
    ) -> int:
        self.initialize()
        clean_principal = normalize_principal_hash(principal_hash)
        with self._connect() as conn:
            row = conn.execute(
                """SELECT COUNT(*) AS cnt FROM authorized_origins
                   WHERE principal_hash = ? AND status = 'authorized'""",
                (clean_principal,),
            ).fetchone()
            return int(row["cnt"] if row else 0)
