"""Agentic AI orchestrator state machine and /agent/* FastAPI router (disabled by default)."""
from typing import Any, Literal
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field

from agentic_memory import AgentMemoryStore, extract_origin, sanitize_origin_url
from agentic_planner import (
    PlanRequest,
    PlanStep,
    TaskPlan,
    create_bounded_plan,
    validate_goal_policy,
)
from agentic_router import AgenticModelRouter, RouteRequest
from agentic_verifier import FailureClass, decide_retry, verify_step_postcondition
from local_security import env_flag, require_bearer_token


TaskState = Literal[
    "IDLE",
    "PLANNING",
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
    "PLANNING": {"AWAITING_APPROVAL", "FAILED", "CANCELLED"},
    "AWAITING_APPROVAL": {"EXECUTING", "PAUSED", "CANCELLED", "FAILED"},
    "EXECUTING": {"VERIFYING", "AWAITING_APPROVAL", "PAUSED", "CANCELLED", "FAILED"},
    "VERIFYING": {"EXECUTING", "AWAITING_APPROVAL", "COMPLETED", "PAUSED", "CANCELLED", "FAILED"},
    "PAUSED": {"AWAITING_APPROVAL", "EXECUTING", "CANCELLED", "FAILED"},
    "COMPLETED": set(),
    "CANCELLED": set(),
    "FAILED": set(),
}


class CreateTaskRequest(BaseModel):
    goal: str = Field(min_length=3, max_length=2000)
    url: str = Field(min_length=4, max_length=2048)
    privacy_mode: Literal["local_only", "cloud_allowed"] = "cloud_allowed"
    requires_vision: bool = False
    dom_snapshot: dict[str, Any] = Field(default_factory=dict)


class ApproveTaskRequest(BaseModel):
    origin: str = Field(min_length=4, max_length=256)
    approved_step_ids: list[str] = Field(min_length=1, max_length=15)
    trusted_user_gesture: bool


