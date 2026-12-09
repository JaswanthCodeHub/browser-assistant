"""Browser transport abstraction separating local tab execution from isolated cloud execution."""
from abc import ABC, abstractmethod
import os
from typing import Any, Literal
from urllib.parse import urlsplit

from agentic_memory import extract_origin, sanitize_origin_url
from agentic_planner import PlanStep
from local_security import _FORBIDDEN_TRANSPORT_KEYS, env_flag, sanitize_transport_payload


class CloudTransportDisabledError(RuntimeError):
    """Raised when disabled-by-default cloud browser transport is invoked."""


class BrowserTransport(ABC):
    """Pluggable transport boundary for Agentic page inspection and approved step dispatch."""

    transport_kind: Literal["local_extension", "cloud_isolated"]
    supports_local_session: bool
    shares_local_cookies: bool

    @abstractmethod
    def capabilities(self) -> dict[str, Any]:
        """Return safe descriptive metadata without secrets."""

    @abstractmethod
    def inspect_page_summary(
        self,
        *,
        page_url: str,
        dom_snapshot: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Return a sanitized summary of the target page."""

    @abstractmethod
    def prepare_approved_step(
        self,
        *,
        task_id: str,
        step: PlanStep,
        origin: str,
        trusted_user_approval: bool,
    ) -> dict[str, Any]:
        """Prepare a scoped execution payload after explicit user approval."""


class LocalExtensionTransport(BrowserTransport):
    """Default local transport delegating strictly to the active authorized Chrome extension tab."""

    transport_kind = "local_extension"
    supports_local_session = True
    shares_local_cookies = False

    def capabilities(self) -> dict[str, Any]:
        return {
            "transport_kind": self.transport_kind,
            "supports_local_session": True,
            "shares_local_cookies_externally": False,
            "requires_explicit_origin_opt_in": True,
        }

    def inspect_page_summary(
        self,
        *,
        page_url: str,
        dom_snapshot: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        clean_url = sanitize_origin_url(page_url)
        origin = extract_origin(clean_url)
        snap = sanitize_transport_payload(dom_snapshot or {})
        elements = snap.get("elements") if isinstance(snap.get("elements"), list) else []
        return {
            "transport": self.transport_kind,
            "origin": origin,
            "page_url": clean_url,
            "title": str(snap.get("title", ""))[:200],
            "element_count": len(elements),
            "suspicious_hidden_signals": int(snap.get("suspiciousHiddenSignals", 0) or 0),
        }

    def prepare_approved_step(
        self,
        *,
        task_id: str,
        step: PlanStep,
        origin: str,
        trusted_user_approval: bool,
    ) -> dict[str, Any]:
        if trusted_user_approval is not True:
            raise PermissionError("Trusted user approval is required for local step dispatch.")
        clean_origin = extract_origin(sanitize_origin_url(origin))
        return {
            "transport": self.transport_kind,
            "task_id": task_id,
            "origin": clean_origin,
            "step_id": step.id,
            "action": step.action,
            "risk_tier": step.risk_tier,
            "ephemeral_profile": False,
        }


class CloudBrowserTransport(BrowserTransport):
    """Disabled-by-default isolated remote browser transport (zero local cookies/credentials)."""

    transport_kind = "cloud_isolated"
    supports_local_session = False
    shares_local_cookies = False

    def __init__(
        self,
        *,
        enabled: bool | None = None,
        endpoint: str | None = None,
    ):
        self.enabled = env_flag("CLOUD_BROWSER_ENABLED", False) if enabled is None else bool(enabled)
        raw_endpoint = (
            os.getenv("CLOUD_BROWSER_ENDPOINT", "").strip()
            if endpoint is None
            else str(endpoint).strip()
        )
        self.endpoint = self._validate_endpoint(raw_endpoint) if raw_endpoint else ""

    @staticmethod
    def _validate_endpoint(raw: str) -> str:
        parsed = urlsplit(raw)
        if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
            raise ValueError("Cloud browser endpoint must be a plain HTTPS URL without credentials.")
        return f"https://{parsed.netloc}{parsed.path.rstrip('/')}"

    def _require_enabled(self) -> None:
        if not self.enabled or not self.endpoint:
            raise CloudTransportDisabledError(
                "Cloud browser transport is disabled by default. Configure CLOUD_BROWSER_ENABLED=true and an HTTPS endpoint to opt in."
            )
        token = os.getenv("CLOUD_BROWSER_API_TOKEN", "").strip()
        if not token:
            raise CloudTransportDisabledError(
                "Cloud browser API token (CLOUD_BROWSER_API_TOKEN) is not configured."
            )

    def capabilities(self) -> dict[str, Any]:
        return {
            "transport_kind": self.transport_kind,
            "enabled": bool(self.enabled and self.endpoint),
            "supports_local_session": False,
            "shares_local_cookies_externally": False,
            "ephemeral_profile": True,
        }

    def inspect_page_summary(
        self,
        *,
        page_url: str,
        dom_snapshot: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        self._require_enabled()
        clean_url = sanitize_origin_url(page_url)
        safe_snap = sanitize_transport_payload(dom_snapshot or {})
        return {
            "transport": self.transport_kind,
            "endpoint": self.endpoint,
            "ephemeral_profile": True,
            "cookies_forwarded": False,
            "page_url": clean_url,
            "snapshot": safe_snap,
        }

    def prepare_approved_step(
        self,
        *,
        task_id: str,
        step: PlanStep,
        origin: str,
        trusted_user_approval: bool,
    ) -> dict[str, Any]:
        self._require_enabled()
        if trusted_user_approval is not True:
            raise PermissionError("Trusted user approval is required for cloud step execution.")
        clean_origin = extract_origin(sanitize_origin_url(origin))
        return {
            "transport": self.transport_kind,
            "endpoint": self.endpoint,
            "ephemeral_profile": True,
            "cookies_forwarded": False,
            "task_id": task_id,
            "origin": clean_origin,
            "step": sanitize_transport_payload(step.model_dump()),
        }


def active_browser_transport() -> BrowserTransport:
    """Return CloudBrowserTransport only when explicitly enabled; otherwise LocalExtensionTransport."""
    if env_flag("CLOUD_BROWSER_ENABLED", False) and os.getenv("CLOUD_BROWSER_ENDPOINT", "").strip():
        return CloudBrowserTransport()
    return LocalExtensionTransport()
