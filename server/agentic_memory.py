"""Isolated SQLite WAL task memory for Phase 2 Agentic execution.

Never reads, writes, or modifies scan_history.db. Strips URL queries/fragments
and redacts secrets prior to persistence.
"""
from contextlib import contextmanager
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

from local_security import configured_secrets, sanitize_data


DEFAULT_AGENT_MEMORY_DB = Path(__file__).with_name("agent_memory.db")


def resolve_memory_db_path(custom_path: str | Path | None = None) -> Path:
    """Resolve the isolated Agentic database path without touching scan_history.db."""
    if custom_path is not None:
        return Path(custom_path)
    env_path = os.getenv("AGENT_MEMORY_DB_PATH", "").strip()
    return Path(env_path) if env_path else DEFAULT_AGENT_MEMORY_DB


def sanitize_origin_url(raw_url: str) -> str:
    """Validate an HTTP(S) URL and strip credentials, query parameters, and fragments."""
    parsed = urlsplit((raw_url or "").strip())
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ValueError("A valid http(s) URL is required.")
    if parsed.username or parsed.password:
        raise ValueError("URL credentials are not permitted.")
    host = parsed.hostname.lower()
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    port_suffix = f":{parsed.port}" if parsed.port else ""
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

    @property
    def db_path(self) -> Path:
        return resolve_memory_db_path(self._explicit_path)

    @contextmanager
    def _connect(self):
        path = self.db_path
        path.parent.mkdir(parents=True, exist_ok=True)
        connection = sqlite3.connect(path, timeout=5.0)
        connection.row_factory = sqlite3.Row
        try:
            connection.execute("PRAGMA foreign_keys=ON")
            with connection:
                yield connection
        finally:
            connection.close()

    def initialize(self) -> None:
        """Create Agentic task tables idempotently in agent_memory.db."""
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
                    error TEXT NOT NULL DEFAULT '',
                    metadata_json TEXT NOT NULL DEFAULT '{}'
                )"""
            )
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
        return self.get_task(tid)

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
                          current_step_index, error, created_at, updated_at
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
        error: str | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        self.initialize()
        updates: list[str] = ["updated_at = ?"]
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
        if error is not None:
            updates.append("error = ?")
            params.append(str(self._clean(error))[:1000])
        if metadata is not None:
            updates.append("metadata_json = ?")
            params.append(json.dumps(self._clean(metadata), ensure_ascii=False))
        params.append(task_id)
        with self._connect() as conn:
            conn.execute(f"UPDATE agent_tasks SET {', '.join(updates)} WHERE id = ?", params)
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