class StepObservationRequest(BaseModel):
    step_id: str = Field(min_length=1, max_length=32)
    origin: str = Field(min_length=4, max_length=256)
    attempt: int = Field(default=1, ge=1, le=3)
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
    ):
        self.store = store or AgentMemoryStore()
        self.router = router or AgenticModelRouter()

    @staticmethod
    def transition_allowed(current: str, target: str) -> bool:
        return target in VALID_TRANSITIONS.get(current, set())

    def create_and_plan(self, req: CreateTaskRequest, *, groq_configured: bool = False) -> dict[str, Any]:
        validate_goal_policy(req.goal, req.url)
        route_decision = self.router.select(
            RouteRequest(
                privacy_mode=req.privacy_mode,
                requires_vision=req.requires_vision,
                groq_configured=groq_configured,
            )
        )
        plan = create_bounded_plan(
            goal=req.goal,
            page_url=req.url,
            dom_snapshot=req.dom_snapshot,
            requires_vision=req.requires_vision,
        )
        task = self.store.create_task(
            goal=plan.goal,
            page_url=req.url,
            state="AWAITING_APPROVAL",
            privacy_mode=req.privacy_mode,
            plan=plan.model_dump(),
            metadata={
                "route_provider": route_decision.provider,
                "route_model": route_decision.model,
                "allow_cloud": route_decision.allow_cloud,
            },
        )
        self.store.save_checkpoint(
            task["id"],
            state="AWAITING_APPROVAL",
            step_index=0,
            snapshot={"planned_steps": len(plan.steps)},
        )
        return self.store.get_task(task["id"])

    def approve_task(self, task_id: str, req: ApproveTaskRequest) -> dict[str, Any]:
        if req.trusted_user_gesture is not True:
            raise HTTPException(403, detail={"code": "untrusted_gesture", "message": "Trusted user confirmation is required."})
        task = self.store.get_task(task_id)
        if not task:
            raise HTTPException(404, detail={"code": "task_not_found", "message": "Agentic task not found."})
        if task["state"] in {"COMPLETED", "CANCELLED", "FAILED"}:
            raise HTTPException(409, detail={"code": "task_terminal", "message": f"Task is already {task['state']}."})
        request_origin = extract_origin(sanitize_origin_url(req.origin))
        if request_origin != task["origin"]:
            raise HTTPException(403, detail={"code": "origin_mismatch", "message": "Approval origin does not match task origin."})
        if not self.transition_allowed(task["state"], "EXECUTING"):
            raise HTTPException(409, detail={"code": "invalid_transition", "message": f"Cannot approve from state {task['state']}."})
        plan = TaskPlan.model_validate(task["plan"])
        valid_ids = {step.id for step in plan.steps}
        if not set(req.approved_step_ids).issubset(valid_ids):
            raise HTTPException(422, detail={"code": "invalid_steps", "message": "Approved step IDs do not match the task plan."})
        merged = list(dict.fromkeys([*task["approved_steps"], *req.approved_step_ids]))
        updated = self.store.update_task(task_id, state="EXECUTING", approved_steps=merged, error="")
        self.store.save_checkpoint(
            task_id,
            state="EXECUTING",
            step_index=task["current_step_index"],
            snapshot={"approved_steps": merged},
        )
        return updated

    def record_step_observation(self, task_id: str, req: StepObservationRequest) -> dict[str, Any]:
        task = self.store.get_task(task_id)
        if not task:
            raise HTTPException(404, detail={"code": "task_not_found", "message": "Agentic task not found."})
        if task["state"] != "EXECUTING":
            raise HTTPException(409, detail={"code": "not_executing", "message": f"Task state is {task['state']}, expected EXECUTING."})
        if extract_origin(sanitize_origin_url(req.origin)) != task["origin"]:
            raise HTTPException(403, detail={"code": "origin_mismatch", "message": "Step origin does not match task origin."})
        plan = TaskPlan.model_validate(task["plan"])
        idx = task["current_step_index"]
        if idx >= len(plan.steps):
            raise HTTPException(409, detail={"code": "no_pending_step", "message": "No remaining steps to verify."})
        step: PlanStep = plan.steps[idx]
        if step.id != req.step_id:
            raise HTTPException(422, detail={"code": "step_mismatch", "message": f"Expected step {step.id}, got {req.step_id}."})
        if step.id not in task["approved_steps"]:
            raise HTTPException(403, detail={"code": "step_not_approved", "message": f"Step {step.id} requires explicit approval first."})

        if req.failure_class is not None:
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
                details={"failure_class": req.failure_class, "error": req.error_message, "retry_reason": retry.reason},
            )
            if retry.should_retry:
                return {"task": self.store.get_task(task_id), "decision": "RETRY", "retry": retry.__dict__}
            next_state = "CANCELLED" if req.failure_class == "USER_ABORT" else "FAILED"
            updated = self.store.update_task(task_id, state=next_state, error=req.error_message or retry.reason)
            self.store.save_checkpoint(task_id, state=next_state, step_index=idx, snapshot={"reason": retry.reason})
            return {"task": updated, "decision": next_state, "retry": retry.__dict__}

        verification = verify_step_postcondition(step, req.before_snapshot, req.after_snapshot)
        if verification.status != "VERIFIED":
            self.store.record_step(
                task_id,
                step_index=idx,
                step_id=step.id,
                action=step.action,
                risk_tier=step.risk_tier,
                status="UNVERIFIED" if verification.status == "UNVERIFIED" else "FAILED",
                attempt=req.attempt,
                postcondition_status=verification.status,
                details={"reason": verification.reason, **verification.details},
            )
            next_state = "PAUSED" if verification.status == "UNVERIFIED" else "FAILED"
            updated = self.store.update_task(task_id, state=next_state, error=verification.reason)
            self.store.save_checkpoint(task_id, state=next_state, step_index=idx, snapshot={"verification": verification.status})
            return {"task": updated, "decision": next_state, "verification": verification.__dict__}

        self.store.record_step(
            task_id,
            step_index=idx,
            step_id=step.id,
            action=step.action,
            risk_tier=step.risk_tier,
            status="COMPLETED",
            attempt=req.attempt,
            postcondition_status="VERIFIED",
            details={"reason": verification.reason},
        )
        next_idx = idx + 1
        if next_idx >= len(plan.steps):
            updated = self.store.update_task(task_id, state="COMPLETED", current_step_index=next_idx, error="")
            self.store.save_checkpoint(task_id, state="COMPLETED", step_index=next_idx, snapshot={"completed": True})
            return {"task": updated, "decision": "COMPLETED", "verification": verification.__dict__}

        next_step = plan.steps[next_idx]
        next_state = (
            "AWAITING_APPROVAL"
            if (next_step.risk_tier == "EXTERNAL_OR_SUBMIT" or next_step.id not in task["approved_steps"])
            else "EXECUTING"
        )
        updated = self.store.update_task(task_id, state=next_state, current_step_index=next_idx, error="")
        self.store.save_checkpoint(task_id, state=next_state, step_index=next_idx, snapshot={"next_step": next_step.id})
        return {"task": updated, "decision": next_state, "verification": verification.__dict__}

    def pause_task(self, task_id: str) -> dict[str, Any]:
        return self._transition_simple(task_id, "PAUSED", "Paused by user.")

    def resume_task(self, task_id: str) -> dict[str, Any]:
        task = self.store.get_task(task_id)
        if not task:
            raise HTTPException(404, detail={"code": "task_not_found", "message": "Agentic task not found."})
        if task["state"] != "PAUSED":
            raise HTTPException(409, detail={"code": "not_paused", "message": f"Task is {task['state']}, not PAUSED."})
        plan = TaskPlan.model_validate(task["plan"])
        idx = task["current_step_index"]
        target_state = (
            "AWAITING_APPROVAL"
            if idx < len(plan.steps) and (
                plan.steps[idx].risk_tier == "EXTERNAL_OR_SUBMIT"
                or plan.steps[idx].id not in task["approved_steps"]
            )
            else "EXECUTING"
        )
        updated = self.store.update_task(task_id, state=target_state, error="")
        self.store.save_checkpoint(task_id, state=target_state, step_index=idx, snapshot={"resumed": True})
        return updated

    def cancel_task(self, task_id: str) -> dict[str, Any]:
        return self._transition_simple(task_id, "CANCELLED", "Cancelled by user.")

    def _transition_simple(self, task_id: str, target_state: str, reason: str) -> dict[str, Any]:
        task = self.store.get_task(task_id)
        if not task:
            raise HTTPException(404, detail={"code": "task_not_found", "message": "Agentic task not found."})
        if not self.transition_allowed(task["state"], target_state):
            raise HTTPException(409, detail={"code": "invalid_transition", "message": f"Cannot transition {task['state']} -> {target_state}."})
        updated = self.store.update_task(task_id, state=target_state, error=reason if target_state != "PAUSED" else "")
        self.store.save_checkpoint(
            task_id,
            state=target_state,
            step_index=task["current_step_index"],
            snapshot={"reason": reason},
        )
        return updated


