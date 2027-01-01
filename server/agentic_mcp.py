"""Standards-compliant Streamable HTTP MCP server & scoped tool registry for Browser Assistant."""
from datetime import datetime, timezone
import hashlib
import json
import math
import os
from pathlib import Path
import re
import secrets
from typing import Any, Literal, get_args

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from agentic_memory import (
    AgentMemoryStore,
    AgentMemoryUnavailableError,
    AgentTaskConflictError,
    extract_origin,
    sanitize_origin_url,
)
from agentic_orchestrator import (
    AgenticOrchestrator,
    CreateTaskRequest,
    RecoverTaskRequest,
    build_task_outcome_report,
)
from agentic_planner import AllowedAction, TaskPlan, validate_goal_policy
from agentic_transport import LocalExtensionTransport, active_browser_transport
from agentic_oauth import (
    is_mcp_oauth_enabled,
    is_mcp_read_only_mode,
    oauth_issuer_for_request,
    supported_mcp_oauth_scopes,
    verify_oauth_access_token,
)

ALLOWED_ACTIONS = tuple(get_args(AllowedAction))
from local_security import (
    configured_secrets,
    env_flag,
    is_trusted_https_request,
    require_bearer_token,
    sanitize_data,
    sanitize_transport_payload,
)

MCP_SUPPORTED_PROTOCOL_VERSIONS: tuple[str, ...] = (
    "2026-07-28",
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
)
MCP_SESSION_PROTOCOL_VERSIONS = frozenset({"2025-11-25", "2025-06-18", "2025-03-26"})
MCP_DEFAULT_MAX_PAYLOAD_BYTES = 262_144
MCP_MAX_SESSIONS = 256
DEFAULT_BACKEND_VERSION = "3.8.6"


def _diagnostic_metadata(metadata: dict[str, Any] | None) -> dict[str, Any]:
    """Whitelist diagnostics supplied by the router after verified authentication."""
    metadata = metadata or {}
    auth = metadata.get("authentication") or {}
    method = auth.get("method")
    verified = auth.get("authenticated") is True and method in {"oauth", "static_bearer"}
    return {
        "version": str(metadata.get("version") or DEFAULT_BACKEND_VERSION),
        "authentication": {
            "authenticated": verified,
            "method": method if verified else "unverified",
        },
    }


AUTHENTICATION_SCHEMA = {
    "type": "object",
    "required": ["authenticated", "method"],
    "properties": {
        "authenticated": {"type": "boolean"},
        "method": {"type": "string", "enum": ["oauth", "static_bearer", "unverified"]},
    },
    "additionalProperties": False,
}


def _mcp_session_ttl_seconds() -> float:
    raw = os.getenv("MCP_SESSION_TTL_SECONDS", "1800").strip()
    try:
        val = float(raw) if raw else 1800.0
    except ValueError:
        val = 1800.0
    if not math.isfinite(val):
        val = 1800.0
    return max(30.0, min(86_400.0, val))


def _mcp_max_payload_bytes() -> int:
    raw = os.getenv("MCP_MAX_PAYLOAD_BYTES", str(MCP_DEFAULT_MAX_PAYLOAD_BYTES)).strip()
    try:
        val = int(raw) if raw else MCP_DEFAULT_MAX_PAYLOAD_BYTES
    except ValueError:
        val = MCP_DEFAULT_MAX_PAYLOAD_BYTES
    return max(1024, min(1_048_576, val))


def _hash_principal(auth_header: str) -> str:
    raw = (auth_header or "").strip()
    if not raw:
        return ""
    scheme, sep, supplied = raw.partition(" ")
    normalized = f"bearer:{supplied.strip()}" if sep and scheme.lower() == "bearer" and supplied.strip() else raw
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()[:32]


def _ro_annotations() -> dict[str, bool]:
    return {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}


