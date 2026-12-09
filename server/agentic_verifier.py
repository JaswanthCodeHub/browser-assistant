"""Postcondition verification and bounded self-correction for Phase 2 Agentic steps."""
from dataclasses import dataclass, field
from typing import Any, Literal

from agentic_memory import extract_origin
from agentic_planner import PlanStep, RiskTier


VerificationStatus = Literal["VERIFIED", "UNVERIFIED", "FAILED"]
FailureClass = Literal[
    "TRANSIENT_NETWORK",
    "STALE_ELEMENT",
    "VALIDATION_ERROR",
    "PERMISSION_DENIED",
    "USER_ABORT",
    "POLICY_BLOCKED",
]

_NEVER_RETRY_FAILURES = frozenset({"PERMISSION_DENIED", "USER_ABORT", "POLICY_BLOCKED"})


@dataclass(frozen=True)
class VerificationResult:
    status: VerificationStatus
    reason: str
    details: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class RetryDecision:
    should_retry: bool
    next_attempt: int
    reason: str


def verify_step_postcondition(
    step: PlanStep,
    before_snapshot: dict[str, Any] | None,
    after_snapshot: dict[str, Any] | None,
) -> VerificationResult:
    """Evaluate explicit postconditions; surface UNVERIFIED rather than guessing success."""
    before = before_snapshot or {}
    after = after_snapshot or {}

    if not after:
        return VerificationResult("UNVERIFIED", "No post-action observation snapshot was provided.")

    before_url = before.get("url")
    after_url = after.get("url")

    if step.action == "navigate":
        if not isinstance(after_url, str) or not after_url.strip():
            return VerificationResult("UNVERIFIED", "Post-navigation URL is absent.")
        try:
            after_origin = extract_origin(after_url)
            expected_origin = extract_origin(step.target_url) if step.target_url else (
                extract_origin(before_url) if isinstance(before_url, str) and before_url else after_origin
            )
        except ValueError as exc:
            return VerificationResult("FAILED", f"Invalid navigation URL: {exc}")
        if after_origin != expected_origin:
            return VerificationResult(
                "FAILED",
                "Navigation landed on an unexpected origin.",
                {"expected_origin": expected_origin, "actual_origin": after_origin},
            )
        if before_url and after_url == before_url and step.target_url and step.target_url != before_url:
            return VerificationResult("UNVERIFIED", "URL did not change after navigation step.")
        return VerificationResult("VERIFIED", "Navigation origin and URL postcondition confirmed.")

    if step.action == "fill":
        if after.get("value_retained") is False:
            return VerificationResult("FAILED", "Target input did not retain the entered value.")
        if after.get("value_retained") is True:
            return VerificationResult("VERIFIED", "Input value retention confirmed.")
        return VerificationResult("UNVERIFIED", "Input value retention could not be verified.")

    if step.action == "click":
        if after.get("blocked_reason"):
            return VerificationResult("FAILED", str(after["blocked_reason"]))
        if after.get("dom_changed") is True or after.get("url_changed") is True or after.get("postcondition_matched") is True:
            return VerificationResult("VERIFIED", "Click produced an observable DOM or navigation change.")
        return VerificationResult("UNVERIFIED", "No observable DOM or URL delta after click; review before continuing.")

    if step.action in {"observe", "extract", "query_model", "verify"}:
        if after.get("evidence_present") is False:
            return VerificationResult("FAILED", "Required read/extraction evidence is missing.")
        if after.get("evidence_present") is True or bool(after.get("summary") or after.get("elements")):
            return VerificationResult("VERIFIED", "Read/verification evidence confirmed.")
        return VerificationResult("UNVERIFIED", "Insufficient observation evidence to confirm completion.")

    return VerificationResult("UNVERIFIED", "Unsupported step action for automated postcondition check.")


def decide_retry(
    failure_class: FailureClass,
    risk_tier: RiskTier,
    attempt: int,
    max_retries: int = 2,
) -> RetryDecision:
    """Allow at most 2 bounded retries for safe transient/stale failures; never retry submits or denials."""
    bounded_max = min(2, max(0, int(max_retries)))
    if failure_class in _NEVER_RETRY_FAILURES:
        return RetryDecision(
            False,
            attempt,
            f"Automatic retry forbidden for failure class {failure_class}.",
        )
    if risk_tier == "EXTERNAL_OR_SUBMIT":
        return RetryDecision(
            False,
            attempt,
            "Automatic retry forbidden for EXTERNAL_OR_SUBMIT steps; explicit user re-approval required.",
        )
    if failure_class == "VALIDATION_ERROR" and risk_tier != "READ_ONLY":
        return RetryDecision(
            False,
            attempt,
            "Mutating validation failure requires user review rather than automatic retry.",
        )
    if attempt >= 1 + bounded_max:
        return RetryDecision(
            False,
            attempt,
            f"Retry budget exhausted ({bounded_max} max retries).",
        )
    return RetryDecision(
        True,
        attempt + 1,
        f"Retrying safe {failure_class} (attempt {attempt + 1} of {1 + bounded_max}).",
    )