def create_agentic_router(
    orchestrator_provider=None,
    groq_configured_provider=None,
) -> APIRouter:
    """Create the feature-flagged, Bearer-authenticated /agent/* APIRouter."""
    default_orchestrator = AgenticOrchestrator()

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

    @router.get("/status")
    def agent_status(orch: AgenticOrchestrator = Depends(get_orchestrator)):
        tasks = orch.store.list_tasks(limit=20)
        return {
            "enabled": True,
            "active_tasks": sum(1 for t in tasks if t["state"] in {"PLANNING", "AWAITING_APPROVAL", "EXECUTING", "VERIFYING", "PAUSED"}),
            "recent_tasks": len(tasks),
            "db_isolated": True,
        }

    @router.post("/plan")
    def agent_plan(req: PlanRequest, orch: AgenticOrchestrator = Depends(get_orchestrator)):
        try:
            groq_ok = bool(groq_configured_provider()) if groq_configured_provider else False
            return orch.create_and_plan(
                CreateTaskRequest(
                    goal=req.goal,
                    url=req.url,
                    privacy_mode=req.privacy_mode,
                    requires_vision=req.requires_vision,
                    dom_snapshot=req.dom_snapshot,
                ),
                groq_configured=groq_ok,
            )
        except ValueError as exc:
            raise HTTPException(422, detail={"code": "plan_rejected", "message": str(exc)}) from exc
        except RuntimeError as exc:
            raise HTTPException(422, detail={"code": "privacy_policy_blocked", "message": str(exc)}) from exc

    @router.post("/tasks")
    def agent_create_task(req: CreateTaskRequest, orch: AgenticOrchestrator = Depends(get_orchestrator)):
        try:
            groq_ok = bool(groq_configured_provider()) if groq_configured_provider else False
            return orch.create_and_plan(req, groq_configured=groq_ok)
        except ValueError as exc:
            raise HTTPException(422, detail={"code": "plan_rejected", "message": str(exc)}) from exc
        except RuntimeError as exc:
            raise HTTPException(422, detail={"code": "privacy_policy_blocked", "message": str(exc)}) from exc

    @router.get("/tasks")
    def agent_list_tasks(
        limit: int = Query(default=20, ge=1, le=100),
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        return {"items": orch.store.list_tasks(limit=limit)}

    @router.get("/tasks/{task_id}")
    def agent_get_task(task_id: str, orch: AgenticOrchestrator = Depends(get_orchestrator)):
        task = orch.store.get_task(task_id)
        if not task:
            raise HTTPException(404, detail={"code": "task_not_found", "message": "Agentic task not found."})
        return task

    @router.post("/tasks/{task_id}/approve")
    def agent_approve_task(
        task_id: str,
        req: ApproveTaskRequest,
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        return orch.approve_task(task_id, req)

    @router.post("/tasks/{task_id}/step")
    def agent_step_task(
        task_id: str,
        req: StepObservationRequest,
        orch: AgenticOrchestrator = Depends(get_orchestrator),
    ):
        return orch.record_step_observation(task_id, req)

    @router.post("/tasks/{task_id}/pause")
    def agent_pause_task(task_id: str, orch: AgenticOrchestrator = Depends(get_orchestrator)):
        return orch.pause_task(task_id)

    @router.post("/tasks/{task_id}/resume")
    def agent_resume_task(task_id: str, orch: AgenticOrchestrator = Depends(get_orchestrator)):
        return orch.resume_task(task_id)

    @router.post("/tasks/{task_id}/cancel")
    def agent_cancel_task(task_id: str, orch: AgenticOrchestrator = Depends(get_orchestrator)):
        return orch.cancel_task(task_id)

    return router
