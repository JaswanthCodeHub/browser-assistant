"""Capability-aware dynamic AI model router for Phase 2 Agentic execution."""
from dataclasses import dataclass
import os
from typing import Awaitable, Callable, Literal


PrivacyMode = Literal["local_only", "cloud_allowed"]


class PrivacyPolicyError(RuntimeError):
    """Raised when a request's privacy policy forbids all available capable models."""


@dataclass(frozen=True)
class RouteRequest:
    privacy_mode: PrivacyMode = "cloud_allowed"
    requires_vision: bool = False
    context_tokens: int = 1024
    latency_budget_ms: int = 15000
    ram_pressure_mb: int | None = None
    groq_configured: bool = False
    ollama_model: str = "llama3"
    groq_text_model: str = "openai/gpt-oss-120b"
    groq_fast_model: str = "openai/gpt-oss-20b"
    groq_vision_model: str = "qwen/qwen3.8-27b"


@dataclass(frozen=True)
class RouteDecision:
    provider: Literal["groq", "ollama"]
    model: str
    reason: str
    privacy_enforced: bool
    allow_cloud: bool


class AgenticModelRouter:
    """Selects Groq vs local Ollama cleanly without exposing credentials."""

    def __init__(
        self,
        *,
        ram_pressure_threshold_mb: int | None = None,
    ):
        threshold = (
            ram_pressure_threshold_mb
            if ram_pressure_threshold_mb is not None
            else int(os.getenv("AGENT_LOCAL_MIN_FREE_RAM_MB", "2500"))
        )
        self.ram_pressure_threshold_mb = max(256, threshold)

    def select(self, req: RouteRequest) -> RouteDecision:
        if req.privacy_mode == "local_only":
            if req.requires_vision:
                raise PrivacyPolicyError(
                    "Local-only privacy mode forbids cloud vision transmission, and no local vision model is configured."
                )
            if req.ram_pressure_mb is not None and req.ram_pressure_mb < self.ram_pressure_threshold_mb:
                raise PrivacyPolicyError(
                    f"Free RAM ({req.ram_pressure_mb} MB) is below the local Ollama safety threshold ({self.ram_pressure_threshold_mb} MB)."
                )
            return RouteDecision(
                provider="ollama",
                model=req.ollama_model,
                reason="privacy_mode=local_only enforced on local Ollama.",
                privacy_enforced=True,
                allow_cloud=False,
            )

        # cloud_allowed path
        if req.requires_vision:
            if not req.groq_configured:
                raise PrivacyPolicyError("Vision step requires a configured Groq vision provider.")
            return RouteDecision(
                provider="groq",
                model=req.groq_vision_model,
                reason="Vision capability routed to Groq vision model.",
                privacy_enforced=False,
                allow_cloud=True,
            )

        if req.groq_configured:
            prefer_fast = req.latency_budget_ms <= 5000 and req.context_tokens <= 4096
            chosen = req.groq_fast_model if prefer_fast else req.groq_text_model
            reason = (
                "Low latency budget routed to compact Groq model."
                if prefer_fast
                else "Text reasoning routed to primary Groq model."
            )
            return RouteDecision(
                provider="groq",
                model=chosen,
                reason=reason,
                privacy_enforced=False,
                allow_cloud=True,
            )

        if req.ram_pressure_mb is not None and req.ram_pressure_mb < self.ram_pressure_threshold_mb:
            raise PrivacyPolicyError(
                "Groq is unconfigured and available RAM is too low to load local Ollama safely."
            )
        return RouteDecision(
            provider="ollama",
            model=req.ollama_model,
            reason="Groq unconfigured; using local Ollama fallback.",
            privacy_enforced=False,
            allow_cloud=False,
        )

    async def execute(
        self,
        req: RouteRequest,
        messages: list[dict],
        *,
        groq_caller: Callable[[list[dict], str], Awaitable[str]] | None = None,
        ollama_caller: Callable[[list[dict]], Awaitable[str]] | None = None,
    ) -> tuple[RouteDecision, str]:
        decision = self.select(req)
        if decision.provider == "groq":
            if groq_caller is None:
                raise RuntimeError("No Groq caller registered for routed step.")
            return decision, await groq_caller(messages, decision.model)
        if ollama_caller is None:
            raise RuntimeError("No Ollama caller registered for routed step.")
        return decision, await ollama_caller(messages)
