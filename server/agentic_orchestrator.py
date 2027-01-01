"""Agentic AI orchestrator state machine and /agent/* FastAPI router (disabled by default)."""
import asyncio
from collections import OrderedDict
import hashlib
import hmac
import json
import secrets
import threading
import time
from typing import Any, Awaitable, Callable, Literal
from uuid import uuid4
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field, model_validator

from agentic_memory import (
    AgentMemoryStore,
    AgentMemoryUnavailableError,
    AgentTaskConflictError,
    extract_origin,
    normalize_principal_hash,
    sanitize_memory_text,
    sanitize_origin_url,
)
from agentic_planner import (
    GoalClassification,
    MAX_PLAN_STEPS,
    PlanRequest,
    PlanStep,
    TaskPlan,
    build_plan_messages,
    build_replan_messages,
    classify_goal_intent,
    compact_dom_snapshot,
    create_bounded_plan,
    create_bounded_recovery_plan,
    parse_and_validate_plan,
    reject_privileged_caller_fields,
    validate_goal_policy,
)
from agentic_router import (
    AgenticModelRouter,
    PrivacyPolicyError,
    RouteDecision,
    RouteExecutionMeta,
    RouteRequest,
    get_available_ram_mb,
)
from agentic_verifier import (
    FailureClass,
    classify_failure,
    decide_retry,
    verify_step_postcondition,
    verify_with_advisory_ai,
)
from local_security import configured_secrets, env_flag, require_bearer_token, sanitize_data
from omnimind_client import (
    OmniMindError,
    OmniMindPermissionError,
    OmniMindStdioClient,
)


def _safe_extract_origin(raw_url: str, *, code: str = "invalid_origin") -> str:
    try:
        return extract_origin(sanitize_origin_url(raw_url))
    except ValueError as exc:
        raise HTTPException(422, detail={"code": code, "message": str(exc)}) from exc


def _safe_sanitize_url(raw_url: str, *, code: str = "invalid_url") -> str:
    try:
        return sanitize_origin_url(raw_url)
    except ValueError as exc:
        raise HTTPException(422, detail={"code": code, "message": str(exc)}) from exc


