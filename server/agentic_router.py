"""Capability-aware dynamic AI model router for Agentic V3 execution & planning."""
import asyncio
import ctypes
from dataclasses import dataclass
import ipaddress
import os
import sys
import threading
import time
from typing import Any, Awaitable, Callable, Literal
from urllib.parse import urlsplit


PrivacyMode = Literal["local_only", "cloud_allowed"]
ComplexityLevel = Literal["simple", "moderate", "complex"]

DEFAULT_OLLAMA_MODEL = "llama3"
DEFAULT_GROQ_TEXT_MODEL = "openai/gpt-oss-120b"
DEFAULT_GROQ_FAST_MODEL = "openai/gpt-oss-20b"
DEFAULT_GROQ_VISION_MODEL = "qwen/qwen3.8-27b"

_RAM_CACHE_LOCK = threading.Lock()
_RAM_CACHE_VALUE: int | None = None
_RAM_CACHE_AT: float = 0.0
_RAM_CACHE_TTL_SECONDS = 2.0


class PrivacyPolicyError(RuntimeError):
    """Raised when a request's privacy policy forbids all available capable models."""


def _probe_available_ram_mb() -> int | None:
    try:
        if sys.platform == "win32":
            class _MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("sullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            stat = _MEMORYSTATUSEX()
            stat.dwLength = ctypes.sizeof(stat)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
                return int(stat.ullAvailPhys // (1024 * 1024))
        elif os.path.exists("/proc/meminfo"):
            with open("/proc/meminfo", encoding="utf-8") as fh:
                for line in fh:
                    if line.startswith("MemAvailable:"):
                        kb = int(line.split()[1])
                        return kb // 1024
    except (OSError, ValueError, AttributeError):
        return None
    return None


def get_available_ram_mb(*, use_cache: bool = True) -> int | None:
    """Measure available host physical RAM cleanly using OS APIs with a short TTL cache."""
    global _RAM_CACHE_VALUE, _RAM_CACHE_AT
    now = time.monotonic()
    if use_cache:
        with _RAM_CACHE_LOCK:
            if _RAM_CACHE_AT > 0.0 and (now - _RAM_CACHE_AT) <= _RAM_CACHE_TTL_SECONDS:
                return _RAM_CACHE_VALUE
    probed = _probe_available_ram_mb()
    with _RAM_CACHE_LOCK:
        _RAM_CACHE_VALUE = probed
        _RAM_CACHE_AT = time.monotonic()
    return probed


def _env_nonempty(name: str, default: str) -> str:
    val = os.getenv(name, "").strip()
    return val or default


def is_ollama_host_local(host: str | None = None) -> tuple[bool, str]:
    """Return True only when configured OLLAMA_HOST resolves strictly to a loopback endpoint."""
    raw = (host if host is not None else os.getenv("OLLAMA_HOST", "")).strip()
    if not raw:
        return True, "http://127.0.0.1:11434"
    probe = raw if "://" in raw else f"http://{raw}"
    try:
        parsed = urlsplit(probe)
    except ValueError:
        return False, raw
    hostname = (parsed.hostname or "").strip().lower().rstrip(".")
    if not hostname:
        return False, raw
    if hostname == "localhost":
        return True, raw
    if hostname == "host.docker.internal" and os.getenv("AGENT_TRUST_DOCKER_HOST_OLLAMA", "").strip().lower() in {"1", "true", "yes", "on"}:
        return True, raw
    try:
        ip = ipaddress.ip_address(hostname)
        return bool(ip.is_loopback), raw
    except ValueError:
        return False, raw


@dataclass(frozen=True)
class RouteRequest:
    privacy_mode: PrivacyMode = "cloud_allowed"
    requires_vision: bool = False
    complexity: ComplexityLevel = "moderate"
    context_tokens: int = 1024
    latency_budget_ms: int = 15000
    ram_pressure_mb: int | None = None
    groq_configured: bool = False
    ollama_model: str | None = None
    groq_text_model: str | None = None
    groq_fast_model: str | None = None
    groq_vision_model: str | None = None


@dataclass(frozen=True)
class RouteDecision:
    provider: Literal["groq", "ollama"]
    model: str
    reason: str
    privacy_enforced: bool
    allow_cloud: bool


@dataclass(frozen=True)
class RouteExecutionMeta:
    decision: RouteDecision
    provider_calls: int
    attempts: int
    fallback_used: bool
    latency_ms: float
    errors: tuple[str, ...] = ()


class AgenticModelRouter:
    """Selects and executes Groq vs local Ollama cleanly while respecting configuration & privacy."""

    def __init__(
        self,
        *,
        ram_pressure_threshold_mb: int | None = None,
        ram_compact_threshold_mb: int | None = None,
        max_retries: int = 1,
    ):
        try:
            threshold = (
                ram_pressure_threshold_mb
                if ram_pressure_threshold_mb is not None
                else int(os.getenv("AGENT_LOCAL_MIN_FREE_RAM_MB", "512"))
            )
        except ValueError:
            threshold = 512
        self.ram_pressure_threshold_mb = max(256, threshold)
        try:
            compact_env = int(os.getenv("AGENT_COMPACT_RAM_MB", "1024"))
        except ValueError:
            compact_env = 1024
        self.ram_compact_threshold_mb = (
            max(self.ram_pressure_threshold_mb, int(ram_compact_threshold_mb))
            if ram_compact_threshold_mb is not None
            else max(self.ram_pressure_threshold_mb * 2, compact_env)
        )
        self.max_retries = max(0, min(2, int(max_retries)))

    def select(self, req: RouteRequest) -> RouteDecision:
        ollama_model = (req.ollama_model or "").strip() or _env_nonempty("OLLAMA_MODEL", DEFAULT_OLLAMA_MODEL)
        env_text_raw = os.getenv("GROQ_TEXT_MODEL", "").strip()
        groq_text_model = (req.groq_text_model or "").strip() or env_text_raw or DEFAULT_GROQ_TEXT_MODEL
        env_fast_raw = os.getenv("GROQ_FAST_MODEL", "").strip()
        # Honor an explicit custom GROQ_TEXT_MODEL unless GROQ_FAST_MODEL or req.groq_fast_model overrides it.
        if (req.groq_fast_model or "").strip():
            groq_fast_model = str(req.groq_fast_model).strip()
        elif env_fast_raw:
            groq_fast_model = env_fast_raw
        elif env_text_raw and env_text_raw != DEFAULT_GROQ_TEXT_MODEL and req.groq_text_model is None:
            groq_fast_model = env_text_raw
        else:
            groq_fast_model = DEFAULT_GROQ_FAST_MODEL
        groq_vision_model = (req.groq_vision_model or "").strip() or _env_nonempty("GROQ_VISION_MODEL", DEFAULT_GROQ_VISION_MODEL)

        if req.privacy_mode == "local_only":
            if req.requires_vision:
                raise PrivacyPolicyError(
                    "Local-only privacy mode forbids cloud vision transmission, and no local vision model is configured."
                )
            is_local_ollama, configured_ollama_host = is_ollama_host_local()
            allow_remote_local = os.getenv("AGENT_ALLOW_REMOTE_OLLAMA_LOCAL_ONLY", "").strip().lower() in {"1", "true", "yes", "on"}
            if not is_local_ollama and not allow_remote_local:
                parsed_oh = urlsplit(configured_ollama_host if "://" in configured_ollama_host else f"http://{configured_ollama_host}")
                safe_oh = f"{parsed_oh.scheme}://{parsed_oh.hostname or ''}{f':{parsed_oh.port}' if parsed_oh.port else ''}"
                raise PrivacyPolicyError(
                    f"Configured OLLAMA_HOST ({safe_oh}) is non-loopback; local_only privacy mode forbids off-host transmission."
                )
            if req.ram_pressure_mb is not None and req.ram_pressure_mb < self.ram_pressure_threshold_mb:
                raise PrivacyPolicyError(
                    f"Free RAM ({req.ram_pressure_mb} MB) is below the local Ollama safety threshold ({self.ram_pressure_threshold_mb} MB)."
                )
            return RouteDecision(
                provider="ollama",
                model=ollama_model,
                reason="privacy_mode=local_only enforced on local Ollama.",
                privacy_enforced=True,
                allow_cloud=not is_local_ollama,
            )

        # cloud_allowed path
        if req.requires_vision:
            if not req.groq_configured:
                raise PrivacyPolicyError("Vision step requires a configured Groq vision provider.")
            return RouteDecision(
                provider="groq",
                model=groq_vision_model,
                reason="Vision capability routed to Groq vision model.",
                privacy_enforced=False,
                allow_cloud=True,
            )

        if req.groq_configured:
            ram_constrained = (
                req.ram_pressure_mb is not None
                and req.ram_pressure_mb < self.ram_compact_threshold_mb
            )
            prefer_fast = (
                (req.complexity == "simple" and req.context_tokens <= 4096)
                or (req.latency_budget_ms <= 5000 and req.context_tokens <= 4096)
                or (ram_constrained and req.context_tokens <= 6000)
            )
            chosen = groq_fast_model if prefer_fast else groq_text_model
            reason = (
                "Compact Groq model selected under host RAM pressure."
                if ram_constrained and prefer_fast
                else (
                    "Compact Groq model selected for low latency/complexity."
                    if prefer_fast
                    else "Primary Groq text model selected."
                )
            )
            return RouteDecision(
                provider="groq",
                model=chosen,
                reason=reason,
                privacy_enforced=False,
                allow_cloud=True,
            )

        is_local_ollama, _configured_ollama_host = is_ollama_host_local()
        if req.ram_pressure_mb is not None and req.ram_pressure_mb < self.ram_pressure_threshold_mb:
            raise PrivacyPolicyError(
                "Groq is unconfigured and available RAM is too low to load local Ollama safely."
            )
        return RouteDecision(
            provider="ollama",
            model=ollama_model,
            reason="Groq unconfigured; using Ollama fallback.",
            privacy_enforced=False,
            allow_cloud=not is_local_ollama,
        )

    @staticmethod
    def _is_recoverable(exc: Exception) -> bool:
        if isinstance(exc, asyncio.TimeoutError):
            return True
        msg = str(exc).lower()
        return any(tok in msg for tok in ("timeout", "timed out", "429", "rate_limit", "502", "503", "temporar", "connection", "empty response"))

    async def execute_with_meta(
        self,
        req: RouteRequest,
        messages: list[dict],
        *,
        groq_caller: Callable[[list[dict], str], Awaitable[str]] | None = None,
        ollama_caller: Callable[[list[dict]], Awaitable[str]] | None = None,
        timeout_seconds: float | None = None,
    ) -> tuple[RouteDecision, str, RouteExecutionMeta]:
        """Execute routed model call with bounded retry, strict privacy, and text-only Ollama fallback."""
        start = time.monotonic()
        decision = self.select(req)
        effective_timeout = (
            float(timeout_seconds)
            if timeout_seconds is not None
            else max(2.0, min(180.0, req.latency_budget_ms / 1000.0))
        )
        deadline = start + effective_timeout
        errors: list[str] = []
        provider_calls = 0

        async def _run_call(coro: Awaitable[str]) -> str:
            remaining = deadline - time.monotonic()
            if remaining <= 0.05:
                raise asyncio.TimeoutError("Routing latency budget exhausted.")
            return await asyncio.wait_for(coro, timeout=remaining)

        if decision.provider == "groq":
            if groq_caller is None:
                raise RuntimeError("No Groq caller registered for routed step.")
            for attempt in range(1 + self.max_retries):
                provider_calls += 1
                try:
                    raw = await _run_call(groq_caller(messages, decision.model))
                    meta = RouteExecutionMeta(
                        decision=decision,
                        provider_calls=provider_calls,
                        attempts=attempt + 1,
                        fallback_used=False,
                        latency_ms=round((time.monotonic() - start) * 1000.0, 2),
                        errors=tuple(errors),
                    )
                    return decision, raw, meta
                except Exception as exc:
                    errors.append(f"groq:{type(exc).__name__}:{exc}")
                    if attempt < self.max_retries and self._is_recoverable(exc):
                        continue
                    break

            # Never fall back to an incompatible text-only local model when vision is required.
            if req.requires_vision:
                raise RuntimeError("; ".join(errors) or "Groq vision provider failed.")

            is_local_ollama, _configured_ollama_host = is_ollama_host_local()
            can_local = (
                ollama_caller is not None
                and (req.ram_pressure_mb is None or req.ram_pressure_mb >= self.ram_pressure_threshold_mb)
            )
            if can_local:
                ollama_decision = RouteDecision(
                    provider="ollama",
                    model=(req.ollama_model or "").strip() or _env_nonempty("OLLAMA_MODEL", DEFAULT_OLLAMA_MODEL),
                    reason="Groq unavailable/failed; fell back to Ollama.",
                    privacy_enforced=False,
                    allow_cloud=not is_local_ollama,
                )
                provider_calls += 1
                try:
                    raw = await _run_call(ollama_caller(messages))
                    meta = RouteExecutionMeta(
                        decision=ollama_decision,
                        provider_calls=provider_calls,
                        attempts=provider_calls,
                        fallback_used=True,
                        latency_ms=round((time.monotonic() - start) * 1000.0, 2),
                        errors=tuple(errors),
                    )
                    return ollama_decision, raw, meta
                except Exception as exc:
                    errors.append(f"ollama:{type(exc).__name__}:{exc}")
            raise RuntimeError("; ".join(errors) or "All configured providers failed.")

        if ollama_caller is None:
            raise RuntimeError("No Ollama caller registered for routed step.")
        for attempt in range(1 + self.max_retries):
            provider_calls += 1
            try:
                raw = await _run_call(ollama_caller(messages))
                meta = RouteExecutionMeta(
                    decision=decision,
                    provider_calls=provider_calls,
                    attempts=attempt + 1,
                    fallback_used=False,
                    latency_ms=round((time.monotonic() - start) * 1000.0, 2),
                    errors=tuple(errors),
                )
                return decision, raw, meta
            except Exception as exc:
                errors.append(f"ollama:{type(exc).__name__}:{exc}")
                if attempt < self.max_retries and self._is_recoverable(exc):
                    continue
                break
        raise RuntimeError("; ".join(errors) or "Local Ollama provider failed.")

    async def execute(
        self,
        req: RouteRequest,
        messages: list[dict],
        *,
        groq_caller: Callable[[list[dict], str], Awaitable[str]] | None = None,
        ollama_caller: Callable[[list[dict]], Awaitable[str]] | None = None,
    ) -> tuple[RouteDecision, str]:
        decision, raw, _meta = await self.execute_with_meta(
            req,
            messages,
            groq_caller=groq_caller,
            ollama_caller=ollama_caller,
        )
        return decision, raw
