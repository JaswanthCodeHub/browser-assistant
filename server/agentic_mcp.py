"""Default-disabled, Bearer-authenticated loopback MCP router for Browser Assistant V3."""
from datetime import datetime, timezone
import json
import sqlite3
from typing import Any, Literal
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field

from agentic_memory import AgentMemoryStore, extract_origin, sanitize_origin_url
from agentic_orchestrator import (
    AgenticOrchestrator,
    ApproveTaskRequest,
    CreateTaskRequest,
    StepObservationRequest,
)
from agentic_planner import TaskPlan, validate_goal_policy
from agentic_transport import LocalExtensionTransport, active_browser_transport, sanitize_transport_payload
from local_security import configured_secrets, env_flag, require_bearer_token, sanitize_data


MCP_TOOLS: list[dict[str, Any]] = [
    {
        "name": "assistant_get_status",
        "description": "Read non-sensitive Browser Assistant Agentic and MCP availability status.",
        "risk_tier": "READ_ONLY",
        "inputSchema": {
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        },
    },
    {
        "name": "assistant_inspect_page_summary",
        "description": "Summarize sanitized, non-credential page structure for an authorized URL.",
        "risk_tier": "READ_ONLY",
        "inputSchema": {
            "type": "object",
            "required": ["url"],
            "properties": {
                "url": {"type": "string", "minLength": 4, "maxLength": 2048},
                "dom_snapshot": {"type": "object"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "assistant_propose_plan",
        "description": "Create a bounded, risk-tiered step plan awaiting explicit human approval.",
        "risk_tier": "READ_ONLY",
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
    },
    {
        "name": "assistant_run_approved_step",
        "description": "Approve and verify a single step of an existing plan; requires trusted_user_approval=true.",
        "risk_tier": "STATE_MUTATING_SAFE",
        "inputSchema": {
            "type": "object",
            "required": ["task_id", "step_id", "origin", "trusted_user_approval"],
            "properties": {
                "task_id": {"type": "string", "minLength": 1, "maxLength": 64},
                "step_id": {"type": "string", "minLength": 1, "maxLength": 32},
                "origin": {"type": "string", "minLength": 4, "maxLength": 256},
                "trusted_user_approval": {"type": "boolean"},
                "before_snapshot": {"type": "object"},
                "after_snapshot": {"type": "object"},
            },
            "additionalProperties": False,
        },
    },
]

_TOOL_NAMES = frozenset(tool["name"] for tool in MCP_TOOLS)


class InspectSummaryArgs(BaseModel):
    url: str = Field(min_length=4, max_length=2048)
    dom_snapshot: dict[str, Any] = Field(default_factory=dict)


class ProposePlanArgs(BaseModel):
    goal: str = Field(min_length=3, max_length=2000)
    url: str = Field(min_length=4, max_length=2048)
    privacy_mode: Literal["local_only", "cloud_allowed"] = "cloud_allowed"
    dom_snapshot: dict[str, Any] = Field(default_factory=dict)


class RunApprovedStepArgs(BaseModel):
    task_id: str = Field(min_length=1, max_length=64)
    step_id: str = Field(min_length=1, max_length=32)
    origin: str = Field(min_length=4, max_length=256)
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


class McpAuditStore:
    """Persists sanitized MCP call records inside isolated agent_memory.db."""

    def __init__(self, memory_store: AgentMemoryStore):
        self.memory_store = memory_store

    def initialize(self) -> None:
        self.memory_store.initialize()
        conn = sqlite3.connect(self.memory_store.db_path, timeout=5.0)
        try:
            with conn:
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
        finally:
            conn.close()

    def record(self, *, tool_name: str, origin: str, status: str, summary: dict[str, Any]) -> None:
        self.initialize()
        safe_origin = origin or ""
        try:
            if safe_origin:
                safe_origin = extract_origin(sanitize_origin_url(safe_origin))
        except ValueError:
            safe_origin = ""
        safe_summary = sanitize_data(sanitize_transport_payload(summary), configured_secrets())
        conn = sqlite3.connect(self.memory_store.db_path, timeout=5.0)
        try:
            with conn:
                conn.execute(
                    """INSERT INTO mcp_audit_log (tool_name, origin, status, summary_json, created_at)
                       VALUES (?, ?, ?, ?, ?)""",
                    (
                        tool_name,
                        safe_origin,
                        status,
                        json.dumps(safe_summary, ensure_ascii=False),
                        datetime.now(timezone.utc).isoformat(),
                    ),
                )
        finally:
            conn.close()

    def list_recent(self, limit: int = 20) -> list[dict[str, Any]]:
        self.initialize()
        bounded = max(1, min(100, int(limit)))
        conn = sqlite3.connect(self.memory_store.db_path, timeout=5.0)
        conn.row_factory = sqlite3.Row
        try:
            rows = conn.execute(
                "SELECT id, tool_name, origin, status, summary_json, created_at FROM mcp_audit_log ORDER BY id DESC LIMIT ?",
                (bounded,),
            ).fetchall()
        finally:
            conn.close()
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


def execute_mcp_tool(
    name: str,
    arguments: dict[str, Any],
    *,
    orchestrator: AgenticOrchestrator,
    audit: McpAuditStore,
    groq_configured: bool = False,
) -> dict[str, Any]:
    """Validate and execute one strictly scoped MCP tool call with sanitized auditing."""
    if name not in _TOOL_NAMES:
        audit.record(tool_name=name, origin="", status="rejected", summary={"reason": "unknown_tool"})
        raise HTTPException(404, detail={"code": "unknown_mcp_tool", "message": f"Unknown MCP tool: {name}"})

    transport = active_browser_transport()

    if name == "assistant_get_status":
        if arguments:
            raise HTTPException(422, detail={"code": "invalid_arguments", "message": "assistant_get_status accepts no arguments."})
        result = {
            "mcp_enabled": True,
            "agentic_v3_enabled": env_flag("AGENTIC_V3_ENABLED", False),
            "transport": transport.capabilities(),
            "tools": [t["name"] for t in MCP_TOOLS],
        }
        audit.record(tool_name=name, origin="", status="ok", summary={"transport": transport.transport_kind})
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
            )
        except ValueError as exc:
            audit.record(tool_name=name, origin="", status="rejected", summary={"error": str(exc)})
            raise HTTPException(422, detail={"code": "plan_rejected", "message": str(exc)}) from exc
        audit.record(
            tool_name=name,
            origin=task["origin"],
            status="ok",
            summary={"task_id": task["id"], "steps": len(task["plan"]["steps"])},
        )
        return task

    if name == "assistant_run_approved_step":
        if not env_flag("AGENTIC_V3_ENABLED", False):
            raise HTTPException(409, detail={"code": "agentic_disabled", "message": "Enable AGENTIC_V3_ENABLED before running steps."})
        parsed = RunApprovedStepArgs.model_validate(arguments)
        if parsed.trusted_user_approval is not True:
            audit.record(
                tool_name=name,
                origin=parsed.origin,
                status="denied",
                summary={"task_id": parsed.task_id, "step_id": parsed.step_id, "reason": "missing_user_approval"},
            )
            raise HTTPException(
                403,
                detail={"code": "approval_required", "message": "Interactive user approval (trusted_user_approval=true) is mandatory."},
            )
        task = orchestrator.store.get_task(parsed.task_id)
        if not task:
            raise HTTPException(404, detail={"code": "task_not_found", "message": "Agentic task not found."})
        if task["state"] == "AWAITING_APPROVAL":
            task = orchestrator.approve_task(
                parsed.task_id,
                ApproveTaskRequest(
                    origin=parsed.origin,
                    approved_step_ids=[parsed.step_id],
                    trusted_user_gesture=True,
                ),
            )
        plan = TaskPlan.model_validate(task["plan"])
        step = next((s for s in plan.steps if s.id == parsed.step_id), None)
        if step is None:
            raise HTTPException(422, detail={"code": "invalid_step", "message": f"Step {parsed.step_id} not in plan."})
        dispatch = LocalExtensionTransport().prepare_approved_step(
            task_id=parsed.task_id,
            step=step,
            origin=parsed.origin,
            trusted_user_approval=True,
        )
        outcome = orchestrator.record_step_observation(
            parsed.task_id,
            StepObservationRequest(
                step_id=parsed.step_id,
                origin=parsed.origin,
                attempt=1,
                before_snapshot=sanitize_transport_payload(parsed.before_snapshot),
                after_snapshot=sanitize_transport_payload(parsed.after_snapshot),
            ),
        )
        audit.record(
            tool_name=name,
            origin=task["origin"],
            status="ok",
            summary={"task_id": parsed.task_id, "step_id": parsed.step_id, "decision": outcome["decision"]},
        )
        return {"dispatch": dispatch, **outcome}

    raise HTTPException(404, detail="Tool unavailable")


def create_mcp_router(
    orchestrator_provider=None,
    groq_configured_provider=None,
) -> APIRouter:
    """Create the default-disabled, Bearer-authenticated /mcp/* APIRouter."""
    default_orchestrator = AgenticOrchestrator()

    def get_orchestrator() -> AgenticOrchestrator:
        return orchestrator_provider() if orchestrator_provider else default_orchestrator

    def require_mcp_access(request: Request) -> None:
        if not env_flag("MCP_SERVER_ENABLED", False):
            raise HTTPException(status_code=404, detail="Not Found")
        require_bearer_token(
            request.headers.get("authorization", ""),
            "MCP_API_TOKEN",
            label="MCP",
        )

    router = APIRouter(
        prefix="/mcp",
        tags=["mcp"],
        dependencies=[Depends(require_mcp_access)],
    )

    @router.get("/tools")
    def list_tools():
        return {"tools": MCP_TOOLS}

    @router.post("/call")
    def call_tool(req: McpCallRequest, orch: AgenticOrchestrator = Depends(get_orchestrator)):
        audit = McpAuditStore(orch.store)
        groq_ok = bool(groq_configured_provider()) if groq_configured_provider else False
        result = execute_mcp_tool(
            req.name,
            req.arguments,
            orchestrator=orch,
            audit=audit,
            groq_configured=groq_ok,
        )
        return {"tool": req.name, "result": result}

    @router.post("/rpc")
    def json_rpc(req: JsonRpcRequest, orch: AgenticOrchestrator = Depends(get_orchestrator)):
        audit = McpAuditStore(orch.store)
        if req.method == "tools/list":
            return {"jsonrpc": "2.0", "id": req.id, "result": {"tools": MCP_TOOLS}}
        if req.method == "tools/call":
            name = req.params.get("name")
            arguments = req.params.get("arguments") or {}
            if not isinstance(name, str) or not isinstance(arguments, dict):
                raise HTTPException(422, detail={"code": "invalid_params", "message": "tools/call requires string name and object arguments."})
            groq_ok = bool(groq_configured_provider()) if groq_configured_provider else False
            result = execute_mcp_tool(
                name,
                arguments,
                orchestrator=orch,
                audit=audit,
                groq_configured=groq_ok,
            )
            return {
                "jsonrpc": "2.0",
                "id": req.id,
                "result": {"content": [{"type": "json", "json": result}]},
            }
        raise HTTPException(404, detail={"code": "method_not_found", "message": f"Unsupported MCP method: {req.method}"})

    @router.get("/audit")
    def get_audit(
        limit: int = Query(default=20, ge=1, le=100),
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        audit = McpAuditStore(orch.store)
        return {"items": audit.list_recent(limit=limit)}

    return router