def _hash_task_context(origin: str, page_url: str, plan: dict[str, Any]) -> str:
    payload = {
        "origin": origin,
        "page_url": page_url,
        "steps": [
            {
                "id": s.get("id"),
                "action": s.get("action"),
                "risk_tier": s.get("risk_tier"),
                "target_selector": s.get("target_selector"),
                "target_url": s.get("target_url"),
            }
            for s in (plan.get("steps") or [])
        ],
    }
    return hashlib.sha256(json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()


def _raise_storage_unavailable(exc: AgentMemoryUnavailableError) -> None:
    raise HTTPException(
        503,
        detail={
            "code": "agent_memory_unavailable",
            "message": "Agentic memory storage is temporarily unavailable.",
        },
    ) from exc


TaskState = Literal[
    "IDLE",
    "PLANNING",
    "AWAITING_CLARIFICATION",
    "AWAITING_APPROVAL",
    "EXECUTING",
    "VERIFYING",
    "PAUSED",
    "COMPLETED",
    "CANCELLED",
    "FAILED",
]

VALID_TRANSITIONS: dict[str, set[str]] = {
    "IDLE": {"PLANNING", "CANCELLED"},
    "PLANNING": {"AWAITING_APPROVAL", "AWAITING_CLARIFICATION", "FAILED", "CANCELLED"},
    "AWAITING_CLARIFICATION": {"PLANNING", "CANCELLED", "FAILED"},
    "AWAITING_APPROVAL": {"EXECUTING", "PAUSED", "CANCELLED", "FAILED"},
    "EXECUTING": {"VERIFYING", "AWAITING_APPROVAL", "PAUSED", "CANCELLED", "FAILED"},
    "VERIFYING": {"EXECUTING", "AWAITING_APPROVAL", "COMPLETED", "PAUSED", "CANCELLED", "FAILED"},
    "PAUSED": {"PLANNING", "AWAITING_APPROVAL", "EXECUTING", "CANCELLED", "FAILED"},
    "COMPLETED": set(),
    "CANCELLED": set(),
    "FAILED": set(),
}


def build_task_outcome_report(task: dict[str, Any]) -> dict[str, Any]:
    """Produce a sanitized structured report distinguishing full completion, partial progress, recovery, and blockers."""
    plan = task.get("plan") if isinstance(task.get("plan"), dict) else {}
    steps = plan.get("steps") if isinstance(plan.get("steps"), list) else []
    meta = task.get("metadata") if isinstance(task.get("metadata"), dict) else {}
    recorded = task.get("steps") if isinstance(task.get("steps"), list) else []
    idx = int(task.get("current_step_index") or 0)
    state = str(task.get("state") or "IDLE")

    completed_steps = []
    failed_steps = []
    verification_evidence = []
    for row in recorded:
        entry = {
            "step_id": row.get("step_id"),
            "action": row.get("action"),
            "attempt": row.get("attempt"),
            "status": row.get("status"),
            "postcondition_status": row.get("postcondition_status"),
            "reason": (row.get("details") or {}).get("reason") or (row.get("details") or {}).get("error") or "",
        }
        verification_evidence.append(entry)
        if row.get("status") == "COMPLETED":
            completed_steps.append({"id": row.get("step_id"), "action": row.get("action"), "step_index": row.get("step_index")})
        elif row.get("status") in {"FAILED", "UNVERIFIED"}:
            failed_steps.append(entry)

    completed_ids = {s["id"] for s in completed_steps}
    pending_steps = [
        {"id": s.get("id"), "action": s.get("action"), "risk_tier": s.get("risk_tier")}
        for pos, s in enumerate(steps)
        if pos >= idx and s.get("id") not in completed_ids
    ]

    partial = bool(completed_steps and state in {"PAUSED", "FAILED", "CANCELLED", "AWAITING_APPROVAL"})
    if state == "COMPLETED":
        outcome = "COMPLETED"
    elif partial and state in {"FAILED", "CANCELLED", "PAUSED"}:
        outcome = "PARTIALLY_COMPLETED"
    else:
        outcome = state

    blockers = []
    if task.get("error"):
        blockers.append(str(task["error"]))
    if pending_steps and state in {"FAILED", "CANCELLED", "PAUSED"}:
        blockers.append(f"{len(pending_steps)} planned step(s) remain unexecuted.")

    return {
        "task_id": task.get("id"),
        "goal": task.get("goal"),
        "origin": task.get("origin"),
        "page_url": task.get("page_url"),
        "state": state,
        "revision": int(task.get("revision") or 1),
        "current_plan_version": int(plan.get("plan_version") or meta.get("plan_version") or 1),
        "plan_versions": list(meta.get("plan_versions") or []),
        "completed_verified_steps": completed_steps,
        "pending_steps": pending_steps,
        "failed_steps": failed_steps,
        "verification_evidence": verification_evidence[-20:],
        "recovery_attempts": list(meta.get("recovery_attempts") or []),
        "failure_categories": list(meta.get("failure_categories") or []),
        "provider_selection": {
            "route_provider": meta.get("route_provider"),
            "route_model": meta.get("route_model"),
            "plan_source": meta.get("plan_source"),
            "fallback_used": bool(meta.get("fallback_used")),
            "budgets": dict(meta.get("budgets") or {}),
        },
        "memory_context": dict(meta.get("memory_context_used") or {"count": 0, "experience_ids": [], "privacy_filtered": 0, "retrieval_ms": 0.0}),
        "optimization": {
            "plan_cache_hit": bool(meta.get("plan_cache_hit")),
            "provider_calls_saved": int(meta.get("provider_calls_saved") or 0),
            "dom_compaction": dict(meta.get("dom_compaction") or {}),
        },
        "cancellation_status": {
            "cancelled": state == "CANCELLED",
            "reason": str(task.get("error") or "") if state == "CANCELLED" else "",
        },
        "remaining_blockers": blockers,
        "final_task_outcome": {
            "status": outcome,
            "partial_completion": partial,
            "summary": (
                f"{len(completed_steps)} step(s) verified; state is {outcome}."
            ),
        },
    }


class _PrivilegedGuardModel(BaseModel):
    @model_validator(mode="before")
    @classmethod
    def _reject_caller_privilege_fields(cls, data: Any) -> Any:
        return reject_privileged_caller_fields(data)


class CreateTaskRequest(_PrivilegedGuardModel):
    goal: str = Field(min_length=3, max_length=2000)
    url: str = Field(min_length=4, max_length=2048)
    privacy_mode: Literal["local_only", "cloud_allowed"] = "cloud_allowed"
    requires_vision: bool = False
    dom_snapshot: dict[str, Any] = Field(default_factory=dict)
    idempotency_key: str | None = Field(default=None, min_length=4, max_length=128)
    task_id: str | None = Field(default=None, min_length=4, max_length=64, pattern=r"^[a-zA-Z0-9_-]{4,64}$")
    allow_fallback: bool = True
    latency_budget_ms: int = Field(default=15000, ge=1000, le=60000)
    max_replan_attempts: int = Field(default=2, ge=0, le=2)
    max_provider_calls: int = Field(default=6, ge=1, le=10)
    task_deadline_seconds: float = Field(default=90.0, ge=0.05, le=180.0)
    use_experience_memory: bool = True
    use_plan_cache: bool = True
    use_omnimind_memory: bool = True


class OmniMindSaveRequest(_PrivilegedGuardModel):
    explicit_user_authorization: bool
    trusted_user_gesture: bool
    session_id: str = Field(default="extension-session", min_length=1, max_length=120)
    project_id: str | None = Field(default="browser-assistant", max_length=100)


class OmniMindCheckpointRequest(_PrivilegedGuardModel):
    explicit_user_authorization: bool
    trusted_user_gesture: bool
    summary: str = Field(min_length=1, max_length=1200)
    next_steps: list[str] = Field(default_factory=list, max_length=10)
    session_id: str = Field(default="extension-session", min_length=1, max_length=120)
    project_id: str = Field(default="browser-assistant", min_length=1, max_length=100)
    omnimind_task_id: str | None = Field(default=None, max_length=120)
    expected_revision: int | None = Field(default=None, ge=1)

    @model_validator(mode="after")
    def require_expected_revision_for_task_update(self):
        if self.omnimind_task_id and self.expected_revision is None:
            raise ValueError("expected_revision is required when updating an existing omnimind_task_id.")
        return self


class RecoverTaskRequest(_PrivilegedGuardModel):
    origin: str = Field(min_length=4, max_length=256)
    page_url: str | None = Field(default=None, min_length=4, max_length=2048)
    fresh_dom_snapshot: dict[str, Any] = Field(default_factory=dict)
    reason: str = Field(default="Recover after step failure or stale page state.", max_length=400)
    allow_ai_replan: bool = True
    use_ai_verifier: bool = False


class OriginAuthorizationRequest(_PrivilegedGuardModel):
    model_config = ConfigDict(extra="forbid")
    origin: str = Field(min_length=4, max_length=2048)
    trusted_user_gesture: bool


class ApproveTaskRequest(_PrivilegedGuardModel):
    model_config = ConfigDict(extra="forbid")
    origin: str = Field(min_length=4, max_length=256)
    approved_step_ids: list[str] = Field(min_length=1, max_length=15)
    trusted_user_gesture: bool
    page_url: str | None = Field(default=None, min_length=4, max_length=2048)
    context_digest: str | None = Field(default=None, min_length=16, max_length=128)


class StepObservationRequest(_PrivilegedGuardModel):
    step_id: str = Field(min_length=1, max_length=32)
    origin: str = Field(min_length=4, max_length=256)
    attempt: int = Field(default=1, ge=1, le=3)
    page_url: str | None = Field(default=None, min_length=4, max_length=2048)
    grant_id: str | None = Field(default=None, min_length=8, max_length=128)
    expected_dom_digest: str | None = Field(default=None, max_length=600)
    use_ai_verifier: bool = False
    before_snapshot: dict[str, Any] = Field(default_factory=dict)
    after_snapshot: dict[str, Any] = Field(default_factory=dict)
    failure_class: FailureClass | None = None
    error_message: str = Field(default="", max_length=500)


class AgenticOrchestrator:
    """Drives bounded, approval-gated task state transitions in isolated memory."""

    def __init__(
        self,
        store: AgentMemoryStore | None = None,
        router: AgenticModelRouter | None = None,
        groq_caller: Callable[[list[dict], str], Awaitable[str]] | None = None,
        ollama_caller: Callable[[list[dict]], Awaitable[str]] | None = None,
        groq_configured_provider: Callable[[], bool] | None = None,
        omnimind_client: OmniMindStdioClient | None = None,
    ):
        self.store = store or AgentMemoryStore()
        self.router = router or AgenticModelRouter()
        self.groq_caller = groq_caller
        self.ollama_caller = ollama_caller
        self.groq_configured_provider = groq_configured_provider
        self._omnimind_client = omnimind_client
        self._inflight_planners: dict[str, asyncio.Task[Any]] = {}
        self._plan_cache: OrderedDict[str, tuple[float, dict[str, Any], RouteDecision]] = OrderedDict()
        self._state_lock = threading.RLock()

    def get_omnimind_client(self) -> OmniMindStdioClient | None:
        if not env_flag("OMNIMIND_ENABLED", False):
            return None
        if self._omnimind_client is None:
            self._omnimind_client = OmniMindStdioClient()
        return self._omnimind_client

    async def aclose(self) -> None:
        if self._omnimind_client is not None:
            await self._omnimind_client.aclose()

    @staticmethod
    def transition_allowed(current: str, target: str) -> bool:
        return target in VALID_TRANSITIONS.get(current, set())

    def _find_duplicate_or_idempotent_task(
        self,
        *,
        req: CreateTaskRequest,
        clean_origin: str,
        clean_url: str,
        clean_principal: str,
        task_origin_actor: str,
    ) -> dict[str, Any] | None:
        def _same_owner(task_obj: dict[str, Any]) -> bool:
            meta = task_obj.get("metadata") or {}
            owner_p = normalize_principal_hash(meta.get("mcp_principal_hash") or meta.get("experience_principal_hash"))
            owner_a = str(meta.get("task_origin_actor") or "")
            return owner_p == clean_principal and owner_a == task_origin_actor

        normalized_goal = req.goal.strip()
        if req.task_id:
            existing_by_id = self.store.get_task(req.task_id)
            if existing_by_id:
                if not _same_owner(existing_by_id):
                    raise HTTPException(409, detail={"code": "duplicate_task", "message": "Task identifier is unavailable."})
                if existing_by_id["state"] == "PLANNING":
                    raise HTTPException(409, detail={"code": "duplicate_task", "message": "A task with this ID is already planning."})
                return existing_by_id
        recent = self.store.list_tasks(limit=50)
        for item in recent:
            is_dup_candidate = (
                item["state"] == "PLANNING"
                and item["origin"] == clean_origin
                and item["page_url"] == clean_url
                and item["goal"].strip() == normalized_goal
                and item["privacy_mode"] == req.privacy_mode
            )
            if not is_dup_candidate and not req.idempotency_key:
                continue
            full = self.store.get_task(item["id"])
            if not full or not _same_owner(full):
                continue
            if is_dup_candidate:
                raise HTTPException(
                    409,
                    detail={"code": "duplicate_planning_in_progress", "message": "An identical planning task is already in progress."},
                )
            if req.idempotency_key and (full.get("metadata") or {}).get("idempotency_key") == req.idempotency_key:
                if full["state"] == "PLANNING":
                    raise HTTPException(409, detail={"code": "duplicate_planning_in_progress", "message": "Idempotent planning task is still in progress."})
                return full
        return None

    def _prepare_planning_context(
        self,
        req: CreateTaskRequest,
        *,
        groq_configured: bool,
        ollama_available: bool = False,
        principal_hash: str | None = None,
        task_origin_actor: str = "",
    ) -> tuple[str, str, GoalClassification, RouteRequest, RouteDecision, dict[str, Any], str, dict[str, Any], list[dict[str, Any]], dict[str, Any]]:
        validate_goal_policy(req.goal, req.url)
        clean_url = sanitize_origin_url(req.url)
        clean_origin = extract_origin(clean_url)
        clean_principal = normalize_principal_hash(principal_hash)
        compacted_dom, compaction_stats = compact_dom_snapshot(req.dom_snapshot, max_chars=8000)
        goal_info = classify_goal_intent(
            req.goal,
            clean_url,
            compacted_dom,
            requires_vision=req.requires_vision,
        )
        ram_mb = get_available_ram_mb()
        snapshot_tokens = max(128, min(8000, compaction_stats["compacted_chars"] // 4))
        route_req = RouteRequest(
            privacy_mode=req.privacy_mode,
            requires_vision=goal_info.requires_vision,
            complexity=goal_info.complexity,
            context_tokens=snapshot_tokens,
            latency_budget_ms=req.latency_budget_ms,
            ram_pressure_mb=ram_mb,
            groq_configured=groq_configured,
        )
        route_decision = self.router.select(route_req)

        exp_result: dict[str, Any] = {"items": [], "total_candidates": 0, "privacy_filtered": 0, "retrieval_ms": 0.0}
        exp_items: list[dict[str, Any]] = []
        with self._state_lock, self.store.session():
            if getattr(req, "use_experience_memory", True) and not goal_info.needs_clarification:
                # Target route privacy: if model is allowed to use cloud Groq, exclude local_only experiences.
                effective_target_privacy = "local_only" if not route_decision.allow_cloud else "cloud_allowed"
                try:
                    exp_result = self.store.retrieve_relevant_experiences(
                        origin=clean_origin,
                        goal=req.goal,
                        goal_intent=goal_info.intent,
                        target_privacy_mode=effective_target_privacy,
                        principal_hash=clean_principal,
                        max_items=3,
                        max_chars=2000,
                    )
                    exp_items = list(exp_result.get("items") or [])
                except AgentMemoryUnavailableError:
                    raise
                except ValueError:
                    exp_items = []
            exp_meta = {
                "count": len(exp_items),
                "experience_ids": [str(item.get("experience_id") or "") for item in exp_items],
                "privacy_filtered": int(exp_result.get("privacy_filtered") or 0),
                "retrieval_ms": float(exp_result.get("retrieval_ms") or 0.0),
            }

            existing = self._find_duplicate_or_idempotent_task(
                req=req,
                clean_origin=clean_origin,
                clean_url=clean_url,
                clean_principal=clean_principal,
                task_origin_actor=task_origin_actor,
            )
            if existing is not None:
                return clean_url, clean_origin, goal_info, route_req, route_decision, existing, "__REUSED__", compacted_dom, exp_items, exp_meta

            if goal_info.needs_clarification:
                clarification_plan = {
                    "task_id": req.task_id or "",
                    "goal": req.goal.strip(),
                    "origin": clean_origin,
                    "page_url": clean_url,
                    "goal_intent": goal_info.intent,
                    "required_capabilities": list(goal_info.required_capabilities),
                    "expected_outcome": goal_info.expected_outcome,
                    "verification_requirements": list(goal_info.verification_requirements),
                    "permission_requirements": {"explicit_origin_opt_in": True, "interactive_step_approval": True},
                    "stopping_conditions": ["Await user clarification before generating steps."],
                    "plan_source": "clarification",
                    "steps": [],
                }
                clarification_task = self.store.create_task(
                    task_id=req.task_id,
                    goal=req.goal.strip(),
                    page_url=clean_url,
                    state="AWAITING_CLARIFICATION",
                    privacy_mode=req.privacy_mode,
                    plan=clarification_plan,
                    error=goal_info.clarification_question,
                    metadata={
                        "goal_intent": goal_info.intent,
                        "clarification_question": goal_info.clarification_question,
                        "missing_context": list(goal_info.missing_context),
                        "execution_ready": False,
                        "plan_source": "clarification",
                        "experience_principal_hash": clean_principal,
                        **({"task_origin_actor": task_origin_actor} if task_origin_actor else {}),
                        "route_provider": route_decision.provider,
                        "route_model": route_decision.model,
                        "allow_cloud": route_decision.allow_cloud,
                        "dom_compaction": compaction_stats,
                        "memory_context_used": exp_meta,
                        **({"idempotency_key": req.idempotency_key} if req.idempotency_key else {}),
                        "approval_grants": {},
                    },
                )
                self.store.save_checkpoint(
                    clarification_task["id"],
                    state="AWAITING_CLARIFICATION",
                    step_index=0,
                    snapshot={"missing_context": list(goal_info.missing_context)},
                )
                return clean_url, clean_origin, goal_info, route_req, route_decision, clarification_task, "__CLARIFY__", compacted_dom, exp_items, exp_meta

            planning_token = secrets.token_urlsafe(12)
            pending_id = req.task_id or str(uuid4())
            placeholder_plan = {
                "task_id": pending_id,
                "goal": req.goal.strip(),
                "origin": clean_origin,
                "page_url": clean_url,
                "goal_intent": goal_info.intent,
                "required_capabilities": list(goal_info.required_capabilities),
                "expected_outcome": goal_info.expected_outcome,
                "steps": [],
            }
            pending_task = self.store.create_task(
                task_id=pending_id,
                goal=req.goal.strip(),
                page_url=clean_url,
                state="PLANNING",
                privacy_mode=req.privacy_mode,
                plan=placeholder_plan,
                metadata={
                    "goal_intent": goal_info.intent,
                    "required_capabilities": list(goal_info.required_capabilities),
                    "execution_ready": False,
                    "planning_token": planning_token,
                    "plan_source": "pending",
                    "experience_principal_hash": clean_principal,
                    **({"task_origin_actor": task_origin_actor} if task_origin_actor else {}),
                    "plan_version": 1,
                    "plan_versions": [],
                    "recovery_attempts": [],
                    "failure_categories": [],
                    "verification_outcomes": [],
                    "dom_compaction": compaction_stats,
                    "memory_context_used": exp_meta,
                    "budgets": {
                        "max_retries_per_step": 2,
                        "max_replan_attempts": int(req.max_replan_attempts),
                        "replan_attempts_used": 0,
                        "max_provider_calls": int(req.max_provider_calls),
                        "provider_calls_used": 0,
                        "task_deadline_seconds": float(req.task_deadline_seconds),
                        "deadline_epoch": time.time() + float(req.task_deadline_seconds),
                    },
                    "route_provider": route_decision.provider,
                    "route_model": route_decision.model,
                    "allow_cloud": route_decision.allow_cloud,
                    **({"idempotency_key": req.idempotency_key} if req.idempotency_key else {}),
                    "approval_grants": {},
                },
            )
            self.store.save_checkpoint(
                pending_id,
                state="PLANNING",
                step_index=0,
                snapshot={"goal_intent": goal_info.intent, "provider": route_decision.provider, "exp_hits": len(exp_items)},
            )
            return clean_url, clean_origin, goal_info, route_req, route_decision, pending_task, planning_token, compacted_dom, exp_items, exp_meta

    def _finalize_planned_task(
        self,
        *,
        task_id: str,
        planning_token: str,
        clean_origin: str,
        clean_url: str,
        plan: TaskPlan,
        decision: RouteDecision,
        exec_meta: RouteExecutionMeta | None,
        fallback_used: bool,
        fallback_reason: str = "",
        plan_cache_hit: bool = False,
        provider_calls_saved: int = 0,
        omnimind_meta: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        with self._state_lock, self.store.session():
            latest = self.store.get_task(task_id)
            if not latest or latest["state"] != "PLANNING":
                return latest or {}
            if str((latest.get("metadata") or {}).get("planning_token") or "") != planning_token:
                return latest

            plan_dict = plan.model_dump()
            context_digest = _hash_task_context(clean_origin, clean_url, plan_dict)
            safe_reason = str(sanitize_data(fallback_reason, configured_secrets()))[:300]
            prior_meta = dict(latest.get("metadata") or {})
            if omnimind_meta is not None:
                mem_used = dict(prior_meta.get("memory_context_used") or {})
                mem_used["omnimind"] = sanitize_data(omnimind_meta, configured_secrets())
                prior_meta["memory_context_used"] = mem_used
            budgets = dict(prior_meta.get("budgets") or {})
            calls_added = exec_meta.provider_calls if exec_meta else 0
            budgets["provider_calls_used"] = int(budgets.get("provider_calls_used") or 0) + calls_added
            metadata = {
                **prior_meta,
                "planning_token": "",
                "execution_ready": True,
                "plan_source": plan.plan_source,
                "plan_version": int(plan.plan_version),
                "fallback_used": fallback_used,
                "fallback_reason": safe_reason,
                "plan_cache_hit": bool(plan_cache_hit),
                "provider_calls_saved": int(prior_meta.get("provider_calls_saved") or 0) + int(provider_calls_saved),
                "route_provider": decision.provider,
                "route_model": decision.model,
                "allow_cloud": decision.allow_cloud,
                "provider_calls": int(prior_meta.get("provider_calls") or 0) + calls_added,
                "budgets": budgets,
                "planning_attempts": exec_meta.attempts if exec_meta else 0,
                "planning_latency_ms": exec_meta.latency_ms if exec_meta else 0.0,
                "context_digest": context_digest,
                "approval_grants": {},
            }
            updated = self.store.update_task(
                task_id,
                state="AWAITING_APPROVAL",
                plan=plan_dict,
                error="",
                metadata=metadata,
                expected_revision=latest.get("revision"),
                expected_state="PLANNING",
            )
            self.store.save_checkpoint(
                task_id,
                state="AWAITING_APPROVAL",
                step_index=0,
                snapshot={
                    "planned_steps": len(plan.steps),
                    "plan_source": plan.plan_source,
                    "fallback_used": fallback_used,
                },
            )
            return updated or latest

    def _fail_planning_task(
        self,
        *,
        task_id: str,
        planning_token: str,
        error_message: str,
        provider_calls: int = 0,
    ) -> dict[str, Any]:
        with self._state_lock, self.store.session():
            latest = self.store.get_task(task_id)
            if not latest or latest["state"] != "PLANNING":
                return latest or {}
            if str((latest.get("metadata") or {}).get("planning_token") or "") != planning_token:
                return latest
            safe_err = str(sanitize_data(error_message, configured_secrets()))[:500]
            metadata = {
                **dict(latest.get("metadata") or {}),
                "planning_token": "",
                "execution_ready": False,
                "fallback_used": False,
                "provider_calls": provider_calls,
            }
            updated = self.store.update_task(
                task_id,
                state="FAILED",
                error=safe_err,
                metadata=metadata,
                expected_revision=latest.get("revision"),
                expected_state="PLANNING",
            )
            self.store.save_checkpoint(
                task_id,
                state="FAILED",
                step_index=0,
                snapshot={"error": safe_err},
            )
            return updated or latest

    @staticmethod
    def _plan_cache_key(
        *,
        principal_hash: str,
        clean_origin: str,
        clean_url: str,
        goal: str,
        privacy_mode: str,
        requires_vision: bool,
        compacted_dom: dict[str, Any],
        decision: RouteDecision,
    ) -> str:
        payload = {
            "principal_hash": normalize_principal_hash(principal_hash),
            "origin": clean_origin,
            "page_url": clean_url,
            "goal": " ".join(goal.strip().lower().split()),
            "privacy_mode": privacy_mode,
            "requires_vision": bool(requires_vision),
            "dom": compacted_dom,
            "provider": decision.provider,
            "model": decision.model,
        }
        return hashlib.sha256(json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()

    async def create_and_plan_async(
        self,
        req: CreateTaskRequest,
        *,
        groq_configured: bool | None = None,
        groq_caller: Callable[[list[dict], str], Awaitable[str]] | None = None,
        ollama_caller: Callable[[list[dict]], Awaitable[str]] | None = None,
        principal_hash: str | None = None,
        task_origin_actor: str = "",
    ) -> dict[str, Any]:
        eff_groq_ok = (
            bool(groq_configured)
            if groq_configured is not None
            else bool(self.groq_configured_provider()) if self.groq_configured_provider else False
        )
        eff_groq_caller = groq_caller or self.groq_caller
        eff_ollama_caller = ollama_caller or self.ollama_caller
        clean_principal = normalize_principal_hash(principal_hash)
        (
            clean_url,
            clean_origin,
            goal_info,
            route_req,
            route_decision,
            pending_task,
            planning_token,
            compacted_dom,
            exp_items,
            _exp_meta,
        ) = self._prepare_planning_context(
            req,
            groq_configured=eff_groq_ok,
            ollama_available=(eff_ollama_caller is not None),
            principal_hash=clean_principal,
            task_origin_actor=task_origin_actor,
        )
        if planning_token in {"__REUSED__", "__CLARIFY__"}:
            return pending_task

        task_id = pending_task["id"]
        current_async_task = asyncio.current_task()
        if current_async_task is not None:
            self._inflight_planners[task_id] = current_async_task

        omnimind_items: list[dict[str, Any]] = []
        omnimind_meta: dict[str, Any] = {"enabled": False, "used": False, "status": "disabled", "fallback": "sqlite"}
        omni_client = self.get_omnimind_client() if getattr(req, "use_omnimind_memory", True) else None
        if omni_client is not None:
            omnimind_meta["enabled"] = True
            if clean_principal != "extension_ui" and not env_flag("OMNIMIND_ALLOW_MCP_PRINCIPAL_ACCESS", False):
                omnimind_meta.update({"status": "blocked_cross_principal", "reason": "Local OmniMind vault is isolated to extension_ui principal by default."})
            else:
                try:
                    omni_res = await omni_client.retrieve_advisory_context(
                        goal=req.goal,
                        origin=clean_origin,
                        allow_cloud=route_decision.allow_cloud,
                    )
                    omnimind_items = list(omni_res.get("items") or [])
                    omnimind_meta.update({
                        "used": bool(omni_res.get("used")),
                        "status": "ok" if omni_res.get("used") else str(omni_res.get("reason") or "no_match"),
                        "count": len(omnimind_items),
                        "latency_ms": float(omni_res.get("latency_ms") or 0.0),
                        "privacy_filtered": int(omni_res.get("privacy_filtered") or 0),
                    })
                except asyncio.CancelledError:
                    if self._inflight_planners.get(task_id) is current_async_task:
                        self._inflight_planners.pop(task_id, None)
                    latest = self.store.get_task(task_id)
                    if latest and latest["state"] == "PLANNING":
                        return self._transition_simple(task_id, "CANCELLED", "Planning cancelled by user.")
                    return latest or pending_task
                except OmniMindError as exc:
                    omnimind_meta.update({
                        "used": False,
                        "status": "unavailable",
                        "fallback": "sqlite",
                        "reason": sanitize_memory_text(str(exc), max_len=240),
                    })

        # Re-check cancellation right after optional external context retrieval.
        latest_pre = self.store.get_task(task_id)
        if not latest_pre or latest_pre["state"] != "PLANNING":
            if self._inflight_planners.get(task_id) is current_async_task:
                self._inflight_planners.pop(task_id, None)
            return latest_pre or pending_task

        cache_key = self._plan_cache_key(
            principal_hash=clean_principal,
            clean_origin=clean_origin,
            clean_url=clean_url,
            goal=req.goal,
            privacy_mode=req.privacy_mode,
            requires_vision=goal_info.requires_vision,
            compacted_dom=compacted_dom,
            decision=route_decision,
        )
        # Skip stale plan cache when fresh OmniMind advisory notes matched for this goal so new vault knowledge informs the planner.
        if req.use_plan_cache and goal_info.risk_level == "READ_ONLY" and not omnimind_items:
            with self._state_lock:
                cached = self._plan_cache.get(cache_key)
                if cached is not None:
                    cached_at, template_payload, cached_decision = cached
                    if (time.monotonic() - cached_at) <= 60.0:
                        self._plan_cache.move_to_end(cache_key)
                        rebuilt = parse_and_validate_plan(
                            json.dumps(template_payload, ensure_ascii=False),
                            req.goal,
                            clean_url,
                            goal_info=goal_info,
                            plan_source="ai_dynamic",
                            task_id=task_id,
                        )
                        if self._inflight_planners.get(task_id) is current_async_task:
                            self._inflight_planners.pop(task_id, None)
                        return self._finalize_planned_task(
                            task_id=task_id,
                            planning_token=planning_token,
                            clean_origin=clean_origin,
                            clean_url=clean_url,
                            plan=rebuilt,
                            decision=cached_decision,
                            exec_meta=RouteExecutionMeta(
                                decision=cached_decision,
                                provider_calls=0,
                                attempts=0,
                                fallback_used=False,
                                latency_ms=0.0,
                            ),
                            fallback_used=False,
                            plan_cache_hit=True,
                            provider_calls_saved=1,
                            omnimind_meta=omnimind_meta,
                        )
                    self._plan_cache.pop(cache_key, None)

        combined_experience_context = [*exp_items, *omnimind_items]
        messages = build_plan_messages(
            req.goal,
            clean_url,
            compacted_dom,
            goal_info=goal_info,
            experience_context=combined_experience_context,
        )

        provider_calls = 0
        last_error = ""
        max_calls = max(1, int(req.max_provider_calls))
        try:
            has_usable_caller = (
                (route_decision.provider == "groq" and (eff_groq_caller is not None or eff_ollama_caller is not None))
                or (route_decision.provider == "ollama" and eff_ollama_caller is not None)
            )
            if has_usable_caller:
                for parse_attempt in range(2):
                    if provider_calls >= max_calls:
                        last_error = last_error or "Provider call budget reached during planning."
                        break
                    latest = self.store.get_task(task_id)
                    if not latest or latest["state"] != "PLANNING":
                        return latest or pending_task
                    try:
                        chosen_decision, raw_output, exec_meta = await self.router.execute_with_meta(
                            route_req,
                            messages,
                            groq_caller=eff_groq_caller,
                            ollama_caller=eff_ollama_caller,
                        )
                        provider_calls += exec_meta.provider_calls
                    except asyncio.CancelledError:
                        raise
                    except PrivacyPolicyError:
                        raise
                    except Exception as exc:
                        last_error = str(exc) or type(exc).__name__
                        break

                    # Re-check cancellation before committing AI response.
                    latest = self.store.get_task(task_id)
                    if not latest or latest["state"] != "PLANNING":
                        return latest or pending_task

                    try:
                        validated_plan = parse_and_validate_plan(
                            raw_output,
                            req.goal,
                            clean_url,
                            goal_info=goal_info,
                            plan_source="ai_dynamic",
                            task_id=task_id,
                        )
                    except (ValueError, TypeError, KeyError) as parse_exc:
                        last_error = str(parse_exc) or "Invalid AI plan format."
                        if parse_attempt == 0 and provider_calls < max_calls:
                            continue
                        break

                    if req.use_plan_cache and goal_info.risk_level == "READ_ONLY":
                        template_payload = {
                            "expected_outcome": validated_plan.expected_outcome,
                            "steps": [step.model_dump() for step in validated_plan.steps],
                        }
                        with self._state_lock:
                            self._plan_cache[cache_key] = (time.monotonic(), template_payload, chosen_decision)
                            self._plan_cache.move_to_end(cache_key)
                            while len(self._plan_cache) > 32:
                                self._plan_cache.popitem(last=False)

                    return self._finalize_planned_task(
                        task_id=task_id,
                        planning_token=planning_token,
                        clean_origin=clean_origin,
                        clean_url=clean_url,
                        plan=validated_plan,
                        decision=chosen_decision,
                        exec_meta=exec_meta,
                        fallback_used=False,
                        omnimind_meta=omnimind_meta,
                    )
            else:
                last_error = "No AI planning provider callable is configured in this context."
        except asyncio.CancelledError:
            latest = self.store.get_task(task_id)
            if latest and latest["state"] == "PLANNING":
                return self._transition_simple(task_id, "CANCELLED", "Planning cancelled by user.")
            return latest or pending_task
        except PrivacyPolicyError as exc:
            self._fail_planning_task(
                task_id=task_id,
                planning_token=planning_token,
                error_message=str(exc),
                provider_calls=provider_calls,
            )
            raise
        finally:
            if self._inflight_planners.get(task_id) is current_async_task:
                self._inflight_planners.pop(task_id, None)

        # Safe fallback path ONLY when eligible & allowed.
        if req.allow_fallback and goal_info.safe_read_only_fallback_eligible:
            fallback_plan = create_bounded_plan(
                goal=req.goal,
                page_url=clean_url,
                dom_snapshot=compacted_dom,
                requires_vision=goal_info.requires_vision,
                goal_info=goal_info,
                task_id=task_id,
            )
            return self._finalize_planned_task(
                task_id=task_id,
                planning_token=planning_token,
                clean_origin=clean_origin,
                clean_url=clean_url,
                plan=fallback_plan,
                decision=route_decision,
                exec_meta=RouteExecutionMeta(
                    decision=route_decision,
                    provider_calls=provider_calls,
                    attempts=provider_calls,
                    fallback_used=True,
                    latency_ms=0.0,
                ),
                fallback_used=True,
                fallback_reason=last_error,
                omnimind_meta=omnimind_meta,
            )

        return self._fail_planning_task(
            task_id=task_id,
            planning_token=planning_token,
            error_message=f"Dynamic planning failed and read-only fallback is unsuitable: {last_error}",
            provider_calls=provider_calls,
        )

    def create_and_plan(
        self,
        req: CreateTaskRequest,
        *,
        groq_configured: bool = False,
        principal_hash: str | None = None,
    ) -> dict[str, Any]:
        """Synchronous planner wrapper using deterministic safe planning or pre-checked goal classification."""
        clean_url, clean_origin, goal_info, route_req, route_decision, pending_task, planning_token, compacted_dom, _exp_items, _exp_meta = (
            self._prepare_planning_context(
                req,
                groq_configured=groq_configured,
                principal_hash=principal_hash,
            )
        )
        if planning_token in {"__REUSED__", "__CLARIFY__"}:
            return pending_task

        task_id = pending_task["id"]
        if req.allow_fallback and goal_info.safe_read_only_fallback_eligible:
            fallback_plan = create_bounded_plan(
                goal=req.goal,
                page_url=clean_url,
                dom_snapshot=compacted_dom,
                requires_vision=goal_info.requires_vision,
                goal_info=goal_info,
                task_id=task_id,
            )
            return self._finalize_planned_task(
                task_id=task_id,
                planning_token=planning_token,
                clean_origin=clean_origin,
                clean_url=clean_url,
                plan=fallback_plan,
                decision=route_decision,
                exec_meta=None,
                fallback_used=True,
                fallback_reason="Synchronous offline mode used safe read-only fallback.",
            )

        return self._fail_planning_task(
            task_id=task_id,
            planning_token=planning_token,
            error_message="Dynamic async AI planner is required for non-read-only goals.",
            provider_calls=0,
        )

    def approve_task(
        self,
        task_id: str,
        req: ApproveTaskRequest,
        *,
        actor_scope: str = "extension_ui",
    ) -> dict[str, Any]:
        if actor_scope != "extension_ui":
            raise HTTPException(403, detail={"code": "untrusted_approval_source", "message": "Interactive browser UI approval is required."})
        if req.trusted_user_gesture is not True:
            raise HTTPException(403, detail={"code": "untrusted_gesture", "message": "Trusted user confirmation is required."})
        with self._state_lock:
            task = self.store.get_task(task_id)
            if not task:
                raise HTTPException(404, detail={"code": "task_not_found", "message": "Agentic task not found."})
            meta = dict(task.get("metadata") or {})
            request_origin = _safe_extract_origin(req.origin)
            if request_origin != task["origin"]:
                raise HTTPException(403, detail={"code": "origin_mismatch", "message": "Approval origin does not match task origin."})
            if req.page_url is not None:
                clean_page_url = _safe_sanitize_url(req.page_url, code="invalid_page_url")
                if clean_page_url != task["page_url"]:
                    raise HTTPException(403, detail={"code": "page_context_mismatch", "message": "Page URL changed since planning; re-plan before approving."})
            expected_digest = str(meta.get("context_digest") or "")
            if req.context_digest is not None:
                if not expected_digest or not hmac.compare_digest(req.context_digest.encode(), expected_digest.encode()):
                    raise HTTPException(403, detail={"code": "context_digest_mismatch", "message": "Task context digest mismatch; re-plan before approving."})
            if task["state"] in {"COMPLETED", "CANCELLED", "FAILED"}:
                raise HTTPException(409, detail={"code": "task_terminal", "message": f"Task is already {task['state']}."})
            if meta.get("execution_ready") is False:
                raise HTTPException(409, detail={"code": "plan_not_executable", "message": f"Task in state {task['state']} is not ready for approval."})
            if not self.transition_allowed(task["state"], "EXECUTING"):
                raise HTTPException(409, detail={"code": "invalid_transition", "message": f"Cannot approve from state {task['state']}."})
            plan = TaskPlan.model_validate(task["plan"])
            step_by_id = {step.id: (idx, step) for idx, step in enumerate(plan.steps)}
            valid_ids = set(step_by_id.keys())
            requested_ids = list(dict.fromkeys(req.approved_step_ids))
            if not set(requested_ids).issubset(valid_ids):
                raise HTTPException(422, detail={"code": "invalid_steps", "message": "Approved step IDs do not match the task plan."})
            current_idx = int(task["current_step_index"])
            completed_ids = {s["step_id"] for s in (task.get("steps") or []) if s.get("status") == "COMPLETED"}
            past_ids = {step.id for idx, step in enumerate(plan.steps) if idx < current_idx}
            if any(sid in completed_ids or sid in past_ids for sid in requested_ids):
                raise HTTPException(409, detail={"code": "stale_step_approval", "message": "Cannot approve already completed or stale steps."})
            for sid in requested_ids:
                step_idx, step_obj = step_by_id[sid]
                if step_obj.risk_tier == "EXTERNAL_OR_SUBMIT" and step_idx != current_idx:
                    raise HTTPException(
                        422,
                        detail={"code": "sensitive_step_preapproval_blocked", "message": "Sensitive EXTERNAL_OR_SUBMIT steps must be approved individually at execution time."},
                    )

            grants = dict(meta.get("approval_grants") or {})
            for sid in requested_ids:
                step_idx, step_obj = step_by_id[sid]
                grants[sid] = {
                    "grant_id": secrets.token_urlsafe(18),
                    "step_id": sid,
                    "step_index": step_idx,
                    "action": step_obj.action,
                    "risk_tier": step_obj.risk_tier,
                    "origin": task["origin"],
                    "page_url": task["page_url"],
                    "context_digest": expected_digest,
                    "actor_scope": actor_scope,
                    "used": False,
                    "attempts_used": 0,
                }
            meta["approval_grants"] = grants
            merged = list(dict.fromkeys([*task["approved_steps"], *requested_ids]))
            updated = self.store.update_task(
                task_id,
                state="EXECUTING",
                approved_steps=merged,
                error="",
                metadata=meta,
                expected_revision=task.get("revision"),
                expected_state=task["state"],
            )
            self.store.save_checkpoint(
                task_id,
                state="EXECUTING",
                step_index=task["current_step_index"],
                snapshot={"approved_steps": merged},
            )
            return updated

    def record_step_observation(
        self,
        task_id: str,
        req: StepObservationRequest,
        *,
        require_grant_id: bool = False,
        execution_source: str = "extension_api",
    ) -> dict[str, Any]:
        if execution_source not in {"extension_api"}:
            raise HTTPException(403, detail={"code": "untrusted_execution_source", "message": "Only authorized extension observations can complete Agentic steps."})
        with self._state_lock, self.store.session():
            return self._record_step_observation_locked(
                task_id,
                req,
                require_grant_id=require_grant_id,
            )

    def _validate_step_context_and_grant(
        self,
        task: dict[str, Any],
        req: StepObservationRequest,
        *,
        require_grant_id: bool,
    ) -> tuple[TaskPlan, int, PlanStep, dict[str, Any], dict[str, Any], dict[str, Any]]:
        """Validate origin/context/grant provenance before inspecting execution state or invoking AI verifiers."""
        if _safe_extract_origin(req.origin) != task["origin"]:
            raise HTTPException(403, detail={"code": "origin_mismatch", "message": "Step origin does not match task origin."})
        if task["state"] != "EXECUTING":
            raise HTTPException(409, detail={"code": "not_executing", "message": f"Task state is {task['state']}, expected EXECUTING."})
        plan = TaskPlan.model_validate(task["plan"])
        idx = task["current_step_index"]
        if idx >= len(plan.steps):
            raise HTTPException(409, detail={"code": "no_pending_step", "message": "No remaining steps to verify."})
        step: PlanStep = plan.steps[idx]
        if step.id != req.step_id:
            raise HTTPException(422, detail={"code": "step_mismatch", "message": f"Expected step {step.id}, got {req.step_id}."})
        if step.id not in task["approved_steps"]:
            raise HTTPException(403, detail={"code": "step_not_approved", "message": f"Step {step.id} requires explicit approval first."})

        if req.page_url is not None:
            clean_req_url = _safe_sanitize_url(req.page_url, code="invalid_page_url")
            if extract_origin(clean_req_url) != task["origin"]:
                raise HTTPException(403, detail={"code": "origin_mismatch", "message": "Step page origin does not match task origin."})
            if step.action != "navigate" and clean_req_url != task["page_url"]:
                raise HTTPException(403, detail={"code": "page_context_mismatch", "message": "Page URL changed since approval; step blocked."})

        for snap_name, snap in (("before_snapshot", req.before_snapshot), ("after_snapshot", req.after_snapshot)):
            snap_url = snap.get("url") if isinstance(snap, dict) else None
            if isinstance(snap_url, str) and snap_url.strip():
                snap_origin = _safe_extract_origin(snap_url, code=f"invalid_{snap_name}_url")
                if snap_name == "before_snapshot" and snap_origin != task["origin"]:
                    raise HTTPException(403, detail={"code": "origin_mismatch", "message": "Snapshot origin does not match task origin."})
                if snap_name == "after_snapshot" and step.action != "navigate" and snap_origin != task["origin"]:
                    raise HTTPException(403, detail={"code": "origin_mismatch", "message": "After-action snapshot origin left authorized task origin."})

        meta = dict(task.get("metadata") or {})
        grants = dict(meta.get("approval_grants") or {})
        grant = dict(grants.get(step.id) or {})
        if not grant:
            raise HTTPException(403, detail={"code": "step_not_approved", "message": f"No active approval grant exists for step {step.id}."})
        if grant.get("used") is True:
            raise HTTPException(409, detail={"code": "stale_approval_reuse", "message": "Approval grant was already consumed; re-approval is required."})
        if (
            grant.get("actor_scope") != "extension_ui"
            or grant.get("step_index") != idx
            or grant.get("action") != step.action
            or grant.get("origin") != task["origin"]
            or grant.get("page_url") != task["page_url"]
        ):
            raise HTTPException(403, detail={"code": "approval_context_mismatch", "message": "Approval grant binding does not match active step context."})
        expected_grant_id = str(grant.get("grant_id") or "")
        if require_grant_id or req.grant_id is not None:
            supplied_grant_id = str(req.grant_id or "")
            if not expected_grant_id or not supplied_grant_id or not hmac.compare_digest(supplied_grant_id.encode(), expected_grant_id.encode()):
                raise HTTPException(403, detail={"code": "invalid_approval_grant", "message": "Valid single-use step approval token is required."})
        expected_attempt = int(grant.get("attempts_used", 0)) + 1
        if req.attempt != expected_attempt:
            raise HTTPException(409, detail={"code": "replayed_step_attempt", "message": f"Expected attempt {expected_attempt} for step {step.id}."})
        return plan, idx, step, meta, grants, grant

    async def record_step_observation_async(
        self,
        task_id: str,
        req: StepObservationRequest,
        *,
        require_grant_id: bool = False,
        execution_source: str = "extension_api",
        groq_configured: bool | None = None,
        groq_caller=None,
        ollama_caller=None,
    ) -> dict[str, Any]:
        """Step observation entry supporting optional bounded advisory AI verification."""
        if execution_source not in {"extension_api"}:
            raise HTTPException(403, detail={"code": "untrusted_execution_source", "message": "Only authorized extension observations can complete Agentic steps."})
        if not req.use_ai_verifier or req.failure_class is not None:
            return self.record_step_observation(
                task_id,
                req,
                require_grant_id=require_grant_id,
                execution_source=execution_source,
            )
        with self._state_lock:
            task = self.store.get_task(task_id)
            if not task:
                raise HTTPException(404, detail={"code": "task_not_found", "message": "Agentic task not found."})
            _plan, _idx, step, meta, _grants, _grant = self._validate_step_context_and_grant(
                task,
                req,
                require_grant_id=require_grant_id,
            )
        eff_groq_caller = groq_caller or self.groq_caller
        eff_ollama_caller = ollama_caller or self.ollama_caller
        eff_groq_ok = bool(groq_configured) if groq_configured is not None else (bool(self.groq_configured_provider()) if self.groq_configured_provider else False)
        budgets = dict(meta.get("budgets") or {})
        calls_used = int(budgets.get("provider_calls_used") or 0)
        max_calls = int(budgets.get("max_provider_calls") or 6)
        advisory_result = None
        advisory_meta: dict[str, Any] = {}
        if calls_used < max_calls and (eff_groq_caller or eff_ollama_caller):
            route_req = RouteRequest(
                privacy_mode=task["privacy_mode"],
                requires_vision=False,
                complexity="simple",
                groq_configured=eff_groq_ok,
                ram_pressure_mb=get_available_ram_mb() if eff_ollama_caller is not None else None,
            )
            advisory_result, advisory_meta = await verify_with_advisory_ai(
                step,
                req.before_snapshot,
                req.after_snapshot,
                router=self.router,
                route_req=route_req,
                groq_caller=eff_groq_caller,
                ollama_caller=eff_ollama_caller,
                expected_page_url=task["page_url"],
                expected_dom_digest=req.expected_dom_digest,
            )
        with self._state_lock, self.store.session():
            return self._record_step_observation_locked(
                task_id,
                req,
                require_grant_id=require_grant_id,
                expected_revision=task.get("revision"),
                advisory_override=advisory_result if (advisory_result and advisory_result.status != "VERIFIED") else None,
                advisory_meta=advisory_meta,
            )

    def _record_step_observation_locked(
        self,
        task_id: str,
        req: StepObservationRequest,
        *,
        require_grant_id: bool = False,
        expected_revision: int | None = None,
        advisory_override=None,
        advisory_meta: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        task = self.store.get_task(task_id)
        if not task:
            raise HTTPException(404, detail={"code": "task_not_found", "message": "Agentic task not found."})
        if expected_revision is not None and int(task.get("revision") or 1) != int(expected_revision):
            raise HTTPException(409, detail={"code": "concurrent_task_conflict", "message": "Task state changed concurrently before verification commit."})
        plan, idx, step, meta, grants, grant = self._validate_step_context_and_grant(
            task,
            req,
            require_grant_id=require_grant_id,
        )
        budgets = dict(meta.get("budgets") or {})
        calls_used = int(budgets.get("provider_calls_used") or 0) + int((advisory_meta or {}).get("provider_calls") or 0)
        budgets["provider_calls_used"] = calls_used
        meta["budgets"] = budgets
        meta["provider_calls"] = int(meta.get("provider_calls") or 0) + int((advisory_meta or {}).get("provider_calls") or 0)
        grant["attempts_used"] = req.attempt
        grants[step.id] = grant
        meta["approval_grants"] = grants

        def _persist_grants(*, consume: bool) -> dict[str, Any]:
            if consume:
                grant["used"] = True
                grants[step.id] = grant
                meta["approval_grants"] = grants
            return meta

        def _append_meta_list(key: str, item: dict[str, Any]) -> None:
            existing = list(meta.get(key) or [])
            existing.append(item)
            meta[key] = existing[-20:]

        max_replan = int(budgets.get("max_replan_attempts", 2))
        replan_used = int(budgets.get("replan_attempts_used", 0))
        remaining_replans = max(0, max_replan - replan_used)
        deadline_epoch = budgets.get("deadline_epoch")
        if isinstance(deadline_epoch, (int, float)) and time.time() > float(deadline_epoch) and req.failure_class != "USER_ABORT":
            fc = classify_failure("BUDGET_EXHAUSTED", step.risk_tier, req.attempt, step.max_retries, remaining_replans=0)
            _append_meta_list("failure_categories", fc.__dict__)
            self.store.record_step(
                task_id,
                step_index=idx,
                step_id=step.id,
                action=step.action,
                risk_tier=step.risk_tier,
                status="FAILED",
                attempt=req.attempt,
                postcondition_status="FAILED",
                details={"failure_class": "BUDGET_EXHAUSTED", "error": "Task execution deadline exceeded."},
            )
            updated = self.store.update_task(
                task_id,
                state="FAILED",
                error="Task execution deadline exceeded.",
                metadata=_persist_grants(consume=True),
                expected_revision=task.get("revision"),
                expected_state="EXECUTING",
            )
            self.store.save_checkpoint(task_id, state="FAILED", step_index=idx, snapshot={"reason": "deadline_exceeded"})
            return {"task": updated, "decision": "FAILED", "failure_classification": fc.__dict__}

        if req.failure_class is not None:
            fc = classify_failure(
                req.failure_class,
                step.risk_tier,
                req.attempt,
                step.max_retries,
                remaining_replans=remaining_replans,
            )
            _append_meta_list("failure_categories", fc.__dict__)
            retry = decide_retry(req.failure_class, step.risk_tier, req.attempt, step.max_retries)
            self.store.record_step(
                task_id,
                step_index=idx,
                step_id=step.id,
                action=step.action,
                risk_tier=step.risk_tier,
                status="RETRYING" if retry.should_retry else "FAILED",
                attempt=req.attempt,
                postcondition_status="FAILED",
                details={
                    "failure_class": req.failure_class,
                    "recovery_category": fc.category,
                    "error": req.error_message,
                    "retry_reason": retry.reason,
                },
            )
            if retry.should_retry:
                self.store.update_task(
                    task_id,
                    metadata=_persist_grants(consume=False),
                    expected_revision=task.get("revision"),
                    expected_state="EXECUTING",
                )
                return {
                    "task": self.store.get_task(task_id),
                    "decision": "RETRY",
                    "retry": retry.__dict__,
                    "failure_classification": fc.__dict__,
                }
            if req.failure_class == "USER_ABORT":
                next_state = "CANCELLED"
                consume = True
            elif fc.replan_eligible and max_replan > 0:
                next_state = "PAUSED"
                meta["recovery_pending"] = True
                meta["pending_recovery"] = fc.__dict__
                consume = True
            else:
                next_state = "FAILED"
                meta["recovery_pending"] = False
                consume = True
            updated = self.store.update_task(
                task_id,
                state=next_state,
                error=req.error_message or retry.reason,
                metadata=_persist_grants(consume=consume),
                expected_revision=task.get("revision"),
                expected_state="EXECUTING",
            )
            self.store.save_checkpoint(task_id, state=next_state, step_index=idx, snapshot={"reason": retry.reason, "category": fc.category})
            return {
                "task": updated,
                "decision": next_state,
                "retry": retry.__dict__,
                "failure_classification": fc.__dict__,
            }

        verification = advisory_override or verify_step_postcondition(
            step,
            req.before_snapshot,
            req.after_snapshot,
            expected_page_url=task["page_url"],
            expected_dom_digest=req.expected_dom_digest,
        )
        _append_meta_list(
            "verification_outcomes",
            {"step_id": step.id, "attempt": req.attempt, "status": verification.status, "detailed_status": verification.detailed_status, "reason": verification.reason},
        )
        if verification.status != "VERIFIED":
            inferred_fc = (
                verification.details.get("failure_class")
                or ("CHANGED_WEBPAGE" if verification.changed_page else "STALE_CONTEXT" if verification.stale_context else "MISSING_EVIDENCE" if verification.detailed_status == "INSUFFICIENT_EVIDENCE" else "VERIFICATION_DISAGREEMENT")
            )
            fc = classify_failure(
                inferred_fc,  # type: ignore[arg-type]
                step.risk_tier,
                req.attempt,
                step.max_retries,
                remaining_replans=remaining_replans,
            )
            _append_meta_list("failure_categories", fc.__dict__)
            self.store.record_step(
                task_id,
                step_index=idx,
                step_id=step.id,
                action=step.action,
                risk_tier=step.risk_tier,
                status="UNVERIFIED" if verification.status == "UNVERIFIED" else "FAILED",
                attempt=req.attempt,
                postcondition_status=verification.detailed_status,
                details={"reason": verification.reason, **verification.details},
            )
            next_state = "PAUSED" if verification.status == "UNVERIFIED" else "FAILED"
            if next_state == "PAUSED" and fc.replan_eligible:
                meta["recovery_pending"] = True
                meta["pending_recovery"] = fc.__dict__
            updated = self.store.update_task(
                task_id,
                state=next_state,
                error=verification.reason,
                metadata=_persist_grants(consume=True),
                expected_revision=task.get("revision"),
                expected_state="EXECUTING",
            )
            self.store.save_checkpoint(task_id, state=next_state, step_index=idx, snapshot={"verification": verification.detailed_status})
            return {
                "task": updated,
                "decision": next_state,
                "verification": verification.__dict__,
                "failure_classification": fc.__dict__,
            }

        self.store.record_step(
            task_id,
            step_index=idx,
            step_id=step.id,
            action=step.action,
            risk_tier=step.risk_tier,
            status="COMPLETED",
            attempt=req.attempt,
            postcondition_status=verification.detailed_status,
            details={"reason": verification.reason, **verification.details},
        )
        next_idx = idx + 1
        final_meta = _persist_grants(consume=True)
        final_meta["recovery_pending"] = False
        if next_idx >= len(plan.steps):
            updated = self.store.update_task(
                task_id,
                state="COMPLETED",
                current_step_index=next_idx,
                error="",
                metadata=final_meta,
                expected_revision=task.get("revision"),
                expected_state="EXECUTING",
            )
            self.store.save_checkpoint(task_id, state="COMPLETED", step_index=next_idx, snapshot={"completed": True})
            if updated:
                self._maybe_record_verified_experience(updated, plan)
                updated = self.store.get_task(task_id) or updated
            return {"task": updated, "decision": "COMPLETED", "verification": verification.__dict__}

        next_step = plan.steps[next_idx]
        if next_step.risk_tier == "EXTERNAL_OR_SUBMIT":
            next_grants = dict(final_meta.get("approval_grants") or {})
            next_grants.pop(next_step.id, None)
            final_meta["approval_grants"] = next_grants
        next_grant = (final_meta.get("approval_grants") or {}).get(next_step.id) or {}
        next_state = (
            "AWAITING_APPROVAL"
            if (
                next_step.risk_tier == "EXTERNAL_OR_SUBMIT"
                or next_step.id not in task["approved_steps"]
                or not next_grant
                or next_grant.get("used") is True
            )
            else "EXECUTING"
        )
        updated = self.store.update_task(
            task_id,
            state=next_state,
            current_step_index=next_idx,
            error="",
            metadata=final_meta,
            expected_revision=task.get("revision"),
            expected_state="EXECUTING",
        )
        self.store.save_checkpoint(task_id, state=next_state, step_index=next_idx, snapshot={"next_step": next_step.id})
        return {"task": updated, "decision": next_state, "verification": verification.__dict__}

    def _maybe_record_verified_experience(self, task: dict[str, Any], plan: TaskPlan) -> dict[str, Any] | None:
        """Promote eligible verified read/safe-interaction workflows into deduplicated experience memory."""
        if task.get("state") != "COMPLETED":
            return None
        if any(s.requires_vision or s.risk_tier == "EXTERNAL_OR_SUBMIT" for s in plan.steps):
            return None
        recorded_steps = [row for row in (task.get("steps") or []) if row.get("status") == "COMPLETED"]
        if len(recorded_steps) < len(plan.steps):
            return None
        if any(row.get("postcondition_status") != "VERIFIED" for row in recorded_steps):
            return None
        meta = dict(task.get("metadata") or {})
        principal = normalize_principal_hash(
            meta.get("mcp_principal_hash") or meta.get("experience_principal_hash")
        )
        safe_steps = [
            {
                "action": step.action,
                "description": sanitize_memory_text(step.description, max_len=160),
                "expected_postcondition": sanitize_memory_text(step.expected_postcondition, max_len=160),
            }
            for step in plan.steps
        ]
        goal_preview = sanitize_memory_text(task.get("goal") or "", max_len=160)
        summary = (
            f"Verified {len(plan.steps)} step(s) for '{goal_preview}' "
            f"(intent={plan.goal_intent}). Outcome: {sanitize_memory_text(plan.expected_outcome, max_len=300)}"
        )
        try:
            exp = self.store.record_verified_experience(
                task_id=str(task["id"]),
                origin=str(task["origin"]),
                goal=str(task["goal"]),
                goal_intent=plan.goal_intent,
                summary=summary,
                verified_steps=safe_steps,
                privacy_mode=str(task.get("privacy_mode") or "local_only"),
                principal_hash=principal,
                source="verified_execution",
            )
            meta["recorded_experience_id"] = exp["experience_id"]
            self.store.update_task(
                str(task["id"]),
                metadata=meta,
                expected_revision=task.get("revision"),
                expected_state="COMPLETED",
            )
            return exp
        except (ValueError, AgentMemoryUnavailableError, AgentTaskConflictError):
            return None

    async def recover_task_async(
        self,
        task_id: str,
        req: RecoverTaskRequest,
        *,
        groq_configured: bool | None = None,
        groq_caller=None,
        ollama_caller=None,
    ) -> dict[str, Any]:
        """Bounded recovery & adaptive replanning that preserves completed steps and invalidates old grants."""
        eff_groq_caller = groq_caller or self.groq_caller
        eff_ollama_caller = ollama_caller or self.ollama_caller
        eff_groq_ok = bool(groq_configured) if groq_configured is not None else (bool(self.groq_configured_provider()) if self.groq_configured_provider else False)

        with self._state_lock:
            task = self.store.get_task(task_id)
            if not task:
                raise HTTPException(404, detail={"code": "task_not_found", "message": "Agentic task not found."})
            clean_origin = _safe_extract_origin(req.origin)
            if clean_origin != task["origin"]:
                raise HTTPException(403, detail={"code": "origin_mismatch", "message": "Recovery origin does not match task origin."})
            clean_url = _safe_sanitize_url(req.page_url, code="invalid_page_url") if req.page_url else task["page_url"]
            if extract_origin(clean_url) != task["origin"]:
                raise HTTPException(403, detail={"code": "origin_mismatch", "message": "Recovery page URL left authorized origin."})
            if task["state"] in {"COMPLETED", "CANCELLED", "FAILED"}:
                raise HTTPException(409, detail={"code": "task_terminal", "message": f"Task is already {task['state']} and cannot recover."})
            if task["state"] != "PAUSED":
                raise HTTPException(409, detail={"code": "recovery_not_applicable", "message": f"Task must be PAUSED before recovery, got {task['state']}."})

            meta = dict(task.get("metadata") or {})
            budgets = dict(meta.get("budgets") or {})
            max_replan = int(budgets.get("max_replan_attempts", 2))
            replan_used = int(budgets.get("replan_attempts_used", 0))
            max_calls = int(budgets.get("max_provider_calls", 6))
            calls_used = int(budgets.get("provider_calls_used", 0))
            deadline_epoch = budgets.get("deadline_epoch")

            if (isinstance(deadline_epoch, (int, float)) and time.time() > float(deadline_epoch)) or replan_used >= max_replan:
                err_msg = "Task recovery budget or execution deadline exhausted."
                meta["recovery_pending"] = False
                meta["planning_token"] = ""
                meta["execution_ready"] = False
                failed = self.store.update_task(
                    task_id,
                    state="FAILED",
                    error=err_msg,
                    metadata=meta,
                    expected_revision=task.get("revision"),
                    expected_state="PAUSED",
                )
                self.store.save_checkpoint(task_id, state="FAILED", step_index=task["current_step_index"], snapshot={"reason": "budget_exhausted"})
                return failed or task

            if req.fresh_dom_snapshot.get("restricted") is True:
                meta["recovery_pending"] = False
                meta["execution_ready"] = False
                blocked = self.store.update_task(
                    task_id,
                    state="FAILED",
                    error="Restricted browser context detected during fresh observation; recovery stopped.",
                    metadata=meta,
                    expected_revision=task.get("revision"),
                    expected_state="PAUSED",
                )
                self.store.save_checkpoint(task_id, state="FAILED", step_index=task["current_step_index"], snapshot={"reason": "restricted_context"})
                return blocked or task

            goal_info = classify_goal_intent(task["goal"], clean_url, req.fresh_dom_snapshot)
            old_plan = TaskPlan.model_validate(task["plan"])
            idx = int(task["current_step_index"])
            completed_ids = {s["step_id"] for s in (task.get("steps") or []) if s.get("status") == "COMPLETED"}
            completed_steps = [s for pos, s in enumerate(old_plan.steps) if pos < idx or s.id in completed_ids]
            completed_id_list = [s.id for s in completed_steps]
            failed_step = old_plan.steps[idx].model_dump() if idx < len(old_plan.steps) else None

            # Record superseded version snapshot and invalidate all pending approvals immediately
            versions = list(meta.get("plan_versions") or [])
            versions.append({
                "plan_version": int(old_plan.plan_version),
                "step_count": len(old_plan.steps),
                "superseded_at_step_index": idx,
                "reason": str(sanitize_data(req.reason, configured_secrets()))[:200],
            })
            old_grants = dict(meta.get("approval_grants") or {})
            for gid, gobj in old_grants.items():
                if isinstance(gobj, dict) and gobj.get("used") is not True:
                    gobj["superseded"] = True
                    gobj["used"] = True

            recovery_token = secrets.token_urlsafe(12)
            next_version = int(old_plan.plan_version) + 1
            budgets["replan_attempts_used"] = replan_used + 1
            meta["budgets"] = budgets
            meta["plan_versions"] = versions[-5:]
            meta["superseded_grants"] = {**dict(meta.get("superseded_grants") or {}), **old_grants}
            meta["approval_grants"] = {}
            meta["planning_token"] = recovery_token
            meta["execution_ready"] = False
            meta["recovery_pending"] = False
            meta["recovery_reason"] = str(sanitize_data(req.reason, configured_secrets()))[:300]

            route_req = RouteRequest(
                privacy_mode=task["privacy_mode"],
                requires_vision=goal_info.requires_vision,
                complexity=goal_info.complexity,
                ram_pressure_mb=get_available_ram_mb() if eff_ollama_caller is not None else None,
                groq_configured=eff_groq_ok,
            )
            route_decision = self.router.select(route_req)
            self.store.update_task(
                task_id,
                state="PLANNING",
                approved_steps=completed_id_list,
                error="",
                metadata=meta,
                expected_revision=task.get("revision"),
                expected_state="PAUSED",
            )
            self.store.save_checkpoint(task_id, state="PLANNING", step_index=idx, snapshot={"recovering_version": next_version})

        current_async_task = asyncio.current_task()
        if current_async_task is not None:
            self._inflight_planners[task_id] = current_async_task

        remaining_budget = max(1, MAX_PLAN_STEPS - len(completed_steps))
        was_read_only = all(s.risk_tier == "READ_ONLY" for s in old_plan.steps) and goal_info.safe_read_only_fallback_eligible
        provider_calls = 0
        last_error = ""
        recovered_remaining: TaskPlan | None = None
        chosen_decision: RouteDecision = route_decision
        exec_meta: RouteExecutionMeta | None = None
        used_fallback = False

        try:
            has_caller = (
                req.allow_ai_replan
                and calls_used < max_calls
                and (
                    (route_decision.provider == "groq" and (eff_groq_caller is not None or eff_ollama_caller is not None))
                    or (route_decision.provider == "ollama" and eff_ollama_caller is not None)
                )
            )
            if has_caller:
                messages = build_replan_messages(
                    task["goal"],
                    clean_url,
                    req.fresh_dom_snapshot,
                    completed_steps=[s.model_dump() for s in completed_steps],
                    failed_step=failed_step,
                    failure_category=str((meta.get("pending_recovery") or {}).get("category") or ""),
                    failure_reason=req.reason,
                    plan_version=next_version,
                    goal_info=goal_info,
                )
                for parse_attempt in range(2):
                    if calls_used + provider_calls >= max_calls:
                        break
                    latest = self.store.get_task(task_id)
                    if not latest or latest["state"] != "PLANNING" or str((latest.get("metadata") or {}).get("planning_token") or "") != recovery_token:
                        return latest or task
                    try:
                        chosen_decision, raw_output, exec_meta = await self.router.execute_with_meta(
                            route_req,
                            messages,
                            groq_caller=eff_groq_caller,
                            ollama_caller=eff_ollama_caller,
                        )
                        provider_calls += exec_meta.provider_calls
                    except asyncio.CancelledError:
                        raise
                    except PrivacyPolicyError:
                        raise
                    except Exception as exc:
                        last_error = str(exc) or type(exc).__name__
                        break

                    latest = self.store.get_task(task_id)
                    if not latest or latest["state"] != "PLANNING" or str((latest.get("metadata") or {}).get("planning_token") or "") != recovery_token:
                        return latest or task

                    try:
                        candidate = parse_and_validate_plan(
                            raw_output,
                            task["goal"],
                            clean_url,
                            goal_info=goal_info,
                            plan_source="ai_dynamic",
                            task_id=task_id,
                            plan_version=next_version,
                            parent_plan_version=int(old_plan.plan_version),
                            completed_verified_step_ids=completed_id_list,
                            max_steps=remaining_budget,
                        )
                        if was_read_only and any(s.risk_tier != "READ_ONLY" for s in candidate.steps):
                            raise ValueError("Adaptive replan cannot escalate a read-only task to mutating or navigation steps.")
                        if any(s.id in set(completed_id_list) for s in candidate.steps):
                            raise ValueError("Adaptive replan cannot reuse already-completed step IDs.")
                        recovered_remaining = candidate
                        break
                    except (ValueError, TypeError, KeyError) as exc:
                        last_error = str(exc)
                        if parse_attempt == 0:
                            continue
                        break
            else:
                last_error = "AI replanning unavailable or disabled; using safe recovery check."
        except asyncio.CancelledError:
            with self._state_lock:
                latest = self.store.get_task(task_id)
                if latest and latest["state"] == "PLANNING":
                    return self._transition_simple(task_id, "CANCELLED", "Recovery cancelled by user.")
                return latest or task
        except PrivacyPolicyError as exc:
            return self._fail_planning_task(
                task_id=task_id,
                planning_token=recovery_token,
                error_message=str(exc),
                provider_calls=provider_calls,
            )
        finally:
            if self._inflight_planners.get(task_id) is current_async_task:
                self._inflight_planners.pop(task_id, None)

        if recovered_remaining is None:
            if goal_info.safe_read_only_fallback_eligible and remaining_budget >= 3:
                recovered_remaining = create_bounded_recovery_plan(
                    goal=task["goal"],
                    page_url=clean_url,
                    dom_snapshot=req.fresh_dom_snapshot,
                    requires_vision=goal_info.requires_vision,
                    goal_info=goal_info,
                    task_id=task_id,
                    plan_version=next_version,
                    parent_plan_version=int(old_plan.plan_version),
                    completed_verified_step_ids=completed_id_list,
                )
                used_fallback = True
            else:
                return self._fail_planning_task(
                    task_id=task_id,
                    planning_token=recovery_token,
                    error_message=f"Adaptive replanning failed: {last_error}",
                    provider_calls=provider_calls,
                )

        with self._state_lock:
            latest = self.store.get_task(task_id)
            if not latest or latest["state"] != "PLANNING":
                return latest or task
            if str((latest.get("metadata") or {}).get("planning_token") or "") != recovery_token:
                return latest
            merged_steps = [*completed_steps, *recovered_remaining.steps][:MAX_PLAN_STEPS]
            merged_plan = recovered_remaining.model_copy(update={"steps": merged_steps})
            merged_dict = merged_plan.model_dump()
            latest_meta = dict(latest.get("metadata") or {})
            latest_budgets = dict(latest_meta.get("budgets") or {})
            latest_budgets["provider_calls_used"] = int(latest_budgets.get("provider_calls_used") or 0) + provider_calls
            attempts = list(latest_meta.get("recovery_attempts") or [])
            attempts.append({
                "plan_version": next_version,
                "parent_plan_version": int(old_plan.plan_version),
                "plan_source": merged_plan.plan_source,
                "fallback_used": used_fallback,
                "provider_calls": provider_calls,
                "reason": str(sanitize_data(req.reason, configured_secrets()))[:200],
            })
            latest_meta.update({
                "planning_token": "",
                "execution_ready": True,
                "plan_source": merged_plan.plan_source,
                "plan_version": next_version,
                "fallback_used": used_fallback,
                "route_provider": chosen_decision.provider,
                "route_model": chosen_decision.model,
                "allow_cloud": chosen_decision.allow_cloud,
                "provider_calls": int(latest_meta.get("provider_calls") or 0) + provider_calls,
                "budgets": latest_budgets,
                "recovery_attempts": attempts[-10:],
                "context_digest": _hash_task_context(clean_origin, clean_url, merged_dict),
                "approval_grants": {},
                "pending_recovery": None,
                "recovery_pending": False,
            })
            updated = self.store.update_task(
                task_id,
                state="AWAITING_APPROVAL",
                current_step_index=len(completed_steps),
                approved_steps=completed_id_list,
                plan=merged_dict,
                error="",
                metadata=latest_meta,
                expected_revision=latest.get("revision"),
                expected_state="PLANNING",
            )
            self.store.save_checkpoint(
                task_id,
                state="AWAITING_APPROVAL",
                step_index=len(completed_steps),
                snapshot={"recovered_plan_version": next_version, "remaining_steps": len(recovered_remaining.steps)},
            )
            return updated or latest

    def pause_task(self, task_id: str) -> dict[str, Any]:
        return self._transition_simple(task_id, "PAUSED", "Paused by user.")

    def resume_task(self, task_id: str) -> dict[str, Any]:
        with self._state_lock:
            task = self.store.get_task(task_id)
            if not task:
                raise HTTPException(404, detail={"code": "task_not_found", "message": "Agentic task not found."})
            if task["state"] != "PAUSED":
                raise HTTPException(409, detail={"code": "not_paused", "message": f"Task is {task['state']}, not PAUSED."})
            plan = TaskPlan.model_validate(task["plan"])
            idx = task["current_step_index"]
            meta = dict(task.get("metadata") or {})
            grants = meta.get("approval_grants") if isinstance(meta.get("approval_grants"), dict) else {}
            next_step = plan.steps[idx] if idx < len(plan.steps) else None
            grant = grants.get(next_step.id) if (next_step is not None and isinstance(grants.get(next_step.id), dict)) else None
            has_unconsumed_grant = bool(grant and grant.get("used") is not True)
            if (
                next_step is not None
                and (
                    next_step.risk_tier == "EXTERNAL_OR_SUBMIT"
                    or next_step.id not in task["approved_steps"]
                    or meta.get("recovery_pending")
                    or not has_unconsumed_grant
                )
            ):
                target_state = "AWAITING_APPROVAL"
            else:
                target_state = "EXECUTING"
            updated = self.store.update_task(
                task_id,
                state=target_state,
                error="",
                expected_revision=task.get("revision"),
                expected_state="PAUSED",
            )
            self.store.save_checkpoint(task_id, state=target_state, step_index=idx, snapshot={"resumed": True})
            return updated

    def cancel_task(self, task_id: str) -> dict[str, Any]:
        with self._state_lock:
            inflight = self._inflight_planners.get(task_id)
            if inflight is not None and not inflight.done():
                inflight.cancel()
            return self._transition_simple(task_id, "CANCELLED", "Cancelled by user.")

    def _transition_simple(self, task_id: str, target_state: str, reason: str) -> dict[str, Any]:
        with self._state_lock:
            task = self.store.get_task(task_id)
            if not task:
                raise HTTPException(404, detail={"code": "task_not_found", "message": "Agentic task not found."})
            if not self.transition_allowed(task["state"], target_state):
                raise HTTPException(409, detail={"code": "invalid_transition", "message": f"Cannot transition {task['state']} -> {target_state}."})
            meta = dict(task.get("metadata") or {})
            if target_state in {"CANCELLED", "FAILED"}:
                meta["planning_token"] = ""
                meta["execution_ready"] = False
                meta["recovery_pending"] = False
                meta["pending_recovery"] = None
                grants = dict(meta.get("approval_grants") or {})
                for gobj in grants.values():
                    if isinstance(gobj, dict) and gobj.get("used") is not True:
                        gobj["superseded"] = True
                        gobj["used"] = True
                meta["approval_grants"] = grants
            updated = self.store.update_task(
                task_id,
                state=target_state,
                error=reason if target_state != "PAUSED" else "",
                metadata=meta,
                expected_revision=task.get("revision"),
                expected_state=task["state"],
            )
            self.store.save_checkpoint(
                task_id,
                state=target_state,
                step_index=task["current_step_index"],
                snapshot={"reason": reason},
            )
            return updated


class BrowserSessionHeartbeatRequest(BaseModel):
    browser_session_id: str = Field(min_length=4, max_length=64, pattern=r"^[a-zA-Z0-9_-]{4,64}$")
    page_url: str = Field(min_length=4, max_length=2048)
    dom_digest: str = Field(default="", max_length=128)
    summary: dict[str, Any] = Field(default_factory=dict)
    ttl_seconds: float = Field(default=120.0, ge=5.0, le=600.0)


def create_agentic_router(
    orchestrator_provider=None,
    groq_configured_provider=None,
    groq_caller=None,
    ollama_caller=None,
) -> APIRouter:
    """Create the feature-flagged, Bearer-authenticated /agent/* APIRouter."""
    default_orchestrator = AgenticOrchestrator(
        groq_caller=groq_caller,
        ollama_caller=ollama_caller,
        groq_configured_provider=groq_configured_provider,
    )

    def get_orchestrator() -> AgenticOrchestrator:
        return orchestrator_provider() if orchestrator_provider else default_orchestrator

    def require_agentic_access(request: Request) -> None:
        if not env_flag("AGENTIC_V3_ENABLED", False):
            raise HTTPException(status_code=404, detail="Not Found")
        require_bearer_token(
            request.headers.get("authorization", ""),
            "AGENT_API_TOKEN",
            label="Agentic",
        )

    router = APIRouter(
        prefix="/agent",
        tags=["agentic"],
        dependencies=[Depends(require_agentic_access)],
    )

    def _origin_allowlist_required() -> bool:
        return env_flag("AGENTIC_REQUIRE_BACKEND_ORIGIN_ALLOWLIST", True)

    def _require_backend_authorized_origin(orch: AgenticOrchestrator, raw_url: str) -> None:
        if not _origin_allowlist_required():
            return
        try:
            clean_origin = extract_origin(sanitize_origin_url(raw_url))
        except ValueError as exc:
            raise HTTPException(422, detail={"code": "invalid_origin", "message": str(exc)}) from exc
        if not orch.store.is_origin_authorized(clean_origin, principal_hash="extension_ui"):
            raise HTTPException(
                403,
                detail={
                    "code": "origin_not_authorized",
                    "message": "Authorize this website in Agentic V3 before running backend actions.",
                    "origin": clean_origin,
                },
            )

    @router.get("/status")
    def agent_status(orch: AgenticOrchestrator = Depends(get_orchestrator)):
        try:
            tasks = orch.store.list_tasks(limit=20)
            authorized_count = orch.store.count_authorized_origins(principal_hash="extension_ui")
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)
        return {
            "enabled": True,
            "active_tasks": sum(1 for t in tasks if t["state"] in {"PLANNING", "AWAITING_CLARIFICATION", "AWAITING_APPROVAL", "EXECUTING", "VERIFYING", "PAUSED"}),
            "recent_tasks": len(tasks),
            "db_isolated": True,
            "dynamic_planner": True,
            "authorized_origins_count": authorized_count,
            "origin_allowlist_required": _origin_allowlist_required(),
        }

    @router.get("/origins")
    def agent_list_authorized_origins(
        limit: int = Query(default=100, ge=1, le=200),
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        try:
            items = orch.store.list_authorized_origins(principal_hash="extension_ui", limit=limit)
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)
        return {
            "items": items,
            "count": len(items),
            "db_isolated": True,
            "principal_isolated": True,
            "enforcement_required": _origin_allowlist_required(),
        }

    @router.post("/origins")
    def agent_authorize_origin(
        req: OriginAuthorizationRequest,
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        if req.trusted_user_gesture is not True:
            raise HTTPException(
                403,
                detail={"code": "untrusted_origin_authorization", "message": "Explicit user gesture is required to authorize a website."},
            )
        try:
            return orch.store.authorize_origin(
                req.origin,
                principal_hash="extension_ui",
                source="extension_ui",
            )
        except ValueError as exc:
            raise HTTPException(422, detail={"code": "invalid_origin", "message": str(exc)}) from exc
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)

    @router.post("/origins/revoke")
    def agent_revoke_origin(
        req: OriginAuthorizationRequest,
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        if req.trusted_user_gesture is not True:
            raise HTTPException(
                403,
                detail={"code": "untrusted_origin_revocation", "message": "Explicit user gesture is required to revoke a website."},
            )
        try:
            clean_origin = extract_origin(sanitize_origin_url(req.origin))
            revoked = orch.store.revoke_authorized_origin(clean_origin, principal_hash="extension_ui")
            return {"revoked": bool(revoked), "origin": clean_origin, "verified": False}
        except ValueError as exc:
            raise HTTPException(422, detail={"code": "invalid_origin", "message": str(exc)}) from exc
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)

    @router.post("/plan")
    async def agent_plan(req: PlanRequest, orch: AgenticOrchestrator = Depends(get_orchestrator)):
        try:
            _require_backend_authorized_origin(orch, req.url)
            groq_ok = bool(groq_configured_provider()) if groq_configured_provider else False
            return await orch.create_and_plan_async(
                CreateTaskRequest(
                    goal=req.goal,
                    url=req.url,
                    privacy_mode=req.privacy_mode,
                    requires_vision=req.requires_vision,
                    dom_snapshot=req.dom_snapshot,
                    idempotency_key=req.idempotency_key,
                    task_id=req.task_id,
                    allow_fallback=req.allow_fallback,
                    latency_budget_ms=req.latency_budget_ms,
                    use_experience_memory=req.use_experience_memory,
                    use_plan_cache=req.use_plan_cache,
                    use_omnimind_memory=req.use_omnimind_memory,
                ),
                groq_configured=groq_ok,
                groq_caller=groq_caller or orch.groq_caller,
                ollama_caller=ollama_caller or orch.ollama_caller,
                principal_hash="extension_ui",
                task_origin_actor="extension_ui",
            )
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)
        except ValueError as exc:
            raise HTTPException(422, detail={"code": "plan_rejected", "message": str(exc)}) from exc
        except RuntimeError as exc:
            raise HTTPException(422, detail={"code": "privacy_policy_blocked", "message": str(exc)}) from exc

    @router.post("/tasks")
    async def agent_create_task(req: CreateTaskRequest, orch: AgenticOrchestrator = Depends(get_orchestrator)):
        try:
            _require_backend_authorized_origin(orch, req.url)
            groq_ok = bool(groq_configured_provider()) if groq_configured_provider else False
            return await orch.create_and_plan_async(
                req,
                groq_configured=groq_ok,
                groq_caller=groq_caller or orch.groq_caller,
                ollama_caller=ollama_caller or orch.ollama_caller,
                principal_hash="extension_ui",
                task_origin_actor="extension_ui",
            )
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)
        except ValueError as exc:
            raise HTTPException(422, detail={"code": "plan_rejected", "message": str(exc)}) from exc
        except RuntimeError as exc:
            raise HTTPException(422, detail={"code": "privacy_policy_blocked", "message": str(exc)}) from exc

    @router.get("/tasks")
    def agent_list_tasks(
        limit: int = Query(default=20, ge=1, le=100),
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        try:
            return {"items": orch.store.list_tasks(limit=limit)}
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)

    @router.get("/tasks/{task_id}")
    def agent_get_task(task_id: str, orch: AgenticOrchestrator = Depends(get_orchestrator)):
        try:
            task = orch.store.get_task(task_id)
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)
        if not task:
            raise HTTPException(404, detail={"code": "task_not_found", "message": "Agentic task not found."})
        return task

    @router.post("/tasks/{task_id}/approve")
    def agent_approve_task(
        task_id: str,
        req: ApproveTaskRequest,
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        try:
            task = orch.store.get_task(task_id)
            if task:
                _require_backend_authorized_origin(orch, task["origin"])
            return orch.approve_task(task_id, req, actor_scope="extension_ui")
        except AgentTaskConflictError as exc:
            raise HTTPException(409, detail={"code": "concurrent_task_conflict", "message": str(exc)}) from exc
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)

    @router.post("/tasks/{task_id}/step")
    async def agent_step_task(
        task_id: str,
        req: StepObservationRequest,
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        try:
            task = orch.store.get_task(task_id)
            if task:
                _require_backend_authorized_origin(orch, task["origin"])
            groq_ok = bool(groq_configured_provider()) if groq_configured_provider else False
            return await orch.record_step_observation_async(
                task_id,
                req,
                require_grant_id=True,
                execution_source="extension_api",
                groq_configured=groq_ok,
                groq_caller=groq_caller or orch.groq_caller,
                ollama_caller=ollama_caller or orch.ollama_caller,
            )
        except AgentTaskConflictError as exc:
            raise HTTPException(409, detail={"code": "concurrent_task_conflict", "message": str(exc)}) from exc
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)

    @router.post("/tasks/{task_id}/recover")
    async def agent_recover_task(
        task_id: str,
        req: RecoverTaskRequest,
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        try:
            task = orch.store.get_task(task_id)
            if task:
                _require_backend_authorized_origin(orch, task["origin"])
            groq_ok = bool(groq_configured_provider()) if groq_configured_provider else False
            return await orch.recover_task_async(
                task_id,
                req,
                groq_configured=groq_ok,
                groq_caller=groq_caller or orch.groq_caller,
                ollama_caller=ollama_caller or orch.ollama_caller,
            )
        except AgentTaskConflictError as exc:
            raise HTTPException(409, detail={"code": "concurrent_task_conflict", "message": str(exc)}) from exc
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)
        except ValueError as exc:
            raise HTTPException(422, detail={"code": "recovery_rejected", "message": str(exc)}) from exc
        except RuntimeError as exc:
            raise HTTPException(422, detail={"code": "privacy_policy_blocked", "message": str(exc)}) from exc

    @router.get("/tasks/{task_id}/report")
    def agent_task_report(task_id: str, orch: AgenticOrchestrator = Depends(get_orchestrator)):
        try:
            task = orch.store.get_task(task_id)
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)
        if not task:
            raise HTTPException(404, detail={"code": "task_not_found", "message": "Agentic task not found."})
        return build_task_outcome_report(task)

    @router.post("/tasks/{task_id}/pause")
    def agent_pause_task(task_id: str, orch: AgenticOrchestrator = Depends(get_orchestrator)):
        try:
            return orch.pause_task(task_id)
        except AgentTaskConflictError as exc:
            raise HTTPException(409, detail={"code": "concurrent_task_conflict", "message": str(exc)}) from exc
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)

    @router.post("/tasks/{task_id}/resume")
    def agent_resume_task(task_id: str, orch: AgenticOrchestrator = Depends(get_orchestrator)):
        try:
            task = orch.store.get_task(task_id)
            if task:
                _require_backend_authorized_origin(orch, task["origin"])
            return orch.resume_task(task_id)
        except AgentTaskConflictError as exc:
            raise HTTPException(409, detail={"code": "concurrent_task_conflict", "message": str(exc)}) from exc
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)

    @router.post("/tasks/{task_id}/cancel")
    def agent_cancel_task(task_id: str, orch: AgenticOrchestrator = Depends(get_orchestrator)):
        try:
            return orch.cancel_task(task_id)
        except AgentTaskConflictError as exc:
            raise HTTPException(409, detail={"code": "concurrent_task_conflict", "message": str(exc)}) from exc
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)

    @router.post("/sessions/heartbeat")
    def agent_register_browser_session(
        req: BrowserSessionHeartbeatRequest,
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        try:
            _require_backend_authorized_origin(orch, req.page_url)
            return orch.store.upsert_browser_session(
                browser_session_id=req.browser_session_id,
                page_url=req.page_url,
                dom_digest=req.dom_digest,
                summary=req.summary,
                ttl_seconds=req.ttl_seconds,
                principal_hash="extension_ui",
            )
        except PermissionError as exc:
            raise HTTPException(403, detail={"code": "session_ownership_mismatch", "message": str(exc)}) from exc
        except ValueError as exc:
            raise HTTPException(422, detail={"code": "invalid_session_url", "message": str(exc)}) from exc
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)

    @router.delete("/sessions/{browser_session_id}")
    def agent_delete_browser_session(
        browser_session_id: str,
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        try:
            removed = orch.store.delete_browser_session(browser_session_id, principal_hash="extension_ui")
            return {"deleted": bool(removed), "browser_session_id": browser_session_id}
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)

    @router.get("/memory/experiences")
    def agent_list_experiences(
        origin: str | None = Query(default=None, max_length=256),
        limit: int = Query(default=20, ge=1, le=50),
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        try:
            items = orch.store.list_experiences(
                origin=origin,
                principal_hash="extension_ui",
                limit=limit,
            )
            return {"items": items, "principal_isolated": True}
        except ValueError as exc:
            raise HTTPException(422, detail={"code": "invalid_origin", "message": str(exc)}) from exc
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)

    @router.delete("/memory/experiences/{experience_id}")
    def agent_delete_experience(
        experience_id: str,
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        try:
            deleted = orch.store.delete_experience(experience_id, principal_hash="extension_ui")
            return {"deleted": bool(deleted), "experience_id": experience_id}
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)

    @router.get("/memory/omnimind/health")
    async def agent_omnimind_health(orch: AgenticOrchestrator = Depends(get_orchestrator)):
        client = orch.get_omnimind_client()
        if client is None:
            return {"enabled": False, "status": "disabled", "sqlite_authoritative": True}
        try:
            health = await client.health_check()
            return {"enabled": True, "sqlite_authoritative": True, **health}
        except OmniMindError as exc:
            return {
                "enabled": True,
                "status": "unavailable",
                "sqlite_authoritative": True,
                "fallback": "sqlite",
                "error": sanitize_memory_text(str(exc), max_len=240),
            }

    @router.get("/memory/omnimind/tasks")
    async def agent_omnimind_tasks(
        project_id: str | None = Query(default=None, max_length=100),
        limit: int = Query(default=10, ge=1, le=50),
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        client = orch.get_omnimind_client()
        if client is None:
            return {"enabled": False, "status": "disabled", "tasks": []}
        try:
            args: dict[str, Any] = {"limit": limit}
            if project_id:
                args["project_id"] = project_id
            res = await client.call_tool("brain_tasks", args)
            return {**res, "enabled": True, "status": "ok"}
        except OmniMindError as exc:
            return {"enabled": True, "status": "unavailable", "tasks": [], "error": sanitize_memory_text(str(exc), max_len=240)}

    @router.post("/tasks/{task_id}/omnimind-save")
    async def agent_omnimind_save_experience(
        task_id: str,
        req: OmniMindSaveRequest,
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        if req.trusted_user_gesture is not True or req.explicit_user_authorization is not True:
            raise HTTPException(403, detail={"code": "omnimind_write_authorization_required", "message": "Explicit user authorization and gesture are required."})
        client = orch.get_omnimind_client()
        if client is None:
            raise HTTPException(409, detail={"code": "omnimind_disabled", "message": "Enable OMNIMIND_ENABLED before capturing experiences to OmniMind."})
        try:
            task = orch.store.get_task(task_id)
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)
        if not task:
            raise HTTPException(404, detail={"code": "task_not_found", "message": "Agentic task not found."})
        if task.get("state") != "COMPLETED":
            raise HTTPException(409, detail={"code": "task_not_completed", "message": f"Only COMPLETED tasks can be saved to OmniMind (current state: {task.get('state')})."})
        meta = dict(task.get("metadata") or {})
        if meta.get("mcp_principal_hash"):
            raise HTTPException(403, detail={"code": "cross_principal_denied", "message": "External MCP-owned tasks cannot write directly to personal OmniMind notes without local UI authorization."})
        plan = TaskPlan.model_validate(task["plan"])
        verified_steps = [
            {
                "action": s.action,
                "description": s.description,
                "expected_postcondition": s.expected_postcondition,
            }
            for s in plan.steps
        ]
        summary = f"{plan.goal}: {plan.expected_outcome}"
        try:
            res = await client.capture_verified_experience(
                task=task,
                summary=summary,
                verified_steps=verified_steps,
                explicit_user_authorization=True,
                session_id=req.session_id,
                project_id=req.project_id,
            )
            return res
        except OmniMindPermissionError as exc:
            raise HTTPException(403, detail={"code": "omnimind_write_blocked", "message": str(exc)}) from exc
        except OmniMindError as exc:
            raise HTTPException(503, detail={"code": "omnimind_unavailable", "message": sanitize_memory_text(str(exc), max_len=240)}) from exc

    @router.post("/tasks/{task_id}/omnimind-checkpoint")
    async def agent_omnimind_checkpoint_task(
        task_id: str,
        req: OmniMindCheckpointRequest,
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        if req.trusted_user_gesture is not True or req.explicit_user_authorization is not True:
            raise HTTPException(403, detail={"code": "omnimind_write_authorization_required", "message": "Explicit user authorization and gesture are required."})
        client = orch.get_omnimind_client()
        if client is None:
            raise HTTPException(409, detail={"code": "omnimind_disabled", "message": "Enable OMNIMIND_ENABLED before recording OmniMind checkpoints."})
        try:
            task = orch.store.get_task(task_id)
        except AgentMemoryUnavailableError as exc:
            _raise_storage_unavailable(exc)
        if not task:
            raise HTTPException(404, detail={"code": "task_not_found", "message": "Agentic task not found."})
        meta = dict(task.get("metadata") or {})
        if meta.get("mcp_principal_hash") and not env_flag("OMNIMIND_ALLOW_MCP_PRINCIPAL_ACCESS", False):
            raise HTTPException(403, detail={"code": "cross_principal_denied", "message": "External MCP-owned tasks cannot checkpoint directly to personal OmniMind without local opt-in."})
        if task["state"] in {"CANCELLED", "FAILED"}:
            raise HTTPException(409, detail={"code": "task_terminal", "message": f"Cannot checkpoint a {task['state']} task."})
        try:
            res = await client.checkpoint_task_context(
                task=task,
                summary=req.summary,
                next_steps=req.next_steps,
                explicit_user_authorization=True,
                session_id=req.session_id,
                project_id=req.project_id,
                omnimind_task_id=req.omnimind_task_id,
                expected_revision=req.expected_revision,
            )
            return res
        except OmniMindPermissionError as exc:
            raise HTTPException(403, detail={"code": "omnimind_write_blocked", "message": str(exc)}) from exc
        except OmniMindError as exc:
            raise HTTPException(503, detail={"code": "omnimind_unavailable", "message": sanitize_memory_text(str(exc), max_len=240)}) from exc

    return router