def _plan_annotations() -> dict[str, bool]:
    return {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": False, "openWorldHint": False}


# Preserved 4-tool baseline list for Phase 2 backward-compatibility assertions.
MCP_TOOLS: list[dict[str, Any]] = [
    {
        "name": "assistant_get_status",
        "description": "Read non-sensitive Browser Assistant Agentic and MCP availability status.",
        "risk_tier": "READ_ONLY",
        "annotations": _ro_annotations(),
        "inputSchema": {
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        },
        "outputSchema": {
            "type": "object",
            "required": ["version", "authentication", "mcp_enabled", "agentic_v3_enabled", "transport", "tools"],
            "properties": {
                "version": {"type": "string"},
                "authentication": AUTHENTICATION_SCHEMA,
                "mcp_enabled": {"type": "boolean"},
                "agentic_v3_enabled": {"type": "boolean"},
                "transport": {"type": "object"},
                "tools": {"type": "array", "items": {"type": "string"}},
            },
        },
    },
    {
        "name": "assistant_inspect_page_summary",
        "description": "Summarize sanitized, non-credential page structure for an authorized URL.",
        "risk_tier": "READ_ONLY",
        "annotations": _ro_annotations(),
        "inputSchema": {
            "type": "object",
            "required": ["url"],
            "properties": {
                "url": {"type": "string", "minLength": 4, "maxLength": 2048},
                "dom_snapshot": {"type": "object"},
            },
            "additionalProperties": False,
        },
        "outputSchema": {
            "type": "object",
            "required": ["transport", "origin", "page_url", "element_count"],
            "properties": {
                "transport": {"type": "string"},
                "origin": {"type": "string"},
                "page_url": {"type": "string"},
                "title": {"type": "string"},
                "element_count": {"type": "integer"},
                "suspicious_hidden_signals": {"type": "integer"},
            },
        },
    },
    {
        "name": "assistant_propose_plan",
        "description": "Create a bounded, risk-tiered step plan awaiting explicit human approval in the extension UI.",
        "risk_tier": "READ_ONLY",
        "annotations": _plan_annotations(),
        "inputSchema": {
            "type": "object",
            "required": ["goal", "url"],
            "properties": {
                "goal": {"type": "string", "minLength": 3, "maxLength": 2000},
                "url": {"type": "string", "minLength": 4, "maxLength": 2048},
                "privacy_mode": {"type": "string", "enum": ["local_only", "cloud_allowed"]},
                "dom_snapshot": {"type": "object"},
            },
            "additionalProperties": False,
        },
        "outputSchema": {
            "type": "object",
            "required": ["id", "state", "origin", "page_url", "plan"],
            "properties": {
                "id": {"type": "string"},
                "state": {"type": "string"},
                "origin": {"type": "string"},
                "page_url": {"type": "string"},
                "plan": {"type": "object"},
            },
        },
    },
    {
        "name": "assistant_run_approved_step",
        "description": "Dispatch a previously browser-UI-approved step without self-approving or self-verifying completion.",
        "risk_tier": "STATE_MUTATING_SAFE",
        "annotations": _plan_annotations(),
        "inputSchema": {
            "type": "object",
            "required": ["task_id", "step_id", "origin", "trusted_user_approval"],
            "properties": {
                "task_id": {"type": "string", "minLength": 1, "maxLength": 64},
                "step_id": {"type": "string", "minLength": 1, "maxLength": 32},
                "origin": {"type": "string", "minLength": 4, "maxLength": 256},
                "page_url": {"type": "string", "minLength": 4, "maxLength": 2048},
                "trusted_user_approval": {"type": "boolean"},
                "before_snapshot": {"type": "object"},
                "after_snapshot": {"type": "object"},
            },
            "additionalProperties": False,
        },
        "outputSchema": {
            "type": "object",
            "required": ["dispatch", "status", "decision", "verification", "task"],
            "properties": {
                "dispatch": {"type": "object"},
                "status": {"type": "string"},
                "decision": {"type": "string"},
                "verification": {"type": "object"},
                "task": {"type": "object"},
            },
        },
    },
]

_ADDITIONAL_STANDARD_TOOLS: list[dict[str, Any]] = [
    {
        "name": "assistant_get_health",
        "description": "Inspect non-sensitive Browser Assistant service, provider, and feature-flag health.",
        "risk_tier": "READ_ONLY",
        "annotations": _ro_annotations(),
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        "outputSchema": {
            "type": "object",
            "required": ["version", "authentication", "status", "mcp_enabled", "agentic_v3_enabled", "cloud_browser_enabled"],
            "properties": {
                "version": {"type": "string"},
                "authentication": AUTHENTICATION_SCHEMA,
                "status": {"type": "string"},
                "mcp_enabled": {"type": "boolean"},
                "agentic_v3_enabled": {"type": "boolean"},
                "cloud_browser_enabled": {"type": "boolean"},
                "groq_configured": {"type": "boolean"},
            },
        },
    },
    {
        "name": "assistant_get_capabilities",
        "description": "Discover supported MCP versions, transport boundaries, privacy modes, and execution caps.",
        "risk_tier": "READ_ONLY",
        "annotations": _ro_annotations(),
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        "outputSchema": {
            "type": "object",
            "required": ["supported_protocol_versions", "transport", "privacy_modes", "limits"],
            "properties": {
                "supported_protocol_versions": {"type": "array", "items": {"type": "string"}},
                "transport": {"type": "object"},
                "privacy_modes": {"type": "array", "items": {"type": "string"}},
                "limits": {"type": "object"},
            },
        },
    },
    {
        "name": "assistant_get_supported_actions",
        "description": "List allowed Agentic browser step actions, risk tiers, and restricted operation boundaries.",
        "risk_tier": "READ_ONLY",
        "annotations": _ro_annotations(),
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        "outputSchema": {
            "type": "object",
            "required": ["allowed_actions", "risk_tiers", "forbidden_operations"],
            "properties": {
                "allowed_actions": {"type": "array", "items": {"type": "string"}},
                "risk_tiers": {"type": "array", "items": {"type": "string"}},
                "forbidden_operations": {"type": "array", "items": {"type": "string"}},
            },
        },
    },
    {
        "name": "assistant_get_task_status",
        "description": "Fetch current state, revision, plan version, and recovery flag for an owned Agentic task.",
        "risk_tier": "READ_ONLY",
        "annotations": _ro_annotations(),
        "inputSchema": {
            "type": "object",
            "required": ["task_id"],
            "properties": {"task_id": {"type": "string", "minLength": 1, "maxLength": 64}},
            "additionalProperties": False,
        },
        "outputSchema": {
            "type": "object",
            "required": ["task_id", "state", "revision", "plan_version", "current_step_index"],
            "properties": {
                "task_id": {"type": "string"},
                "state": {"type": "string"},
                "revision": {"type": "integer"},
                "plan_version": {"type": "integer"},
                "current_step_index": {"type": "integer"},
                "recovery_pending": {"type": "boolean"},
                "error": {"type": "string"},
            },
        },
    },
    {
        "name": "assistant_get_task_plan",
        "description": "Retrieve validated step definitions and approval status for an owned Agentic task.",
        "risk_tier": "READ_ONLY",
        "annotations": _ro_annotations(),
        "inputSchema": {
            "type": "object",
            "required": ["task_id"],
            "properties": {"task_id": {"type": "string", "minLength": 1, "maxLength": 64}},
            "additionalProperties": False,
        },
        "outputSchema": {
            "type": "object",
            "required": ["task_id", "state", "plan", "approved_steps"],
            "properties": {
                "task_id": {"type": "string"},
                "state": {"type": "string"},
                "plan": {"type": "object"},
                "approved_steps": {"type": "array", "items": {"type": "string"}},
                "plan_source": {"type": "string"},
            },
        },
    },
    {
        "name": "assistant_get_task_report",
        "description": "Retrieve structured verification, recovery, provider, and final outcome report for an owned task.",
        "risk_tier": "READ_ONLY",
        "annotations": _ro_annotations(),
        "inputSchema": {
            "type": "object",
            "required": ["task_id"],
            "properties": {"task_id": {"type": "string", "minLength": 1, "maxLength": 64}},
            "additionalProperties": False,
        },
        "outputSchema": {
            "type": "object",
            "required": ["task_id", "state", "current_plan_version", "final_task_outcome"],
            "properties": {
                "task_id": {"type": "string"},
                "state": {"type": "string"},
                "current_plan_version": {"type": "integer"},
                "completed_verified_steps": {"type": "array"},
                "pending_steps": {"type": "array"},
                "failed_steps": {"type": "array"},
                "final_task_outcome": {"type": "object"},
            },
        },
    },
    {
        "name": "assistant_get_verification_result",
        "description": "Inspect sanitized deterministic and advisory verification outcomes for an owned task.",
        "risk_tier": "READ_ONLY",
        "annotations": _ro_annotations(),
        "inputSchema": {
            "type": "object",
            "required": ["task_id"],
            "properties": {"task_id": {"type": "string", "minLength": 1, "maxLength": 64}},
            "additionalProperties": False,
        },
        "outputSchema": {
            "type": "object",
            "required": ["task_id", "state", "verification_outcomes"],
            "properties": {
                "task_id": {"type": "string"},
                "state": {"type": "string"},
                "verification_outcomes": {"type": "array"},
            },
        },
    },
    {
        "name": "assistant_get_recovery_status",
        "description": "Inspect bounded retry/replan budgets, failure classes, and recovery history for an owned task.",
        "risk_tier": "READ_ONLY",
        "annotations": _ro_annotations(),
        "inputSchema": {
            "type": "object",
            "required": ["task_id"],
            "properties": {"task_id": {"type": "string", "minLength": 1, "maxLength": 64}},
            "additionalProperties": False,
        },
        "outputSchema": {
            "type": "object",
            "required": ["task_id", "state", "recovery_pending", "recovery_attempts", "budgets"],
            "properties": {
                "task_id": {"type": "string"},
                "state": {"type": "string"},
                "recovery_pending": {"type": "boolean"},
                "recovery_attempts": {"type": "array"},
                "failure_categories": {"type": "array"},
                "budgets": {"type": "object"},
            },
        },
    },
    {
        "name": "assistant_cancel_task",
        "description": "Cancel an owned task, aborting pending planning/recovery and invalidating active step approvals.",
        "risk_tier": "STATE_MUTATING_SAFE",
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False},
        "inputSchema": {
            "type": "object",
            "required": ["task_id"],
            "properties": {
                "task_id": {"type": "string", "minLength": 1, "maxLength": 64},
                "reason": {"type": "string", "maxLength": 300},
            },
            "additionalProperties": False,
        },
        "outputSchema": {
            "type": "object",
            "required": ["task_id", "state", "cancelled"],
            "properties": {
                "task_id": {"type": "string"},
                "state": {"type": "string"},
                "cancelled": {"type": "boolean"},
            },
        },
    },
    {
        "name": "assistant_request_recovery",
        "description": "Request bounded adaptive replanning for a PAUSED owned task; resulting Plan v(N+1) still requires browser UI approval.",
        "risk_tier": "STATE_MUTATING_SAFE",
        "annotations": _plan_annotations(),
        "inputSchema": {
            "type": "object",
            "required": ["task_id", "origin"],
            "properties": {
                "task_id": {"type": "string", "minLength": 1, "maxLength": 64},
                "origin": {"type": "string", "minLength": 4, "maxLength": 256},
                "page_url": {"type": "string", "minLength": 4, "maxLength": 2048},
                "fresh_dom_snapshot": {"type": "object"},
                "reason": {"type": "string", "maxLength": 400},
            },
            "additionalProperties": False,
        },
        "outputSchema": {
            "type": "object",
            "required": ["id", "state", "plan", "requires_new_approval"],
            "properties": {
                "id": {"type": "string"},
                "state": {"type": "string"},
                "plan": {"type": "object"},
                "requires_new_approval": {"type": "boolean"},
            },
        },
    },
    {
        "name": "assistant_search_documentation",
        "description": "Search allowlisted Browser Assistant repository documentation (README, docs, changelog, security) safely offline.",
        "risk_tier": "READ_ONLY",
        "annotations": _ro_annotations(),
        "inputSchema": {
            "type": "object",
            "required": ["query"],
            "properties": {
                "query": {"type": "string", "minLength": 2, "maxLength": 200},
                "doc_name": {"type": "string", "maxLength": 80},
                "limit": {"type": "integer", "minimum": 1, "maximum": 10},
            },
            "additionalProperties": False,
        },
        "outputSchema": {
            "type": "object",
            "required": ["query", "matches", "searched_files"],
            "properties": {
                "query": {"type": "string"},
                "matches": {"type": "array"},
                "searched_files": {"type": "integer"},
                "read_only": {"type": "boolean"},
            },
        },
    },
    {
        "name": "assistant_request_browser_observation",
        "description": "Check authorized extension browser session connection for an origin and return sanitized tab summary if connected.",
        "risk_tier": "READ_ONLY",
        "annotations": _ro_annotations(),
        "inputSchema": {
            "type": "object",
            "required": ["url"],
            "properties": {
                "url": {"type": "string", "minLength": 4, "maxLength": 2048},
                "task_id": {"type": "string", "minLength": 1, "maxLength": 64},
            },
            "additionalProperties": False,
        },
        "outputSchema": {
            "type": "object",
            "required": ["connected", "status", "origin"],
            "properties": {
                "connected": {"type": "boolean"},
                "status": {"type": "string"},
                "origin": {"type": "string"},
                "page_url": {"type": "string"},
                "dom_digest": {"type": "string"},
                "summary": {"type": "object"},
                "message": {"type": "string"},
            },
        },
    },
]

def _with_error_fallback_schema(tool: dict[str, Any]) -> dict[str, Any]:
    """Allow structured domain error objects alongside nominal outputSchema for strict MCP SDK clients."""
    out = tool.get("outputSchema")
    if not isinstance(out, dict) or not out.get("required"):
        return tool
    req = list(out["required"])
    props = {
        **dict(out.get("properties") or {}),
        "code": {"type": "string"},
        "message": {"type": "string"},
    }
    return {
        **tool,
        "outputSchema": {
            "type": "object",
            "properties": props,
            "anyOf": [
                {"required": req},
                {"required": ["code", "message"]},
            ],
        },
    }


MCP_STANDARD_TOOLS: list[dict[str, Any]] = [
    _with_error_fallback_schema(tool)
    for tool in (*MCP_TOOLS, *_ADDITIONAL_STANDARD_TOOLS)
]
_TOOL_NAMES = frozenset(tool["name"] for tool in MCP_STANDARD_TOOLS)
MCP_READ_ONLY_TOOL_NAMES: frozenset[str] = frozenset({
    "assistant_get_health",
    "assistant_get_status",
    "assistant_get_capabilities",
    "assistant_get_supported_actions",
    "assistant_search_documentation",
    "assistant_inspect_page_summary",
})
_READ_SCOPES = frozenset({"mcp:read", "mcp:research", "mcp:plan", "mcp:task"})
_RESEARCH_SCOPES = frozenset({"mcp:read", "mcp:research", "mcp:plan", "mcp:task"})
_PLAN_SCOPES = frozenset({"mcp:plan", "mcp:task"})
_TASK_SCOPES = frozenset({"mcp:task"})
MCP_TOOL_REQUIRED_SCOPES: dict[str, frozenset[str]] = {
    "assistant_get_status": _READ_SCOPES,
    "assistant_get_health": _READ_SCOPES,
    "assistant_get_capabilities": _READ_SCOPES,
    "assistant_get_supported_actions": _READ_SCOPES,
    "assistant_search_documentation": _RESEARCH_SCOPES,
    "assistant_inspect_page_summary": _RESEARCH_SCOPES,
    "assistant_request_browser_observation": _READ_SCOPES,
    "assistant_get_task_status": _READ_SCOPES,
    "assistant_get_task_plan": _READ_SCOPES,
    "assistant_get_task_report": _READ_SCOPES,
    "assistant_get_verification_result": _READ_SCOPES,
    "assistant_get_recovery_status": _READ_SCOPES,
    "assistant_propose_plan": _PLAN_SCOPES,
    "assistant_request_recovery": _PLAN_SCOPES,
    "assistant_run_approved_step": _TASK_SCOPES,
    "assistant_cancel_task": _TASK_SCOPES,
}


