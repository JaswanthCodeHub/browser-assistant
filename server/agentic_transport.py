"""Browser transport abstraction separating local tab execution from isolated cloud execution."""
from abc import ABC, abstractmethod
import ipaddress
import os
import re
import socket
from typing import Any, Callable, Literal
from urllib.parse import urlsplit

from agentic_memory import extract_origin, sanitize_origin_url
from agentic_planner import PlanStep
from local_security import _FORBIDDEN_TRANSPORT_KEYS, env_flag, sanitize_transport_payload


_CGNAT_NETWORK = ipaddress.ip_network("100.64.0.0/10")
_NAT64_WELL_KNOWN = ipaddress.ip_network("64:ff9b::/96")
_NAT64_LOCAL_USE = ipaddress.ip_network("64:ff9b:1::/48")
_TEREDO_NETWORK = ipaddress.ip_network("2001::/32")
_PROHIBITED_HOSTS = frozenset({
    "localhost",
    "metadata",
    "metadata.google.internal",
    "metadata.azure.com",
    "instance-data",
})


def is_prohibited_ip(raw_ip: str | ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """Return True if IP is loopback, private, link-local, CGNAT, NAT64, multicast, or non-global."""
    try:
        ip_obj = ipaddress.ip_address(str(raw_ip)) if not isinstance(raw_ip, (ipaddress.IPv4Address, ipaddress.IPv6Address)) else raw_ip
    except ValueError:
        return True

    if isinstance(ip_obj, ipaddress.IPv6Address):
        if ip_obj.ipv4_mapped and is_prohibited_ip(ip_obj.ipv4_mapped):
            return True
        if ip_obj.sixtofour and is_prohibited_ip(ip_obj.sixtofour):
            return True
        if ip_obj in _NAT64_WELL_KNOWN or ip_obj in _NAT64_LOCAL_USE:
            embedded = ipaddress.IPv4Address(int(ip_obj) & 0xFFFFFFFF)
            if is_prohibited_ip(embedded):
                return True
        if ip_obj in _TEREDO_NETWORK:
            return True
    elif ip_obj in _CGNAT_NETWORK:
        return True

    return bool(
        ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
        or not ip_obj.is_global
    )


def _parse_numeric_ipv4_literal(host: str) -> ipaddress.IPv4Address | None:
    if re.fullmatch(r"0x[0-9a-f]+", host, flags=re.IGNORECASE):
        val = int(host, 16)
        if 0 <= val <= 0xFFFFFFFF:
            return ipaddress.IPv4Address(val)
    if re.fullmatch(r"0[0-7]+", host):
        val = int(host, 8)
        if 0 <= val <= 0xFFFFFFFF:
            return ipaddress.IPv4Address(val)
    if re.fullmatch(r"\d+", host):
        val = int(host)
        if 0 <= val <= 0xFFFFFFFF:
            return ipaddress.IPv4Address(val)
    parts = host.split(".")
    if len(parts) in {2, 3, 4} and all(re.fullmatch(r"(?:0x[0-9a-f]+|0[0-7]*|[1-9]\d*)", p, flags=re.IGNORECASE) for p in parts):
        try:
            vals = [int(p, 0) for p in parts]
            if len(vals) == 4 and all(0 <= o <= 255 for o in vals):
                return ipaddress.IPv4Address(".".join(str(o) for o in vals))
            if len(vals) == 2 and 0 <= vals[0] <= 255 and 0 <= vals[1] <= 0xFFFFFF:
                return ipaddress.IPv4Address((vals[0] << 24) | vals[1])
            if len(vals) == 3 and 0 <= vals[0] <= 255 and 0 <= vals[1] <= 255 and 0 <= vals[2] <= 0xFFFF:
                return ipaddress.IPv4Address((vals[0] << 24) | (vals[1] << 16) | vals[2])
        except ValueError:
            return None
    return None


def validate_cloud_endpoint(raw: str) -> str:
    """Validate that a cloud transport endpoint is a clean public HTTPS origin/path without SSRF targets."""
    cleaned = (raw or "").strip()
    if not cleaned or len(cleaned) > 2048 or any(ord(ch) < 32 or ord(ch) == 127 or ch.isspace() for ch in cleaned):
        raise ValueError("Cloud browser endpoint must be a clean public HTTPS URL.")
    try:
        parsed = urlsplit(cleaned)
        port = parsed.port
    except ValueError as exc:
        raise ValueError("Cloud browser endpoint contains an invalid URL or port.") from exc
    if parsed.scheme != "https" or not parsed.hostname or parsed.username is not None or parsed.password is not None:
        raise ValueError("Cloud browser endpoint must be a plain HTTPS URL without credentials.")
    if parsed.query or parsed.fragment:
        raise ValueError("Cloud browser endpoint must not include query strings or fragments.")
    if port is not None and not (1 <= port <= 65535):
        raise ValueError("Cloud browser endpoint port is invalid.")

    raw_host = parsed.netloc.split(":", 1)[0] if not parsed.netloc.startswith("[") else parsed.netloc
    if "%" in raw_host:
        raise ValueError("IPv6 zone identifiers are not permitted in cloud browser endpoints.")
    host = parsed.hostname.rstrip(".").lower()
    if (
        not host
        or host in _PROHIBITED_HOSTS
        or host.endswith((".localhost", ".local", ".internal", ".localdomain", ".home.arpa"))
    ):
        raise ValueError("Cloud browser endpoint hostname is prohibited for SSRF protection.")

    numeric_v4 = _parse_numeric_ipv4_literal(host)
    if numeric_v4 is not None:
        if is_prohibited_ip(numeric_v4):
            raise ValueError("Cloud browser endpoint cannot target private, loopback, or link-local IP addresses.")
        normalized_host = str(numeric_v4)
    else:
        try:
            lit_ip = ipaddress.ip_address(host)
        except ValueError:
            lit_ip = None
        if lit_ip is not None:
            if is_prohibited_ip(lit_ip):
                raise ValueError("Cloud browser endpoint cannot target private, loopback, or link-local IP addresses.")
            normalized_host = f"[{lit_ip}]" if isinstance(lit_ip, ipaddress.IPv6Address) else str(lit_ip)
        else:
            if "." not in host:
                raise ValueError("Cloud browser endpoint must use a qualified public hostname.")
            normalized_host = host

    port_suffix = f":{port}" if port else ""
    clean_path = parsed.path.rstrip("/")
    return f"https://{normalized_host}{port_suffix}{clean_path}"


def resolve_safe_endpoint_ips(
    url: str,
    *,
    resolver: Callable[..., list[Any]] = socket.getaddrinfo,
    expected_ips: frozenset[str] | None = None,
) -> frozenset[str]:
    """Resolve endpoint DNS safely, rejecting prohibited networks, empty records, or DNS rebinding."""
    normalized = validate_cloud_endpoint(url)
    parsed = urlsplit(normalized)
    host = parsed.hostname or ""
    port = parsed.port or 443
    try:
        infos = resolver(host, port, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise ValueError("Cloud browser endpoint DNS resolution failed.") from exc
    resolved: set[str] = set()
    for info in infos:
        sockaddr = info[4]
        if not sockaddr or not isinstance(sockaddr, tuple):
            continue
        ip_str = str(sockaddr[0]).split("%", 1)[0]
        if is_prohibited_ip(ip_str):
            raise ValueError("Cloud browser endpoint resolves to a prohibited network destination.")
        resolved.add(str(ipaddress.ip_address(ip_str)))
    if not resolved:
        raise ValueError("Cloud browser endpoint returned no valid public addresses.")
    frozen = frozenset(resolved)
    if expected_ips is not None and not frozen.issubset(expected_ips):
        raise ValueError("Cloud browser endpoint DNS resolution changed unexpectedly; possible DNS rebinding rejected.")
    return frozen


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
        try:
            suspicious_signals = int(snap.get("suspiciousHiddenSignals", 0) or 0)
        except (TypeError, ValueError):
            suspicious_signals = 0
        return {
            "transport": self.transport_kind,
            "origin": origin,
            "page_url": clean_url,
            "title": str(snap.get("title", ""))[:200],
            "element_count": len(elements),
            "suspicious_hidden_signals": suspicious_signals,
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
        resolver: Callable[..., list[Any]] = socket.getaddrinfo,
    ):
        self.enabled = env_flag("CLOUD_BROWSER_ENABLED", False) if enabled is None else bool(enabled)
        self._resolver = resolver
        raw_endpoint = (
            os.getenv("CLOUD_BROWSER_ENDPOINT", "").strip()
            if endpoint is None
            else str(endpoint).strip()
        )
        self.endpoint = self._validate_endpoint(raw_endpoint) if raw_endpoint else ""

    @staticmethod
    def _validate_endpoint(raw: str) -> str:
        return validate_cloud_endpoint(raw)

    def validate_destination_network(self, *, expected_ips: frozenset[str] | None = None) -> frozenset[str]:
        """Resolve and pin safe public IPs before any outbound transport operation."""
        self._require_enabled()
        return resolve_safe_endpoint_ips(self.endpoint, resolver=self._resolver, expected_ips=expected_ips)

    @staticmethod
    def validate_outbound_redirect(*, status_code: int, location: str | None = None) -> None:
        """Deny all HTTP redirects from cloud transport endpoints to prevent redirect SSRF."""
        if 300 <= int(status_code) < 400 or location:
            raise ValueError("HTTP redirects are prohibited for cloud browser transport destinations.")

    def execute_remote_request(self, *_args, **_kwargs) -> dict[str, Any]:
        """Fail closed while validating destination safety: live remote browser runner is unavailable."""
        self.validate_destination_network()
        raise CloudTransportDisabledError(
            "Cloud browser remote execution is disabled: destination validated, but no remote browser transport is available."
        )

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
            "execution_supported": False,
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
            "execution_supported": False,
            "task_id": task_id,
            "origin": clean_origin,
            "step": sanitize_transport_payload(step.model_dump()),
        }


def active_browser_transport() -> BrowserTransport:
    """Return CloudBrowserTransport only when explicitly enabled; otherwise LocalExtensionTransport."""
    if env_flag("CLOUD_BROWSER_ENABLED", False) and os.getenv("CLOUD_BROWSER_ENDPOINT", "").strip():
        return CloudBrowserTransport()
    return LocalExtensionTransport()