def visible_mcp_tools() -> list[dict[str, Any]]:
    """Return tools exposed by this server profile (full or safe read-only mode)."""
    if is_mcp_read_only_mode():
        return [tool for tool in MCP_STANDARD_TOOLS if tool["name"] in MCP_READ_ONLY_TOOL_NAMES]
    return list(MCP_STANDARD_TOOLS)


class _StrictArgsModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class EmptyArgs(_StrictArgsModel):
    pass


class InspectSummaryArgs(_StrictArgsModel):
    url: str = Field(min_length=4, max_length=2048)
    dom_snapshot: dict[str, Any] = Field(default_factory=dict)


class SearchDocsArgs(_StrictArgsModel):
    query: str = Field(min_length=2, max_length=200)
    doc_name: str | None = Field(default=None, max_length=80)
    limit: int = Field(default=5, ge=1, le=10)


class ProposePlanArgs(_StrictArgsModel):
    goal: str = Field(min_length=3, max_length=2000)
    url: str = Field(min_length=4, max_length=2048)
    privacy_mode: Literal["local_only", "cloud_allowed"] = "cloud_allowed"
    dom_snapshot: dict[str, Any] = Field(default_factory=dict)


class TaskIdArgs(_StrictArgsModel):
    task_id: str = Field(min_length=1, max_length=64)


class CancelTaskArgs(_StrictArgsModel):
    task_id: str = Field(min_length=1, max_length=64)
    reason: str = Field(default="Cancelled via MCP client.", max_length=300)


class RequestRecoveryArgs(_StrictArgsModel):
    task_id: str = Field(min_length=1, max_length=64)
    origin: str = Field(min_length=4, max_length=256)
    page_url: str | None = Field(default=None, min_length=4, max_length=2048)
    fresh_dom_snapshot: dict[str, Any] = Field(default_factory=dict)
    reason: str = Field(default="Recovery requested via MCP client.", max_length=400)


class BrowserObservationArgs(_StrictArgsModel):
    url: str = Field(min_length=4, max_length=2048)
    task_id: str | None = Field(default=None, min_length=1, max_length=64)


class RunApprovedStepArgs(_StrictArgsModel):
    task_id: str = Field(min_length=1, max_length=64)
    step_id: str = Field(min_length=1, max_length=32)
    origin: str = Field(min_length=4, max_length=256)
    page_url: str | None = Field(default=None, min_length=4, max_length=2048)
    trusted_user_approval: bool
    before_snapshot: dict[str, Any] = Field(default_factory=dict)
    after_snapshot: dict[str, Any] = Field(default_factory=dict)


class McpCallRequest(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    arguments: dict[str, Any] = Field(default_factory=dict)


class JsonRpcRequest(BaseModel):
    jsonrpc: Literal["2.0"] = "2.0"
    id: str | int | None = None
    method: str = Field(min_length=1, max_length=80)
    params: dict[str, Any] = Field(default_factory=dict)


import threading
_AUDIT_READY_CACHE: dict[str, tuple[int, int]] = {}
_AUDIT_READY_LOCK = threading.Lock()


def invalidate_audit_cache() -> None:
    with _AUDIT_READY_LOCK:
        _AUDIT_READY_CACHE.clear()


class McpAuditStore:
    """Persists sanitized MCP call records inside isolated agent_memory.db."""

    def __init__(self, memory_store: AgentMemoryStore):
        self.memory_store = memory_store

    def initialize(self) -> None:
        self.memory_store.initialize()
        key = self.memory_store._schema_key(self.memory_store.db_path)
        try:
            st = self.memory_store.db_path.stat()
            sig = (st.st_ino, st.st_ctime_ns)
            with _AUDIT_READY_LOCK:
                if _AUDIT_READY_CACHE.get(key) == sig:
                    return
        except OSError:
            with _AUDIT_READY_LOCK:
                _AUDIT_READY_CACHE.pop(key, None)
        with self.memory_store._connect() as conn:
            conn.execute(
                """CREATE TABLE IF NOT EXISTS mcp_audit_log (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    tool_name TEXT NOT NULL,
                    origin TEXT NOT NULL,
                    status TEXT NOT NULL,
                    summary_json TEXT NOT NULL,
                    created_at TEXT NOT NULL
                )"""
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_mcp_audit_log_id ON mcp_audit_log(id DESC)"
            )
        try:
            st = self.memory_store.db_path.stat()
            with _AUDIT_READY_LOCK:
                if len(_AUDIT_READY_CACHE) >= 256:
                    _AUDIT_READY_CACHE.clear()
                _AUDIT_READY_CACHE[key] = (st.st_ino, st.st_ctime_ns)
        except OSError:
            pass

    def record(self, *, tool_name: str, origin: str, status: str, summary: dict[str, Any]) -> None:
        self.initialize()
        safe_origin = origin or ""
        try:
            if safe_origin:
                safe_origin = extract_origin(sanitize_origin_url(safe_origin))
        except ValueError:
            safe_origin = ""
        safe_summary = sanitize_data(sanitize_transport_payload(summary), configured_secrets())
        with self.memory_store._connect() as conn:
            conn.execute(
                """INSERT INTO mcp_audit_log (tool_name, origin, status, summary_json, created_at)
                   VALUES (?, ?, ?, ?, ?)""",
                (
                    str(tool_name)[:80],
                    safe_origin,
                    status,
                    json.dumps(safe_summary, ensure_ascii=False),
                    datetime.now(timezone.utc).isoformat(),
                ),
            )

    def list_recent(self, limit: int = 20) -> list[dict[str, Any]]:
        self.initialize()
        bounded = max(1, min(100, int(limit)))
        with self.memory_store._connect() as conn:
            rows = conn.execute(
                "SELECT id, tool_name, origin, status, summary_json, created_at FROM mcp_audit_log ORDER BY id DESC LIMIT ?",
                (bounded,),
            ).fetchall()
        return [
            {
                "id": row["id"],
                "tool_name": row["tool_name"],
                "origin": row["origin"],
                "status": row["status"],
                "summary": json.loads(row["summary_json"]),
                "created_at": row["created_at"],
            }
            for row in rows
        ]


def _require_owned_task(
    orchestrator: AgenticOrchestrator,
    audit: McpAuditStore,
    *,
    tool_name: str,
    task_id: str,
    session_id: str | None = None,
    principal_hash: str | None = None,
) -> dict[str, Any]:
    task = orchestrator.store.get_task(task_id)
    if not task:
        raise HTTPException(404, detail={"code": "task_not_found", "message": "Agentic task not found."})
    meta = task.get("metadata") or {}
    owner_principal = str(meta.get("mcp_principal_hash") or "")
    owner_session = str(meta.get("mcp_session_id") or "")
    owner_actor = str(meta.get("task_origin_actor") or "")
    if owner_actor == "extension_ui":
        audit.record(tool_name=tool_name, origin=task["origin"], status="denied", summary={"task_id": task_id, "reason": "extension_ui_task_isolated"})
        raise HTTPException(403, detail={"code": "task_ownership_mismatch", "message": "Task belongs to the interactive extension UI and cannot be accessed via MCP."})
    if principal_hash and owner_principal != principal_hash:
        audit.record(tool_name=tool_name, origin=task["origin"], status="denied", summary={"task_id": task_id, "reason": "principal_mismatch"})
        raise HTTPException(403, detail={"code": "task_ownership_mismatch", "message": "Task belongs to a different MCP credential principal."})
    if owner_principal and (not principal_hash or owner_principal != principal_hash):
        audit.record(tool_name=tool_name, origin=task["origin"], status="denied", summary={"task_id": task_id, "reason": "principal_mismatch"})
        raise HTTPException(403, detail={"code": "task_ownership_mismatch", "message": "Task belongs to a different MCP credential principal."})
    if owner_session and (not session_id or owner_session != session_id):
        audit.record(tool_name=tool_name, origin=task["origin"], status="denied", summary={"task_id": task_id, "reason": "session_mismatch"})
        raise HTTPException(403, detail={"code": "task_ownership_mismatch", "message": "Task belongs to a different MCP session."})
    return task


def _safe_mcp_payload(data: Any) -> Any:
    return sanitize_data(sanitize_transport_payload(data), configured_secrets())


def _authorize_mcp_tool_call(
    name: str,
    *,
    audit: McpAuditStore,
    oauth_scopes: list[str] | None = None,
) -> None:
    if name not in _TOOL_NAMES:
        audit.record(tool_name=name, origin="", status="rejected", summary={"reason": "unknown_tool"})
        raise HTTPException(404, detail={"code": "unknown_mcp_tool", "message": f"Unknown MCP tool: {name}"})
    if is_mcp_read_only_mode() and name not in MCP_READ_ONLY_TOOL_NAMES:
        audit.record(tool_name=name, origin="", status="denied", summary={"reason": "read_only_mcp_mode"})
        raise HTTPException(
            403,
            detail={
                "code": "read_only_mcp_mode",
                "message": f"Tool {name} is disabled while read-only MCP mode (MCP_READ_ONLY_TOOLS_ONLY=true) is active.",
            },
        )
    if oauth_scopes is not None:
        required = MCP_TOOL_REQUIRED_SCOPES.get(name, _TASK_SCOPES)
        if not any(scope in required for scope in oauth_scopes):
            audit.record(tool_name=name, origin="", status="denied", summary={"reason": "insufficient_scope"})
            raise HTTPException(
                403,
                detail={
                    "code": "insufficient_scope",
                    "message": f"OAuth token does not grant required scope for {name}.",
                },
            )


def _search_repo_documentation(query: str, *, doc_name: str | None = None, limit: int = 5) -> dict[str, Any]:
    """Search strictly allowlisted markdown docs inside the repository without arbitrary FS access."""
    candidate_root = Path(__file__).resolve().parents[1]
    docs_dir = candidate_root / "docs"
    if not docs_dir.is_dir() and not any((candidate_root / name).is_file() for name in ("README.md", "CHANGELOG.md", "SECURITY.md", "CONTRIBUTING.md")):
        return {"query": query, "matches": [], "searched_files": 0, "read_only": True}
    root_resolved = candidate_root.resolve()
    allowlisted: list[Path] = []
    for name in ("README.md", "CHANGELOG.md", "SECURITY.md", "CONTRIBUTING.md"):
        p = candidate_root / name
        if p.is_file() and not p.is_symlink() and p.resolve().is_relative_to(root_resolved):
            allowlisted.append(p)
    if docs_dir.is_dir() and not docs_dir.is_symlink():
        for p in sorted(docs_dir.glob("*.md")):
            if p.is_file() and not p.is_symlink() and p.resolve().is_relative_to(root_resolved):
                allowlisted.append(p)

    doc_filter = (doc_name or "").strip().lower().replace("\\", "/")
    terms = [t for t in re.findall(r"[a-z0-9_.-]+", query.lower()) if len(t) >= 2] or [query.lower().strip()]
    hits: list[dict[str, Any]] = []
    searched = 0
    for path in allowlisted:
        rel = path.relative_to(candidate_root).as_posix()
        if doc_filter and doc_filter not in rel.lower() and doc_filter != path.name.lower():
            continue
        searched += 1
        try:
            lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        heading = rel
        for idx, line in enumerate(lines):
            stripped = line.strip()
            if stripped.startswith("#"):
                heading = stripped.lstrip("#").strip()[:120] or heading
            lower_line = stripped.lower()
            score = sum(1 for term in terms if term in lower_line)
            if query.lower().strip() in lower_line:
                score += 2
            if score > 0 and stripped:
                window = " ".join(l.strip() for l in lines[max(0, idx - 1):min(len(lines), idx + 3)] if l.strip())
                hits.append({
                    "document": rel,
                    "heading": heading,
                    "line": idx + 1,
                    "score": score,
                    "snippet": window[:360],
                })
    hits.sort(key=lambda item: (-item["score"], item["document"], item["line"]))
    deduped: list[dict[str, Any]] = []
    seen_keys: set[tuple[str, int]] = set()
    for hit in hits:
        key = (hit["document"], hit["line"] // 4)
        if key in seen_keys:
            continue
        seen_keys.add(key)
        deduped.append({k: v for k, v in hit.items() if k != "line"})
        if len(deduped) >= limit:
            break
    return _safe_mcp_payload({
        "query": query,
        "matches": deduped,
        "searched_files": searched,
        "read_only": True,
    })


def _execute_mcp_non_plan_sync_tool(
    name: str,
    arguments: dict[str, Any],
    *,
    orchestrator: AgenticOrchestrator,
    audit: McpAuditStore,
    groq_configured: bool = False,
    session_id: str | None = None,
    principal_hash: str | None = None,
    oauth_scopes: list[str] | None = None,
    diagnostics: dict[str, Any] | None = None,
) -> dict[str, Any]:
    _authorize_mcp_tool_call(name, audit=audit, oauth_scopes=oauth_scopes)

    try:
        transport = active_browser_transport()
    except ValueError as exc:
        audit.record(tool_name=name, origin="", status="rejected", summary={"reason": "invalid_transport_config"})
        raise HTTPException(422, detail={"code": "invalid_transport_config", "message": str(exc)}) from exc

    visible_names = [t["name"] for t in visible_mcp_tools()]
    if name == "assistant_get_status":
        EmptyArgs.model_validate(arguments)
        result = {
            **_diagnostic_metadata(diagnostics),
            "mcp_enabled": True,
            "agentic_v3_enabled": env_flag("AGENTIC_V3_ENABLED", False),
            "read_only_mode": is_mcp_read_only_mode(),
            "transport": transport.capabilities(),
            "tools": visible_names,
        }
        audit.record(tool_name=name, origin="", status="ok", summary={"transport": transport.transport_kind})
        return result

    if name == "assistant_get_health":
        EmptyArgs.model_validate(arguments)
        result = {
            **_diagnostic_metadata(diagnostics),
            "status": "ok",
            "mcp_enabled": True,
            "agentic_v3_enabled": env_flag("AGENTIC_V3_ENABLED", False),
            "cloud_browser_enabled": env_flag("CLOUD_BROWSER_ENABLED", False),
            "read_only_mode": is_mcp_read_only_mode(),
            "oauth_enabled": is_mcp_oauth_enabled(),
            "groq_configured": bool(groq_configured),
        }
        audit.record(tool_name=name, origin="", status="ok", summary={"status": "ok"})
        return result

    if name == "assistant_get_capabilities":
        EmptyArgs.model_validate(arguments)
        result = {
            "supported_protocol_versions": list(MCP_SUPPORTED_PROTOCOL_VERSIONS),
            "transport": transport.capabilities(),
            "privacy_modes": ["local_only", "cloud_allowed"],
            "read_only_mode": is_mcp_read_only_mode(),
            "oauth_enabled": is_mcp_oauth_enabled(),
            "limits": {
                "max_payload_bytes": _mcp_max_payload_bytes(),
                "session_ttl_seconds": _mcp_session_ttl_seconds(),
                "max_sessions": MCP_MAX_SESSIONS,
            },
        }
        audit.record(tool_name=name, origin="", status="ok", summary={"versions": len(MCP_SUPPORTED_PROTOCOL_VERSIONS)})
        return result

    if name == "assistant_get_supported_actions":
        EmptyArgs.model_validate(arguments)
        result = {
            "allowed_actions": sorted(ALLOWED_ACTIONS),
            "risk_tiers": ["READ_ONLY", "STATE_MUTATING_SAFE", "EXTERNAL_OR_SUBMIT"],
            "forbidden_operations": [
                "shell_execution",
                "arbitrary_javascript",
                "cookie_or_credential_access",
                "filesystem_access",
                "restricted_assessment_automation",
            ],
        }
        audit.record(tool_name=name, origin="", status="ok", summary={"actions": len(ALLOWED_ACTIONS)})
        return result

    if name == "assistant_search_documentation":
        parsed = SearchDocsArgs.model_validate(arguments)
        result = _search_repo_documentation(parsed.query, doc_name=parsed.doc_name, limit=parsed.limit)
        audit.record(tool_name=name, origin="local_docs", status="ok", summary={"matches": len(result["matches"])})
        return result

    if name == "assistant_inspect_page_summary":
        parsed = InspectSummaryArgs.model_validate(arguments)
        local_transport = transport if isinstance(transport, LocalExtensionTransport) else LocalExtensionTransport()
        try:
            summary = local_transport.inspect_page_summary(
                page_url=parsed.url,
                dom_snapshot=parsed.dom_snapshot,
            )
        except ValueError as exc:
            audit.record(tool_name=name, origin="", status="rejected", summary={"error": str(exc)})
            raise HTTPException(422, detail={"code": "invalid_url", "message": str(exc)}) from exc
        audit.record(tool_name=name, origin=summary["origin"], status="ok", summary={"element_count": summary["element_count"]})
        return summary

    if name == "assistant_request_browser_observation":
        if not env_flag("AGENTIC_V3_ENABLED", False):
            raise HTTPException(409, detail={"code": "agentic_disabled", "message": "Enable AGENTIC_V3_ENABLED before requesting browser observations."})
        parsed = BrowserObservationArgs.model_validate(arguments)
        try:
            clean_url = sanitize_origin_url(parsed.url)
            origin = extract_origin(clean_url)
        except ValueError as exc:
            audit.record(tool_name=name, origin="", status="rejected", summary={"error": str(exc)})
            raise HTTPException(422, detail={"code": "invalid_url", "message": str(exc)}) from exc
        if parsed.task_id:
            task = _require_owned_task(
                orchestrator, audit, tool_name=name, task_id=parsed.task_id, session_id=session_id, principal_hash=principal_hash
            )
            if task["origin"] != origin:
                audit.record(tool_name=name, origin=origin, status="denied", summary={"reason": "origin_mismatch"})
                raise HTTPException(403, detail={"code": "origin_mismatch", "message": "Observation URL origin does not match task origin."})
        active_session = orchestrator.store.get_active_browser_session(origin)
        if not active_session:
            audit.record(tool_name=name, origin=origin, status="unavailable", summary={"reason": "browser_session_unavailable"})
            raise HTTPException(
                409,
                detail={
                    "code": "browser_session_unavailable",
                    "connected": False,
                    "origin": origin,
                    "message": "No authorized local browser extension session is connected for this origin.",
                },
            )
        audit.record(tool_name=name, origin=origin, status="ok", summary={"browser_session_id": active_session["browser_session_id"]})
        return _safe_mcp_payload(
            {
                "connected": True,
                "status": "connected",
                "origin": active_session["origin"],
                "page_url": active_session["page_url"],
                "dom_digest": active_session["dom_digest"],
                "summary": active_session["summary"],
                "shares_local_cookies": False,
            }
        )

    if name in {"assistant_get_task_status", "assistant_get_task_plan", "assistant_get_task_report", "assistant_get_verification_result", "assistant_get_recovery_status"}:
        if not env_flag("AGENTIC_V3_ENABLED", False):
            raise HTTPException(409, detail={"code": "agentic_disabled", "message": "Enable AGENTIC_V3_ENABLED before inspecting Agentic tasks."})
        parsed = TaskIdArgs.model_validate(arguments)
        task = _require_owned_task(
            orchestrator, audit, tool_name=name, task_id=parsed.task_id, session_id=session_id, principal_hash=principal_hash
        )
        meta = task.get("metadata") or {}
        audit.record(tool_name=name, origin=task["origin"], status="ok", summary={"task_id": parsed.task_id, "state": task["state"]})
        if name == "assistant_get_task_status":
            return _safe_mcp_payload({
                "task_id": task["id"],
                "state": task["state"],
                "revision": int(task.get("revision") or 1),
                "plan_version": int((task.get("plan") or {}).get("plan_version") or meta.get("plan_version") or 1),
                "current_step_index": int(task.get("current_step_index") or 0),
                "recovery_pending": bool(meta.get("recovery_pending")),
                "error": task.get("error") or "",
            })
        if name == "assistant_get_task_plan":
            return _safe_mcp_payload({
                "task_id": task["id"],
                "state": task["state"],
                "plan": task.get("plan") or {},
                "approved_steps": task.get("approved_steps") or [],
                "plan_source": str(meta.get("plan_source") or ""),
            })
        if name == "assistant_get_task_report":
            return _safe_mcp_payload(build_task_outcome_report(task))
        if name == "assistant_get_verification_result":
            return _safe_mcp_payload({
                "task_id": task["id"],
                "state": task["state"],
                "verification_outcomes": meta.get("verification_outcomes") or [],
            })
        return _safe_mcp_payload({
            "task_id": task["id"],
            "state": task["state"],
            "recovery_pending": bool(meta.get("recovery_pending")),
            "pending_recovery": meta.get("pending_recovery"),
            "recovery_attempts": meta.get("recovery_attempts") or [],
            "failure_categories": meta.get("failure_categories") or [],
            "budgets": meta.get("budgets") or {},
        })

    if name == "assistant_cancel_task":
        if not env_flag("AGENTIC_V3_ENABLED", False):
            raise HTTPException(409, detail={"code": "agentic_disabled", "message": "Enable AGENTIC_V3_ENABLED before cancelling Agentic tasks."})
        parsed = CancelTaskArgs.model_validate(arguments)
        task = _require_owned_task(
            orchestrator, audit, tool_name=name, task_id=parsed.task_id, session_id=session_id, principal_hash=principal_hash
        )
        cancelled = orchestrator.cancel_task(parsed.task_id)
        audit.record(tool_name=name, origin=task["origin"], status="ok", summary={"task_id": parsed.task_id, "state": cancelled["state"]})
        return _safe_mcp_payload({"task_id": cancelled["id"], "state": cancelled["state"], "cancelled": cancelled["state"] == "CANCELLED"})

    if name == "assistant_run_approved_step":
        if not env_flag("AGENTIC_V3_ENABLED", False):
            raise HTTPException(409, detail={"code": "agentic_disabled", "message": "Enable AGENTIC_V3_ENABLED before running steps."})
        parsed = RunApprovedStepArgs.model_validate(arguments)
        try:
            clean_origin = extract_origin(sanitize_origin_url(parsed.origin))
            clean_page_url = sanitize_origin_url(parsed.page_url) if parsed.page_url is not None else None
        except ValueError as exc:
            audit.record(tool_name=name, origin="", status="rejected", summary={"error": str(exc)})
            raise HTTPException(422, detail={"code": "invalid_origin", "message": str(exc)}) from exc

        if parsed.trusted_user_approval is not True:
            audit.record(
                tool_name=name,
                origin=clean_origin,
                status="denied",
                summary={"task_id": parsed.task_id, "step_id": parsed.step_id, "reason": "missing_user_approval"},
            )
            raise HTTPException(
                403,
                detail={"code": "approval_required", "message": "Interactive user approval is mandatory."},
            )
        task = _require_owned_task(
            orchestrator, audit, tool_name=name, task_id=parsed.task_id, session_id=session_id, principal_hash=principal_hash
        )
        if task["state"] != "EXECUTING":
            audit.record(
                tool_name=name,
                origin=clean_origin,
                status="denied",
                summary={"task_id": parsed.task_id, "step_id": parsed.step_id, "reason": "browser_approval_required", "state": task["state"]},
            )
            raise HTTPException(
                403,
                detail={
                    "code": "browser_approval_required",
                    "message": "Step must be interactively approved in the Chrome extension UI; MCP callers cannot self-approve tasks.",
                },
            )
        if clean_origin != task["origin"] or (clean_page_url is not None and clean_page_url != task["page_url"]):
            audit.record(
                tool_name=name,
                origin=clean_origin,
                status="denied",
                summary={"task_id": parsed.task_id, "step_id": parsed.step_id, "reason": "context_mismatch"},
            )
            raise HTTPException(403, detail={"code": "origin_mismatch", "message": "Step origin or page URL does not match authorized task context."})
        plan = TaskPlan.model_validate(task["plan"])
        idx = int(task["current_step_index"])
        if idx >= len(plan.steps):
            raise HTTPException(409, detail={"code": "no_pending_step", "message": "No remaining steps pending execution."})
        step = plan.steps[idx]
        if step.id != parsed.step_id:
            raise HTTPException(422, detail={"code": "step_mismatch", "message": f"Expected pending step {step.id}, got {parsed.step_id}."})

        grants = (task.get("metadata") or {}).get("approval_grants") or {}
        grant = grants.get(parsed.step_id) or {}
        if (
            parsed.step_id not in task["approved_steps"]
            or not grant
            or grant.get("used") is True
            or grant.get("actor_scope") != "extension_ui"
            or grant.get("step_index") != idx
            or grant.get("action") != step.action
            or grant.get("origin") != task["origin"]
            or grant.get("page_url") != task["page_url"]
        ):
            audit.record(
                tool_name=name,
                origin=clean_origin,
                status="denied",
                summary={"task_id": parsed.task_id, "step_id": parsed.step_id, "reason": "missing_or_stale_ui_grant"},
            )
            raise HTTPException(
                403,
                detail={"code": "browser_approval_required", "message": "Valid, unconsumed browser UI approval grant is required."},
            )

        if parsed.after_snapshot or parsed.before_snapshot:
            audit.record(
                tool_name=name,
                origin=clean_origin,
                status="denied",
                summary={"task_id": parsed.task_id, "step_id": parsed.step_id, "reason": "untrusted_execution_evidence"},
            )
            raise HTTPException(
                403,
                detail={
                    "code": "untrusted_execution_evidence",
                    "message": "External MCP callers cannot supply browser execution snapshots or self-verify step completion.",
                },
            )

        dispatch = LocalExtensionTransport().prepare_approved_step(
            task_id=parsed.task_id,
            step=step,
            origin=clean_origin,
            trusted_user_approval=True,
        )
        audit.record(
            tool_name=name,
            origin=task["origin"],
            status="dispatched",
            summary={"task_id": parsed.task_id, "step_id": parsed.step_id, "decision": "AWAITING_EXTENSION_EXECUTION"},
        )
        safe_task = dict(task)
        if isinstance(safe_task.get("metadata"), dict):
            safe_meta = {
                k: v for k, v in safe_task["metadata"].items()
                if k not in {"approval_grants", "planning_token", "grant_id"}
            }
            safe_task["metadata"] = safe_meta
        return _safe_mcp_payload({
            "dispatch": dispatch,
            "status": "AWAITING_EXTENSION_EXECUTION",
            "decision": task["state"],
            "verification": {
                "status": "PENDING",
                "reason": "Step dispatched; execution and verification must come from the authorized browser extension.",
            },
            "task": safe_task,
        })

    raise HTTPException(404, detail="Tool unavailable")


def _tag_task_ownership(
    orchestrator: AgenticOrchestrator,
    task: dict[str, Any],
    *,
    session_id: str | None,
    principal_hash: str | None,
) -> dict[str, Any]:
    if not session_id and not principal_hash:
        return task
    meta = dict(task.get("metadata") or {})
    if meta.get("task_origin_actor") == "extension_ui":
        return task
    existing_p = str(meta.get("mcp_principal_hash") or "")
    existing_s = str(meta.get("mcp_session_id") or "")
    if (existing_p and existing_p != (principal_hash or "")) or (existing_s and existing_s != (session_id or "")):
        return task
    meta["mcp_session_id"] = session_id or ""
    meta["mcp_principal_hash"] = principal_hash or ""
    try:
        updated = orchestrator.store.update_task(
            task["id"],
            metadata=meta,
            expected_revision=task.get("revision"),
        )
        return updated or task
    except AgentTaskConflictError:
        return orchestrator.store.get_task(task["id"]) or task


def execute_mcp_tool(
    name: str,
    arguments: dict[str, Any],
    *,
    orchestrator: AgenticOrchestrator,
    audit: McpAuditStore,
    groq_configured: bool = False,
    session_id: str | None = None,
    principal_hash: str | None = None,
    oauth_scopes: list[str] | None = None,
    diagnostics: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Validate and execute one strictly scoped MCP tool call synchronously."""
    _authorize_mcp_tool_call(name, audit=audit, oauth_scopes=oauth_scopes)
    if name == "assistant_propose_plan":
        if not env_flag("AGENTIC_V3_ENABLED", False):
            raise HTTPException(409, detail={"code": "agentic_disabled", "message": "Enable AGENTIC_V3_ENABLED before proposing plans."})
        parsed = ProposePlanArgs.model_validate(arguments)
        try:
            validate_goal_policy(parsed.goal, parsed.url)
            task = orchestrator.create_and_plan(
                CreateTaskRequest(
                    goal=parsed.goal,
                    url=parsed.url,
                    privacy_mode=parsed.privacy_mode,
                    requires_vision=False,
                    dom_snapshot=sanitize_transport_payload(parsed.dom_snapshot),
                ),
                groq_configured=groq_configured,
                principal_hash=principal_hash,
            )
            task = _tag_task_ownership(orchestrator, task, session_id=session_id, principal_hash=principal_hash)
        except (ValueError, RuntimeError) as exc:
            audit.record(tool_name=name, origin="", status="rejected", summary={"error": str(exc)})
            raise HTTPException(422, detail={"code": "plan_rejected", "message": str(exc)}) from exc
        audit.record(
            tool_name=name,
            origin=task["origin"],
            status="ok",
            summary={"task_id": task["id"], "steps": len(task["plan"]["steps"]), "state": task["state"]},
        )
        return _safe_mcp_payload(task)
    if name == "assistant_request_recovery":
        raise HTTPException(400, detail={"code": "async_required", "message": "assistant_request_recovery requires async execution."})
    return _execute_mcp_non_plan_sync_tool(
        name,
        arguments,
        orchestrator=orchestrator,
        audit=audit,
        groq_configured=groq_configured,
        session_id=session_id,
        principal_hash=principal_hash,
        oauth_scopes=oauth_scopes,
        diagnostics=diagnostics,
    )


async def execute_mcp_tool_async(
    name: str,
    arguments: dict[str, Any],
    *,
    orchestrator: AgenticOrchestrator,
    audit: McpAuditStore,
    groq_configured: bool = False,
    groq_caller=None,
    ollama_caller=None,
    session_id: str | None = None,
    principal_hash: str | None = None,
    oauth_scopes: list[str] | None = None,
    diagnostics: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Async MCP tool execution enabling live AI planning & recovery while preserving security boundaries."""
    _authorize_mcp_tool_call(name, audit=audit, oauth_scopes=oauth_scopes)
    if name == "assistant_propose_plan":
        if not env_flag("AGENTIC_V3_ENABLED", False):
            raise HTTPException(409, detail={"code": "agentic_disabled", "message": "Enable AGENTIC_V3_ENABLED before proposing plans."})
        parsed = ProposePlanArgs.model_validate(arguments)
        try:
            validate_goal_policy(parsed.goal, parsed.url)
            task = await orchestrator.create_and_plan_async(
                CreateTaskRequest(
                    goal=parsed.goal,
                    url=parsed.url,
                    privacy_mode=parsed.privacy_mode,
                    requires_vision=False,
                    dom_snapshot=sanitize_transport_payload(parsed.dom_snapshot),
                ),
                groq_configured=groq_configured,
                groq_caller=groq_caller or orchestrator.groq_caller,
                ollama_caller=ollama_caller or orchestrator.ollama_caller,
                principal_hash=principal_hash,
            )
            task = _tag_task_ownership(orchestrator, task, session_id=session_id, principal_hash=principal_hash)
        except (ValueError, RuntimeError) as exc:
            audit.record(tool_name=name, origin="", status="rejected", summary={"error": str(exc)})
            raise HTTPException(422, detail={"code": "plan_rejected", "message": str(exc)}) from exc
        audit.record(
            tool_name=name,
            origin=task["origin"],
            status="ok",
            summary={"task_id": task["id"], "steps": len(task["plan"]["steps"]), "state": task["state"]},
        )
        return _safe_mcp_payload(task)

    if name == "assistant_request_recovery":
        if not env_flag("AGENTIC_V3_ENABLED", False):
            raise HTTPException(409, detail={"code": "agentic_disabled", "message": "Enable AGENTIC_V3_ENABLED before requesting recovery."})
        parsed = RequestRecoveryArgs.model_validate(arguments)
        _require_owned_task(
            orchestrator, audit, tool_name=name, task_id=parsed.task_id, session_id=session_id, principal_hash=principal_hash
        )
        try:
            recovered = await orchestrator.recover_task_async(
                parsed.task_id,
                RecoverTaskRequest(
                    origin=parsed.origin,
                    page_url=parsed.page_url,
                    fresh_dom_snapshot=sanitize_transport_payload(parsed.fresh_dom_snapshot),
                    reason=parsed.reason,
                ),
                groq_configured=groq_configured,
                groq_caller=groq_caller or orchestrator.groq_caller,
                ollama_caller=ollama_caller or orchestrator.ollama_caller,
            )
        except (ValueError, RuntimeError) as exc:
            audit.record(tool_name=name, origin="", status="rejected", summary={"task_id": parsed.task_id, "error": str(exc)})
            raise HTTPException(422, detail={"code": "recovery_rejected", "message": str(exc)}) from exc
        audit.record(
            tool_name=name,
            origin=recovered["origin"],
            status="ok",
            summary={"task_id": recovered["id"], "state": recovered["state"], "plan_version": recovered["plan"].get("plan_version")},
        )
        return _safe_mcp_payload({
            "id": recovered["id"],
            "state": recovered["state"],
            "plan": recovered["plan"],
            "requires_new_approval": recovered["state"] == "AWAITING_APPROVAL",
            "error": recovered.get("error") or "",
        })

    return _execute_mcp_non_plan_sync_tool(
        name,
        arguments,
        orchestrator=orchestrator,
        audit=audit,
        groq_configured=groq_configured,
        session_id=session_id,
        principal_hash=principal_hash,
        oauth_scopes=oauth_scopes,
        diagnostics=diagnostics,
    )


def _rpc_error_response(
    req_id: Any,
    code: int,
    message: str,
    *,
    http_status: int = 200,
    data: Any = None,
    headers: dict[str, str] | None = None,
) -> JSONResponse:
    err: dict[str, Any] = {"code": code, "message": sanitize_data(message, configured_secrets())}
    if data is not None:
        err["data"] = sanitize_data(data, configured_secrets())
    return JSONResponse(
        content={"jsonrpc": "2.0", "id": req_id, "error": err},
        status_code=http_status,
        headers=headers or {},
    )


def _format_mcp_success_response(
    payload: dict[str, Any],
    *,
    wants_sse: bool,
    headers: dict[str, str] | None = None,
) -> Response:
    resp_headers = dict(headers or {})
    if wants_sse:
        resp_headers.setdefault("Cache-Control", "no-store")
        body = f"event: message\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"
        return Response(content=body, status_code=200, media_type="text/event-stream", headers=resp_headers)
    return JSONResponse(content=payload, status_code=200, headers=resp_headers)


def create_mcp_well_known_router() -> APIRouter:
    """RFC 9728 Protected Resource Metadata discovery router (disabled by default)."""
    well_known = APIRouter(tags=["mcp-auth-metadata"])

    def _build_protected_resource_metadata(request: Request) -> dict[str, Any]:
        if not env_flag("MCP_SERVER_ENABLED", False):
            raise HTTPException(status_code=404, detail="Not Found")
        host = (request.headers.get("host") or "127.0.0.1:8000").strip()
        scheme = "https" if is_trusted_https_request(request, host) else "http"
        issuer = os.getenv("MCP_OAUTH_ISSUER", "").strip().rstrip("/")
        if issuer.startswith("https://"):
            auth_servers = [issuer]
        elif is_mcp_oauth_enabled():
            auth_servers = [oauth_issuer_for_request(request)]
        else:
            auth_servers = []
        scopes = (
            list(supported_mcp_oauth_scopes())
            if (is_mcp_oauth_enabled() or is_mcp_read_only_mode())
            else ["mcp:read", "mcp:plan", "mcp:task"]
        )
        return {
            "resource": f"{scheme}://{host}/mcp",
            "authorization_servers": auth_servers,
            "bearer_methods_supported": ["header"],
            "scopes_supported": scopes,
            "read_only_mode": is_mcp_read_only_mode(),
            "auth_mode": "oauth2_or_static_bearer" if auth_servers else "static_bearer_token",
        }

    @well_known.get("/.well-known/oauth-protected-resource")
    def oauth_protected_resource_metadata(request: Request):
        return _build_protected_resource_metadata(request)

    @well_known.get("/.well-known/oauth-protected-resource/mcp")
    def oauth_protected_resource_metadata_mcp(request: Request):
        return _build_protected_resource_metadata(request)

    return well_known


def create_mcp_router(
    orchestrator_provider=None,
    groq_configured_provider=None,
    groq_caller=None,
    ollama_caller=None,
    backend_version_provider=None,
) -> APIRouter:
    """Create the default-disabled, Bearer-authenticated /mcp Streamable HTTP & legacy APIRouter."""
    default_orchestrator = AgenticOrchestrator(
        groq_caller=groq_caller,
        ollama_caller=ollama_caller,
        groq_configured_provider=groq_configured_provider,
    )

    def get_orchestrator() -> AgenticOrchestrator:
        return orchestrator_provider() if orchestrator_provider else default_orchestrator

    def require_mcp_access(request: Request) -> None:
        if not env_flag("MCP_SERVER_ENABLED", False):
            raise HTTPException(status_code=404, detail="Not Found")
        req_state = getattr(request, "state", None)
        if req_state is not None and getattr(req_state, "mcp_oauth_context", None):
            req_state.mcp_authentication = {"authenticated": True, "method": "oauth"}
            return
        auth_hdr = request.headers.get("authorization", "")
        scheme, _, supplied = auth_hdr.partition(" ")
        if scheme.lower() == "bearer" and supplied:
            oauth_ctx = verify_oauth_access_token(supplied, get_orchestrator().store)
            if oauth_ctx is not None:
                if req_state is not None:
                    req_state.mcp_oauth_context = oauth_ctx
                    req_state.mcp_authentication = {"authenticated": True, "method": "oauth"}
                return
        try:
            require_bearer_token(
                auth_hdr,
                "MCP_API_TOKEN",
                label="MCP",
            )
            if req_state is not None:
                req_state.mcp_authentication = {"authenticated": True, "method": "static_bearer"}
        except HTTPException as exc:
            oauth_ready = is_mcp_oauth_enabled() and bool(os.getenv("MCP_OAUTH_ADMIN_PASSWORD", "").strip())
            if exc.status_code == 503 and oauth_ready:
                raise HTTPException(
                    status_code=401,
                    detail={"code": "unauthorized", "message": "MCP authorization credential is missing or invalid."},
                ) from exc
            raise

    def _runtime_version() -> str:
        return str(backend_version_provider()) if backend_version_provider else DEFAULT_BACKEND_VERSION

    def _request_diagnostics(request: Request) -> dict[str, Any]:
        return {"version": _runtime_version(), "authentication": getattr(request.state, "mcp_authentication", {})}

    def _request_principal_and_scopes(request: Request) -> tuple[str, list[str] | None]:
        req_state = getattr(request, "state", None)
        oauth_ctx = getattr(req_state, "mcp_oauth_context", None) if req_state is not None else None
        if isinstance(oauth_ctx, dict) and oauth_ctx.get("principal_hash"):
            return str(oauth_ctx["principal_hash"]), list(oauth_ctx.get("scopes") or [])
        return _hash_principal(request.headers.get("authorization", "")), None

    router = APIRouter(
        prefix="/mcp",
        tags=["mcp"],
        dependencies=[Depends(require_mcp_access)],
    )

    @router.post("")
    async def mcp_streamable_post(request: Request, orch: AgenticOrchestrator = Depends(get_orchestrator)):
        accept_header = (request.headers.get("accept") or "").strip().lower()
        if accept_header and not any(tok in accept_header for tok in ("application/json", "text/event-stream", "*/*", "application/*")):
            return _rpc_error_response(
                None,
                -32600,
                "Accept header must allow application/json or text/event-stream.",
                http_status=406,
            )
        wants_sse = (
            "text/event-stream" in accept_header
            and "application/json" not in accept_header
            and "*/*" not in accept_header
        )

        max_bytes = _mcp_max_payload_bytes()
        content_len = request.headers.get("content-length")
        if content_len:
            try:
                if int(content_len) > max_bytes:
                    raise HTTPException(413, detail={"code": "payload_too_large", "message": "MCP request payload exceeds size limit."})
            except ValueError:
                pass
        chunks: list[bytes] = []
        total_read = 0
        async for chunk in request.stream():
            total_read += len(chunk)
            if total_read > max_bytes:
                raise HTTPException(413, detail={"code": "payload_too_large", "message": "MCP request payload exceeds size limit."})
            chunks.append(chunk)
        raw_body = b"".join(chunks)

        try:
            parsed_json = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return _rpc_error_response(None, -32700, "Parse error: invalid JSON payload.", http_status=400)

        if not isinstance(parsed_json, dict) or parsed_json.get("jsonrpc") != "2.0" or not isinstance(parsed_json.get("method"), str):
            req_id = parsed_json.get("id") if isinstance(parsed_json, dict) else None
            return _rpc_error_response(req_id, -32600, "Invalid Request: expected JSON-RPC 2.0 object.", http_status=400)

        req_id = parsed_json.get("id")
        method = parsed_json["method"].strip()
        params = parsed_json.get("params")
        if params is None:
            params = {}
        elif not isinstance(params, dict):
            return _rpc_error_response(req_id, -32602, "Invalid params: expected JSON object.", http_status=400)

        header_version = (request.headers.get("mcp-protocol-version") or "").strip()
        if header_version and header_version not in MCP_SUPPORTED_PROTOCOL_VERSIONS:
            return _rpc_error_response(
                req_id,
                -32602,
                "Unsupported MCP-Protocol-Version header.",
                http_status=400,
                data={"requested": header_version, "supported": list(MCP_SUPPORTED_PROTOCOL_VERSIONS)},
            )
        meta_obj = params.get("_meta") if isinstance(params.get("_meta"), dict) else {}
        meta_version = str(meta_obj.get("io.modelcontextprotocol/protocolVersion") or "").strip()
        if header_version and meta_version and header_version != meta_version:
            return _rpc_error_response(
                req_id,
                -32602,
                "MCP-Protocol-Version header does not match _meta protocolVersion.",
                http_status=400,
            )

        principal_hash, oauth_scopes = _request_principal_and_scopes(request)
        req_origin = (request.headers.get("origin") or "").strip()

        try:
            with orch.store.session():
                # 1. Initialization
                if method == "initialize":
                    if req_id is None:
                        return _rpc_error_response(None, -32600, "initialize request must include an id.", http_status=400)
                    requested_version = str(params.get("protocolVersion") or "").strip()
                    if requested_version not in MCP_SUPPORTED_PROTOCOL_VERSIONS:
                        return _rpc_error_response(
                            req_id,
                            -32602,
                            "Unsupported protocol version.",
                            http_status=400,
                            data={"requested": requested_version, "supported": list(MCP_SUPPORTED_PROTOCOL_VERSIONS)},
                        )
                    if header_version and header_version != requested_version:
                        return _rpc_error_response(
                            req_id,
                            -32602,
                            "MCP-Protocol-Version header conflicts with initialize params.protocolVersion.",
                            http_status=400,
                        )
                    session_id = secrets.token_urlsafe(24)
                    client_info = params.get("clientInfo") if isinstance(params.get("clientInfo"), dict) else {}
                    is_stateless_era = requested_version not in MCP_SESSION_PROTOCOL_VERSIONS
                    orch.store.create_mcp_session(
                        session_id=session_id,
                        principal_hash=principal_hash,
                        origin=req_origin,
                        protocol_version=requested_version,
                        initialized=is_stateless_era,
                        client_info=client_info,
                        ttl_seconds=_mcp_session_ttl_seconds(),
                        max_sessions=MCP_MAX_SESSIONS,
                    )
                    init_payload = {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "protocolVersion": requested_version,
                            "capabilities": {"tools": {"listChanged": False}},
                            "serverInfo": {
                                "name": "browser-assistant-mcp",
                                "title": "Browser Assistant Standard MCP Server",
                                "version": _runtime_version(),
                            },
                            "instructions": (
                                "Scoped Browser Assistant MCP server. Plans always require explicit Chrome extension UI approval; "
                                "credentials, cookies, shell execution, arbitrary JavaScript, and restricted assessments are forbidden."
                            ),
                        },
                    }
                    return _format_mcp_success_response(
                        init_payload,
                        wants_sse=wants_sse,
                        headers={"Mcp-Session-Id": session_id, "MCP-Protocol-Version": requested_version},
                    )

                # 2. Validate active session (unless stateless 2026-07-28 mode without session header)
                sid = (request.headers.get("mcp-session-id") or "").strip()
                session: dict[str, Any] | None = None
                effective_version = header_version or "2026-07-28"
                if sid:
                    session, expired = orch.store.lookup_mcp_session(sid, touch=True, ttl_seconds=_mcp_session_ttl_seconds())
                    if session is None:
                        return _rpc_error_response(
                            req_id,
                            -32001,
                            "MCP session expired." if expired else "MCP session not found.",
                            http_status=404,
                        )
                    if session["principal_hash"] != principal_hash:
                        return _rpc_error_response(
                            req_id,
                            -32002,
                            "MCP session credential principal mismatch.",
                            http_status=403,
                        )
                    if session["origin"] and req_origin != session["origin"]:
                        return _rpc_error_response(
                            req_id,
                            -32002,
                            "MCP session origin mismatch.",
                            http_status=403,
                        )
                    if header_version and header_version != session["protocol_version"]:
                        return _rpc_error_response(
                            req_id,
                            -32602,
                            "MCP-Protocol-Version header does not match negotiated session version.",
                            http_status=400,
                        )
                    effective_version = session["protocol_version"]
                else:
                    if header_version != "2026-07-28":
                        return _rpc_error_response(
                            req_id,
                            -32600,
                            "Mcp-Session-Id header is required for session-based MCP requests.",
                            http_status=400,
                        )

                session_headers = {"MCP-Protocol-Version": effective_version}
                if sid:
                    session_headers["Mcp-Session-Id"] = sid

                # 3. Notifications (no id required; 202 Accepted)
                if method == "notifications/initialized":
                    if sid:
                        orch.store.mark_mcp_session_initialized(sid)
                    return Response(status_code=202, headers=session_headers)

                def _req_claim_key(value: Any) -> str:
                    if value is None or isinstance(value, bool) or not isinstance(value, (str, int)):
                        return ""
                    return f"{type(value).__name__}:{value}"

                if method == "notifications/cancelled":
                    target_req = params.get("requestId")
                    task_id_param = str(params.get("taskId") or "").strip()
                    mapped_task = ""
                    if sid and target_req is not None:
                        req_key = _req_claim_key(target_req)
                        if req_key:
                            mapped_task = orch.store.get_mcp_request_task_id(sid, req_key)
                            orch.store.finish_mcp_request(sid, req_key, status="cancelled", task_id=mapped_task or task_id_param)
                    cancel_tid = task_id_param or mapped_task
                    if cancel_tid and env_flag("AGENTIC_V3_ENABLED", False):
                        task_obj = orch.store.get_task(cancel_tid)
                        if task_obj:
                            meta = task_obj.get("metadata") or {}
                            owner_p = str(meta.get("mcp_principal_hash") or "")
                            owner_s = str(meta.get("mcp_session_id") or "")
                            owner_actor = str(meta.get("task_origin_actor") or "")
                            can_cancel = (
                                owner_actor != "extension_ui"
                                and ((not principal_hash and not owner_p) or (bool(principal_hash) and owner_p == principal_hash))
                                and (not owner_s or (sid and owner_s == sid))
                            )
                            if can_cancel:
                                try:
                                    orch.cancel_task(cancel_tid)
                                except HTTPException:
                                    pass
                    return Response(status_code=202, headers=session_headers)

                if session is not None and method != "ping" and effective_version in MCP_SESSION_PROTOCOL_VERSIONS and not session["initialized"]:
                    return _rpc_error_response(
                        req_id,
                        -32600,
                        "MCP session is not initialized; send notifications/initialized before calling methods.",
                        http_status=400,
                        headers=session_headers,
                    )

                claim_key = _req_claim_key(req_id) if (sid and req_id is not None and method in {"ping", "tools/list", "tools/call"}) else ""
                if claim_key:
                    claim_status = orch.store.claim_mcp_request(sid, claim_key)
                    if claim_status == "cancelled":
                        return _rpc_error_response(req_id, -32800, "MCP request was cancelled.", http_status=200, headers=session_headers)
                    if claim_status in {"inflight", "duplicate"}:
                        return _rpc_error_response(
                            req_id,
                            -32600,
                            "Duplicate or already-in-flight JSON-RPC request id within session.",
                            http_status=409 if claim_status == "inflight" else 400,
                            headers=session_headers,
                        )

                if method == "ping":
                    if claim_key:
                        orch.store.finish_mcp_request(sid, claim_key, status="completed")
                    return _format_mcp_success_response({"jsonrpc": "2.0", "id": req_id, "result": {}}, wants_sse=wants_sse, headers=session_headers)

                if method == "tools/list":
                    if claim_key:
                        orch.store.finish_mcp_request(sid, claim_key, status="completed")
                    return _format_mcp_success_response(
                        {"jsonrpc": "2.0", "id": req_id, "result": {"tools": visible_mcp_tools()}},
                        wants_sse=wants_sse,
                        headers=session_headers,
                    )

            # tools/call or unknown method proceeds outside the short sync DB session so await calls do not hold thread-local SQLite handles.
            produced_task_id = ""
            try:
                if method == "tools/call":
                    tool_name = params.get("name")
                    arguments = params.get("arguments")
                    if arguments is None:
                        arguments = {}
                    if not isinstance(tool_name, str) or not isinstance(arguments, dict):
                        return _rpc_error_response(
                            req_id,
                            -32602,
                            "tools/call requires string name and object arguments.",
                            http_status=400,
                            headers=session_headers,
                        )
                    if tool_name not in _TOOL_NAMES:
                        McpAuditStore(orch.store).record(tool_name=tool_name, origin="", status="rejected", summary={"reason": "unknown_tool"})
                        return _rpc_error_response(
                            req_id,
                            -32602,
                            f"Unknown MCP tool: {tool_name}",
                            http_status=400,
                            headers=session_headers,
                        )

                    audit = McpAuditStore(orch.store)
                    groq_ok = bool(groq_configured_provider()) if groq_configured_provider else False
                    mutating_tools = {"assistant_propose_plan", "assistant_request_recovery"}
                    try:
                        raw_res = await execute_mcp_tool_async(
                            tool_name,
                            arguments,
                            orchestrator=orch,
                            audit=audit,
                            groq_configured=groq_ok,
                            groq_caller=groq_caller,
                            ollama_caller=ollama_caller,
                            session_id=sid or None,
                            principal_hash=principal_hash,
                            oauth_scopes=oauth_scopes,
                            diagnostics=_request_diagnostics(request),
                        )
                        if tool_name in mutating_tools and isinstance(raw_res, dict) and raw_res.get("id"):
                            produced_task_id = str(raw_res["id"])
                        elif tool_name == "assistant_request_recovery":
                            produced_task_id = str(arguments.get("task_id") or "")
                        if claim_key and orch.store.get_mcp_request_status(sid, claim_key) == "cancelled":
                            if produced_task_id and tool_name in mutating_tools:
                                try:
                                    orch.cancel_task(produced_task_id)
                                except HTTPException:
                                    pass
                            return _rpc_error_response(req_id, -32800, "MCP request was cancelled during execution.", http_status=200, headers=session_headers)

                        safe_res = _safe_mcp_payload(raw_res)
                        call_payload = {
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": {
                                "content": [{"type": "text", "text": json.dumps(safe_res, ensure_ascii=False)}],
                                "structuredContent": safe_res,
                                "isError": False,
                            },
                        }
                        return _format_mcp_success_response(call_payload, wants_sse=wants_sse, headers=session_headers)
                    except ValidationError as exc:
                        return _rpc_error_response(
                            req_id,
                            -32602,
                            f"Invalid tool arguments: {exc.errors()[0].get('msg', 'schema validation failed')}",
                            http_status=400,
                            headers=session_headers,
                        )
                    except HTTPException as exc:
                        err_obj = _safe_mcp_payload(
                            exc.detail if isinstance(exc.detail, dict) else {"code": "tool_error", "message": str(exc.detail)}
                        )
                        return _format_mcp_success_response(
                            {
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "result": {
                                    "content": [{"type": "text", "text": json.dumps(err_obj, ensure_ascii=False)}],
                                    "structuredContent": err_obj,
                                    "isError": True,
                                },
                            },
                            wants_sse=wants_sse,
                            headers=session_headers,
                        )
            finally:
                if claim_key:
                    orch.store.finish_mcp_request(sid, claim_key, status="completed", task_id=produced_task_id)

            if req_id is None:
                return Response(status_code=202, headers=session_headers)
            return _rpc_error_response(req_id, -32601, f"Unsupported MCP method: {method}", http_status=404, headers=session_headers)

        except AgentTaskConflictError as exc:
            return _rpc_error_response(req_id, -32009, str(exc), http_status=409)
        except AgentMemoryUnavailableError:
            raise HTTPException(
                503,
                detail={"code": "agent_memory_unavailable", "message": "Agentic memory storage is temporarily unavailable."},
            )

    @router.get("")
    def mcp_streamable_get():
        return JSONResponse(
            status_code=405,
            headers={"Allow": "POST, DELETE, OPTIONS"},
            content={"detail": {"code": "method_not_allowed", "message": "Server-initiated unsolicited GET SSE streams are disabled; use POST /mcp."}},
        )

    @router.delete("")
    def mcp_streamable_delete(request: Request, orch: AgenticOrchestrator = Depends(get_orchestrator)):
        sid = (request.headers.get("mcp-session-id") or "").strip()
        if not sid:
            raise HTTPException(400, detail={"code": "missing_session_id", "message": "Mcp-Session-Id header is required."})
        principal_hash, _oauth_scopes = _request_principal_and_scopes(request)
        try:
            session, expired = orch.store.lookup_mcp_session(sid, touch=False)
            if session is None:
                raise HTTPException(
                    404,
                    detail={"code": "session_expired" if expired else "session_not_found", "message": "MCP session expired or not found."},
                )
            if session["principal_hash"] != principal_hash:
                raise HTTPException(403, detail={"code": "session_forbidden", "message": "MCP session belongs to another principal."})
            req_origin = (request.headers.get("origin") or "").strip()
            if session["origin"] and req_origin != session["origin"]:
                raise HTTPException(403, detail={"code": "session_origin_mismatch", "message": "MCP session origin mismatch."})
            orch.store.delete_mcp_session(sid)
            return Response(status_code=204)
        except AgentMemoryUnavailableError as exc:
            raise HTTPException(
                503,
                detail={"code": "agent_memory_unavailable", "message": "Agentic memory storage is temporarily unavailable."},
            ) from exc

    # Preserved legacy Phase 2/3 REST/RPC routes
    @router.get("/tools")
    def list_tools():
        return {"tools": visible_mcp_tools()}

    @router.post("/call")
    async def call_tool(
        req: McpCallRequest,
        request: Request,
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        try:
            audit = McpAuditStore(orch.store)
            groq_ok = bool(groq_configured_provider()) if groq_configured_provider else False
            principal_hash, oauth_scopes = _request_principal_and_scopes(request)
            result = await execute_mcp_tool_async(
                req.name,
                req.arguments,
                orchestrator=orch,
                audit=audit,
                groq_configured=groq_ok,
                groq_caller=groq_caller,
                ollama_caller=ollama_caller,
                principal_hash=principal_hash or None,
                oauth_scopes=oauth_scopes,
                diagnostics=_request_diagnostics(request),
            )
            return {"tool": req.name, "result": _safe_mcp_payload(result)}
        except AgentTaskConflictError as exc:
            raise HTTPException(409, detail={"code": "task_conflict", "message": str(exc)}) from exc
        except ValidationError as exc:
            raise HTTPException(422, detail={"code": "invalid_arguments", "message": exc.errors()[0].get("msg", "Invalid arguments")}) from exc
        except AgentMemoryUnavailableError as exc:
            raise HTTPException(
                503,
                detail={"code": "agent_memory_unavailable", "message": "Agentic memory storage is temporarily unavailable."},
            ) from exc

    @router.post("/rpc")
    async def json_rpc(
        req: JsonRpcRequest,
        request: Request,
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        try:
            audit = McpAuditStore(orch.store)
            if req.method == "tools/list":
                return {"jsonrpc": "2.0", "id": req.id, "result": {"tools": visible_mcp_tools()}}
            if req.method == "tools/call":
                name = req.params.get("name")
                arguments = req.params.get("arguments") or {}
                if not isinstance(name, str) or not isinstance(arguments, dict):
                    raise HTTPException(422, detail={"code": "invalid_params", "message": "tools/call requires string name and object arguments."})
                groq_ok = bool(groq_configured_provider()) if groq_configured_provider else False
                principal_hash, oauth_scopes = _request_principal_and_scopes(request)
                result = await execute_mcp_tool_async(
                    name,
                    arguments,
                    orchestrator=orch,
                    audit=audit,
                    groq_configured=groq_ok,
                    groq_caller=groq_caller,
                    ollama_caller=ollama_caller,
                    principal_hash=principal_hash or None,
                    oauth_scopes=oauth_scopes,
                    diagnostics=_request_diagnostics(request),
                )
                safe_result = _safe_mcp_payload(result)
                return {
                    "jsonrpc": "2.0",
                    "id": req.id,
                    "result": {"content": [{"type": "json", "json": safe_result}], "structuredContent": safe_result, "isError": False},
                }
            raise HTTPException(404, detail={"code": "method_not_found", "message": f"Unsupported MCP method: {req.method}"})
        except AgentTaskConflictError as exc:
            raise HTTPException(409, detail={"code": "task_conflict", "message": str(exc)}) from exc
        except ValidationError as exc:
            raise HTTPException(422, detail={"code": "invalid_arguments", "message": exc.errors()[0].get("msg", "Invalid arguments")}) from exc
        except AgentMemoryUnavailableError as exc:
            raise HTTPException(
                503,
                detail={"code": "agent_memory_unavailable", "message": "Agentic memory storage is temporarily unavailable."},
            ) from exc

    @router.get("/audit")
    def get_audit(
        request: Request,
        limit: int = Query(default=20, ge=1, le=100),
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        _principal_hash, oauth_scopes = _request_principal_and_scopes(request)
        if oauth_scopes is not None and "mcp:task" not in oauth_scopes:
            raise HTTPException(
                403,
                detail={"code": "insufficient_scope", "message": "Audit log access requires mcp:task scope or static bearer authorization."},
            )
        try:
            audit = McpAuditStore(orch.store)
            return {"items": audit.list_recent(limit=limit)}
        except AgentMemoryUnavailableError as exc:
            raise HTTPException(
                503,
                detail={"code": "agent_memory_unavailable", "message": "Agentic memory storage is temporarily unavailable."},
            ) from exc

    return router
