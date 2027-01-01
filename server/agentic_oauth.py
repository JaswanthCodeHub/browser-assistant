"""Standards-compliant OAuth 2.1 + PKCE (S256) + RFC 7591 DCR authorization server for Remote MCP."""
from __future__ import annotations

import base64
from datetime import datetime, timezone
import hashlib
import hmac
import html
import json
import logging
import os
import re
import secrets
import socket
import threading
from typing import Any, Callable
from urllib.parse import parse_qs, unquote_plus, urlencode, urlsplit, urlunsplit

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
import httpx
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from agentic_memory import AgentMemoryStore, AgentMemoryUnavailableError
from agentic_transport import resolve_safe_endpoint_ips, validate_cloud_endpoint
from local_security import configured_secrets, env_flag, is_trusted_https_request, sanitize_data

_logger = logging.getLogger("browser-assistant.oauth")
_MAX_OAUTH_BODY_BYTES = 16_384
DEFAULT_ALLOWED_REDIRECT_ORIGINS: frozenset[str] = frozenset({
    "https://chatgpt.com",
    "https://chat.openai.com",
    "https://platform.openai.com",
    "https://claude.ai",
    "https://claude.com",
    "https://console.anthropic.com",
})
MCP_OAUTH_ALL_SCOPES: tuple[str, ...] = (
    "mcp:read",
    "mcp:research",
    "mcp:plan",
    "mcp:task",
    "offline_access",
)
MCP_OAUTH_READ_ONLY_SCOPES: frozenset[str] = frozenset({
    "mcp:read",
    "mcp:research",
    "offline_access",
})
MCP_MAX_REGISTERED_CLIENTS = 256
_SIGNED_CLIENT_ID_PREFIX = "ba_c1_"
_PKCE_CHALLENGE_RE = re.compile(r"^[A-Za-z0-9_-]{43,128}$")
_PKCE_VERIFIER_RE = re.compile(r"^[A-Za-z0-9._~-]{43,128}$")
_CLIENT_ID_RE = re.compile(
    r"^(?:ba_client_[A-Za-z0-9_-]{16,64}|ba_c1_[A-Za-z0-9_-]{16,4096}\.[A-Za-z0-9_-]{43})$"
)
_OAUTH_READY_CACHE: dict[str, Any] = {}
_OAUTH_READY_LOCK = threading.Lock()


def invalidate_oauth_cache() -> None:
    with _OAUTH_READY_LOCK:
        _OAUTH_READY_CACHE.clear()
_OAUTH_SCHEMA_STATEMENTS: tuple[str, ...] = (
    """CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_secret_hash TEXT NOT NULL DEFAULT '',
        client_name TEXT NOT NULL,
        redirect_uris_json TEXT NOT NULL,
        token_endpoint_auth_method TEXT NOT NULL,
        grant_types_json TEXT NOT NULL,
        scope TEXT NOT NULL,
        created_at TEXT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS mcp_oauth_auth_requests (
        csrf_token_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        scope TEXT NOT NULL,
        state TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        code_challenge_method TEXT NOT NULL,
        resource TEXT NOT NULL,
        expires_at REAL NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        scope TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        code_challenge_method TEXT NOT NULL,
        resource TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        expires_at REAL NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
        token_id TEXT PRIMARY KEY,
        family_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        resource TEXT NOT NULL,
        access_token_hash TEXT NOT NULL UNIQUE,
        refresh_token_hash TEXT UNIQUE,
        access_expires_at REAL NOT NULL,
        refresh_expires_at REAL NOT NULL,
        refresh_used INTEGER NOT NULL DEFAULT 0,
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
    )""",
    "CREATE INDEX IF NOT EXISTS idx_oauth_tokens_access ON mcp_oauth_tokens(access_token_hash)",
    "CREATE INDEX IF NOT EXISTS idx_oauth_tokens_refresh ON mcp_oauth_tokens(refresh_token_hash)",
    "CREATE INDEX IF NOT EXISTS idx_oauth_tokens_family ON mcp_oauth_tokens(family_id)",
)


def is_mcp_oauth_enabled() -> bool:
    """OAuth 2.1 stays disabled by default until explicitly enabled alongside MCP."""
    return env_flag("MCP_SERVER_ENABLED", False) and env_flag("MCP_OAUTH_ENABLED", False)


def is_mcp_read_only_mode() -> bool:
    """When enabled, only safe read-only documentation/health/page-summary tools are exposed."""
    return env_flag("MCP_READ_ONLY_TOOLS_ONLY", False)


def supported_mcp_oauth_scopes() -> tuple[str, ...]:
    if is_mcp_read_only_mode():
        return ("mcp:read", "mcp:research", "offline_access")
    return MCP_OAUTH_ALL_SCOPES


def _oauth_admin_password() -> str:
    return os.getenv("MCP_OAUTH_ADMIN_PASSWORD", "").strip()


def _oauth_access_ttl_seconds() -> int:
    raw = os.getenv("MCP_OAUTH_ACCESS_TTL_SECONDS", "3600").strip()
    try:
        val = int(raw) if raw else 3600
    except ValueError:
        val = 3600
    return max(60, min(86_400, val))


def _oauth_refresh_ttl_seconds() -> int:
    raw = os.getenv("MCP_OAUTH_REFRESH_TTL_SECONDS", str(30 * 86_400)).strip()
    try:
        val = int(raw) if raw else (30 * 86_400)
    except ValueError:
        val = 30 * 86_400
    return max(300, min(90 * 86_400, val))


def _sha256_hex(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _b64u_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64u_decode(raw: str) -> bytes:
    padding = "=" * (-len(raw) % 4)
    return base64.urlsafe_b64decode((raw + padding).encode("ascii"))


def _oauth_client_signing_key() -> bytes | None:
    """Derive a domain-separated HMAC key for stateless signed DCR client registrations."""
    explicit = os.getenv("MCP_OAUTH_CLIENT_SIGNING_KEY", "").strip()
    if explicit:
        return hmac.new(
            explicit.encode("utf-8"),
            b"browser-assistant:mcp-oauth-client-dcr-v1:explicit",
            hashlib.sha256,
        ).digest()
    admin_pw = _oauth_admin_password()
    if not admin_pw:
        return None
    return hmac.new(
        admin_pw.encode("utf-8"),
        b"browser-assistant:mcp-oauth-client-dcr-v1",
        hashlib.sha256,
    ).digest()


def _derive_confidential_client_secret(signing_key: bytes, client_id: str) -> str:
    digest = hmac.new(
        signing_key,
        f"ba_oauth_client_secret_v1:{client_id}".encode("ascii"),
        hashlib.sha256,
    ).digest()
    return f"ba_sec_{_b64u_encode(digest)}"


def _encode_signed_client_id(
    signing_key: bytes,
    *,
    client_name: str,
    redirect_uris: list[str],
    token_endpoint_auth_method: str,
    grant_types: list[str],
    scopes: list[str],
) -> tuple[str, str] | None:
    meta = {
        "v": 1,
        "n": client_name,
        "r": redirect_uris,
        "a": token_endpoint_auth_method,
        "g": grant_types,
        "s": " ".join(scopes),
        "j": secrets.token_urlsafe(9),
        "t": int(_now_ts()),
    }
    payload_b64 = _b64u_encode(json.dumps(meta, separators=(",", ":"), sort_keys=True).encode("utf-8"))
    if len(payload_b64) < 16 or len(payload_b64) > 4096:
        return None
    body = f"{_SIGNED_CLIENT_ID_PREFIX}{payload_b64}"
    sig_b64 = _b64u_encode(hmac.new(signing_key, body.encode("ascii"), hashlib.sha256).digest())
    client_id = f"{body}.{sig_b64}"
    is_confidential = token_endpoint_auth_method in {"client_secret_post", "client_secret_basic"}
    client_secret = _derive_confidential_client_secret(signing_key, client_id) if is_confidential else ""
    return client_id, client_secret


def _decode_signed_client_id(client_id: str) -> dict[str, Any] | None:
    """Verify HMAC signature and re-validate current redirect policy for a signed DCR client_id."""
    clean_id = str(client_id or "").strip()
    if not clean_id.startswith(_SIGNED_CLIENT_ID_PREFIX) or not _CLIENT_ID_RE.fullmatch(clean_id):
        return None
    signing_key = _oauth_client_signing_key()
    if not signing_key:
        return None
    body, sep, sig_b64 = clean_id.partition(".")
    if not sep or not body.startswith(_SIGNED_CLIENT_ID_PREFIX):
        return None
    expected_sig_b64 = _b64u_encode(hmac.new(signing_key, body.encode("ascii"), hashlib.sha256).digest())
    if not hmac.compare_digest(sig_b64, expected_sig_b64):
        return None
    try:
        meta = json.loads(_b64u_decode(body[len(_SIGNED_CLIENT_ID_PREFIX):]).decode("utf-8"))
    except Exception:
        return None
    if not isinstance(meta, dict) or meta.get("v") != 1:
        return None
    client_name = str(meta.get("n") or "").strip()
    if not client_name or len(client_name) > 120:
        return None
    auth_method = str(meta.get("a") or "").strip()
    if auth_method not in {"none", "client_secret_post", "client_secret_basic"}:
        return None
    raw_grants = meta.get("g")
    if not isinstance(raw_grants, list) or not raw_grants or len(raw_grants) > 4:
        return None
    grant_types = [str(item) for item in raw_grants]
    if "authorization_code" not in grant_types or any(g not in {"authorization_code", "refresh_token"} for g in grant_types):
        return None
    raw_redirects = meta.get("r")
    if not isinstance(raw_redirects, list) or not (1 <= len(raw_redirects) <= 8):
        return None
    try:
        clean_redirects = [validate_oauth_redirect_uri(str(uri)) for uri in raw_redirects]
    except ValueError:
        return None
    raw_scopes = [tok.strip() for tok in str(meta.get("s") or "").split() if tok.strip()]
    if any(tok not in MCP_OAUTH_ALL_SCOPES for tok in raw_scopes):
        return None
    allowed_now = set(supported_mcp_oauth_scopes())
    effective_scopes = [tok for tok in raw_scopes if tok in allowed_now]
    if not effective_scopes:
        effective_scopes = ["mcp:read"]
    secret_hash = (
        _sha256_hex(_derive_confidential_client_secret(signing_key, clean_id))
        if auth_method in {"client_secret_post", "client_secret_basic"}
        else ""
    )
    return {
        "client_id": clean_id,
        "client_secret_hash": secret_hash,
        "client_name": client_name,
        "redirect_uris": clean_redirects,
        "token_endpoint_auth_method": auth_method,
        "grant_types": grant_types,
        "scope": " ".join(effective_scopes),
    }


def _pkce_s256_challenge(verifier: str) -> str:
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


def _now_ts() -> float:
    return datetime.now(timezone.utc).timestamp()


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _allowed_redirect_origins() -> set[str]:
    origins = set(DEFAULT_ALLOWED_REDIRECT_ORIGINS)
    raw = os.getenv("MCP_OAUTH_ALLOWED_REDIRECT_ORIGINS", "")
    for item in raw.split(","):
        candidate = item.strip().rstrip("/")
        if not candidate:
            continue
        parsed = urlsplit(candidate)
        if parsed.scheme == "https" and parsed.hostname and not parsed.username and not parsed.password:
            origins.add(f"https://{parsed.netloc.lower()}")
    return origins


def validate_oauth_redirect_uri(uri: str) -> str:
    """Permit only explicitly trusted HTTPS client origins or RFC 8252 loopback callbacks."""
    raw = str(uri or "").strip()
    if not raw or len(raw) > 512 or any(ch.isspace() for ch in raw):
        raise ValueError("Redirect URI must be a valid non-empty URL without whitespace.")
    parsed = urlsplit(raw)
    if parsed.fragment or parsed.username or parsed.password or not parsed.hostname:
        raise ValueError("Redirect URI must not contain fragments, credentials, or an empty host.")
    scheme = parsed.scheme.lower()
    host = parsed.hostname.lower()
    if scheme == "http" and host in {"127.0.0.1", "localhost", "::1"}:
        return raw
    if scheme != "https":
        raise ValueError("Non-loopback OAuth redirect URIs must use https.")
    port = parsed.port
    default_host = f"[{host}]" if ":" in host else host
    origin = f"https://{default_host}" if (port is None or port == 443) else f"https://{default_host}:{port}"
    if origin not in _allowed_redirect_origins():
        raise ValueError(f"Redirect origin {origin} is not in the trusted MCP OAuth client allowlist.")
    return raw


def oauth_issuer_for_request(request: Request) -> str:
    """Resolve the OAuth issuer cleanly for both local loopback tests and trusted Render HTTPS."""
    configured = os.getenv("MCP_OAUTH_ISSUER", "").strip().rstrip("/")
    if configured:
        parsed = urlsplit(configured)
        if parsed.scheme == "https" and parsed.hostname:
            return configured
        if parsed.scheme == "http" and (parsed.hostname or "").lower() in {"127.0.0.1", "localhost", "::1", "testserver"}:
            return configured
    host = (request.headers.get("host") or "127.0.0.1:8000").strip()
    scheme = "https" if is_trusted_https_request(request, host) else "http"
    return f"{scheme}://{host}"


def _no_store_json(payload: dict[str, Any], *, status_code: int = 200) -> JSONResponse:
    return JSONResponse(
        content=sanitize_data(payload, configured_secrets()),
        status_code=status_code,
        headers={"Cache-Control": "no-store", "Pragma": "no-cache"},
    )


def _oauth_error(
    error: str,
    description: str,
    *,
    status_code: int = 400,
) -> JSONResponse:
    return _no_store_json(
        {"error": error, "error_description": sanitize_data(description, configured_secrets())},
        status_code=status_code,
    )


def _append_query_params(url: str, extra: dict[str, str]) -> str:
    parsed = urlsplit(url)
    existing = [(k, v) for k, vals in parse_qs(parsed.query, keep_blank_values=True).items() for v in vals]
    existing.extend((k, v) for k, v in extra.items() if v is not None)
    return urlunsplit((parsed.scheme, parsed.netloc, parsed.path, urlencode(existing), ""))


def _parse_scopes(raw_scope: str | None) -> list[str]:
    allowed = set(supported_mcp_oauth_scopes())
    requested = [tok.strip() for tok in str(raw_scope or "").split() if tok.strip()]
    if not requested:
        return ["mcp:read"]
    invalid = [tok for tok in requested if tok not in allowed]
    if invalid:
        raise ValueError(f"Unsupported or disallowed scope(s): {', '.join(invalid)}")
    deduped: list[str] = []
    for tok in requested:
        if tok not in deduped:
            deduped.append(tok)
    if not any(s in {"mcp:read", "mcp:research", "mcp:plan", "mcp:task"} for s in deduped):
        deduped.insert(0, "mcp:read")
    return deduped


def _validate_resource_param(resource: str | None, request: Request) -> str:
    issuer = oauth_issuer_for_request(request)
    expected = f"{issuer}/mcp"
    raw = str(resource or "").strip()
    if not raw:
        return expected
    parsed_raw = urlsplit(raw)
    parsed_exp = urlsplit(expected)
    if (
        parsed_raw.scheme.lower() != parsed_exp.scheme.lower()
        or parsed_raw.netloc.lower() != parsed_exp.netloc.lower()
        or parsed_raw.path.rstrip("/") not in {"", "/mcp"}
    ):
        raise ValueError("Requested resource does not match this MCP server endpoint.")
    return expected


class ClientRegistrationRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    client_name: str = Field(default="External MCP Client", min_length=1, max_length=120)
    redirect_uris: list[str] = Field(min_length=1, max_length=8)
    grant_types: list[str] = Field(default_factory=lambda: ["authorization_code", "refresh_token"], max_length=4)
    response_types: list[str] = Field(default_factory=lambda: ["code"], max_length=4)
    token_endpoint_auth_method: str = Field(default="none", max_length=32)
    scope: str | None = Field(default=None, max_length=300)


def _normalize_turso_http_url(raw: str) -> str:
    """Validate and normalize a configured Turso/libSQL endpoint to public HTTPS base URL."""
    candidate = str(raw or "").strip().rstrip("/")
    if not candidate or len(candidate) > 512 or any(ch.isspace() for ch in candidate):
        raise AgentMemoryUnavailableError("Invalid MCP_OAUTH_TURSO_URL configuration.")
    if candidate.lower().startswith("libsql://"):
        candidate = "https://" + candidate[len("libsql://"):]
    parsed = urlsplit(candidate)
    if parsed.query or parsed.fragment or parsed.username is not None or parsed.password is not None:
        raise AgentMemoryUnavailableError("MCP_OAUTH_TURSO_URL must be a base Turso HTTPS/libSQL origin without path, query, or credentials.")
    if parsed.path.rstrip("/") == "/v2/pipeline":
        candidate = urlunsplit((parsed.scheme, parsed.netloc, "", "", ""))
        parsed = urlsplit(candidate)
    if parsed.path not in {"", "/"}:
        raise AgentMemoryUnavailableError("MCP_OAUTH_TURSO_URL must be a base Turso HTTPS/libSQL origin without path, query, or credentials.")
    try:
        return validate_cloud_endpoint(candidate)
    except ValueError as exc:
        raise AgentMemoryUnavailableError(f"Rejected unsafe MCP_OAUTH_TURSO_URL: {exc}") from exc


def _turso_oauth_settings() -> tuple[str, str] | None:
    url_raw = os.getenv("MCP_OAUTH_TURSO_URL", "").strip()
    token_raw = os.getenv("MCP_OAUTH_TURSO_AUTH_TOKEN", "").strip()
    if not url_raw and not token_raw:
        return None
    if not url_raw or not token_raw:
        raise AgentMemoryUnavailableError(
            "Partial Turso OAuth configuration: both MCP_OAUTH_TURSO_URL and MCP_OAUTH_TURSO_AUTH_TOKEN must be set."
        )
    return _normalize_turso_http_url(url_raw), token_raw


def _hrana_arg(value: Any) -> dict[str, Any]:
    if value is None:
        return {"type": "null"}
    if isinstance(value, bool):
        return {"type": "integer", "value": str(int(value))}
    if isinstance(value, int):
        return {"type": "integer", "value": str(value)}
    if isinstance(value, float):
        return {"type": "float", "value": value}
    return {"type": "text", "value": str(value)}


def _hrana_cell(cell: dict[str, Any] | None) -> Any:
    if not isinstance(cell, dict):
        return None
    ctype = str(cell.get("type") or "null")
    if ctype == "null":
        return None
    val = cell.get("value")
    if ctype == "integer":
        return int(val) if val is not None else 0
    if ctype == "float":
        return float(val) if val is not None else 0.0
    if ctype == "text":
        return "" if val is None else str(val)
    return val


class _TursoRow:
    """Minimal sqlite3.Row-compatible mapping supporting column names, integer indices, and dict(row)."""

    __slots__ = ("_cols", "_vals", "_map")

    def __init__(self, cols: list[str], vals: list[Any]):
        self._cols = tuple(cols)
        self._vals = tuple(vals)
        self._map = dict(zip(cols, vals))

    def keys(self) -> tuple[str, ...]:
        return self._cols

    def __getitem__(self, key: str | int) -> Any:
        if isinstance(key, int):
            return self._vals[key]
        return self._map[key]

    def __contains__(self, key: object) -> bool:
        return key in self._map

    def __len__(self) -> int:
        return len(self._cols)

    def __iter__(self):
        return iter(self._vals)


class _TursoCursor:
    def __init__(self, rows: list[_TursoRow], rowcount: int):
        self._rows = rows
        self.rowcount = rowcount

    def fetchone(self) -> _TursoRow | None:
        return self._rows[0] if self._rows else None

    def fetchall(self) -> list[_TursoRow]:
        return list(self._rows)


class _TursoConnection:
    def __init__(self, backend: "_TursoOAuthBackend"):
        self._backend = backend
        self._client: httpx.Client | None = None

    def __enter__(self) -> "_TursoConnection":
        self._backend.assert_safe_network_target()
        self._client = httpx.Client(timeout=8.0, follow_redirects=False)
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        if self._client is not None:
            try:
                self._client.close()
            finally:
                self._client = None

    def execute(self, sql: str, params: tuple[Any, ...] | list[Any] = ()) -> _TursoCursor:
        if self._client is None:
            raise AgentMemoryUnavailableError("Turso connection used outside context manager.")
        return self._backend.execute_sql(self._client, sql, params)


class _TursoOAuthBackend:
    """Optional durable Turso / libSQL HTTP /v2/pipeline storage backend for OAuth state."""

    def __init__(self, base_url: str, auth_token: str):
        self.base_url = base_url
        self.pipeline_url = f"{base_url}/v2/pipeline"
        self.auth_token = auth_token
        self.cache_key = f"turso:{base_url}:{_sha256_hex(auth_token)[:16]}"

    def assert_safe_network_target(self) -> None:
        validate_cloud_endpoint(self.base_url)
        try:
            resolve_safe_endpoint_ips(self.pipeline_url, resolver=socket.getaddrinfo)
        except ValueError as exc:
            raise AgentMemoryUnavailableError(
                f"Turso endpoint failed SSRF safety validation: {sanitize_data(str(exc), configured_secrets())}"
            ) from exc

    def _post_pipeline(self, client: httpx.Client, requests_payload: list[dict[str, Any]]) -> list[dict[str, Any]]:
        headers = {
            "Authorization": f"Bearer {self.auth_token}",
            "Content-Type": "application/json",
        }
        body = {"requests": [*requests_payload, {"type": "close"}]}
        try:
            response = client.post(self.pipeline_url, headers=headers, json=body)
        except httpx.HTTPError as exc:
            raise AgentMemoryUnavailableError(
                f"Turso OAuth store request failed: {sanitize_data(str(exc), configured_secrets())}"
            ) from exc
        if response.status_code >= 400:
            detail = sanitize_data(response.text[:240], configured_secrets())
            _logger.warning("Turso OAuth store returned HTTP %s: %s", response.status_code, detail)
            raise AgentMemoryUnavailableError("OAuth persistence store is temporarily unavailable.")
        try:
            data = response.json()
        except Exception as exc:
            raise AgentMemoryUnavailableError("Turso OAuth store returned invalid JSON response.") from exc
        results = data.get("results")
        if not isinstance(results, list) or len(results) < len(requests_payload):
            raise AgentMemoryUnavailableError("Turso OAuth store returned malformed pipeline results.")
        return results[: len(requests_payload)]

    def initialize(self) -> None:
        with _OAUTH_READY_LOCK:
            if _OAUTH_READY_CACHE.get(self.cache_key) == 1:
                return
        self.assert_safe_network_target()
        payload = [{"type": "execute", "stmt": {"sql": stmt, "args": []}} for stmt in _OAUTH_SCHEMA_STATEMENTS]
        with httpx.Client(timeout=8.0, follow_redirects=False) as client:
            results = self._post_pipeline(client, payload)
        for item in results:
            if item.get("type") != "ok":
                err = item.get("error") or {}
                msg = sanitize_data(str(err.get("message") or "Schema init failed"), configured_secrets())
                _logger.warning("Turso OAuth schema error: %s", msg)
                raise AgentMemoryUnavailableError("OAuth persistence store is temporarily unavailable.")
        with _OAUTH_READY_LOCK:
            if len(_OAUTH_READY_CACHE) >= 256:
                _OAUTH_READY_CACHE.clear()
            _OAUTH_READY_CACHE[self.cache_key] = 1

    def connect(self) -> _TursoConnection:
        return _TursoConnection(self)

    def execute_sql(
        self,
        client: httpx.Client,
        sql: str,
        params: tuple[Any, ...] | list[Any] = (),
        *,
        _retried_schema: bool = False,
    ) -> _TursoCursor:
        stmt = {"sql": sql, "args": [_hrana_arg(v) for v in params]}
        item = self._post_pipeline(client, [{"type": "execute", "stmt": stmt}])[0]
        if item.get("type") != "ok":
            err = item.get("error") or {}
            raw_msg = str(err.get("message") or "Query failed")
            if not _retried_schema and "no such table" in raw_msg.lower():
                with _OAUTH_READY_LOCK:
                    _OAUTH_READY_CACHE.pop(self.cache_key, None)
                self.initialize()
                return self.execute_sql(client, sql, params, _retried_schema=True)
            _logger.warning("Turso OAuth query failed: %s", sanitize_data(raw_msg, configured_secrets()))
            raise AgentMemoryUnavailableError("OAuth persistence store is temporarily unavailable.")
        exec_res = ((item.get("response") or {}).get("result")) or {}
        cols = [str(col.get("name") or f"col_{idx}") for idx, col in enumerate(exec_res.get("cols") or [])]
        raw_rows = exec_res.get("rows") or []
        parsed_rows = [_TursoRow(cols, [_hrana_cell(cell) for cell in r]) for r in raw_rows]
        rowcount = int(exec_res.get("affected_row_count") or 0)
        return _TursoCursor(parsed_rows, rowcount)


class McpOAuthStore:
    """OAuth 2.1 client, consent CSRF, auth-code, and token store (local SQLite or optional Turso)."""

    def __init__(self, memory_store: AgentMemoryStore):
        self.memory_store = memory_store

    def _turso_backend(self) -> _TursoOAuthBackend | None:
        settings = _turso_oauth_settings()
        if not settings:
            return None
        base_url, auth_token = settings
        return _TursoOAuthBackend(base_url, auth_token)

    def _connect(self, *, immediate: bool = False):
        backend = self._turso_backend()
        if backend is not None:
            return backend.connect()
        return self.memory_store._connect(immediate=immediate)

    def initialize(self) -> None:
        backend = self._turso_backend()
        if backend is not None:
            backend.initialize()
            return
        self.memory_store.initialize()
        key = self.memory_store._schema_key(self.memory_store.db_path)
        try:
            st = self.memory_store.db_path.stat()
            sig = (st.st_ino, st.st_ctime_ns)
            with _OAUTH_READY_LOCK:
                if _OAUTH_READY_CACHE.get(key) == sig:
                    return
        except OSError:
            with _OAUTH_READY_LOCK:
                _OAUTH_READY_CACHE.pop(key, None)
        with self.memory_store._connect() as conn:
            for stmt in _OAUTH_SCHEMA_STATEMENTS:
                conn.execute(stmt)
        try:
            st = self.memory_store.db_path.stat()
            with _OAUTH_READY_LOCK:
                if len(_OAUTH_READY_CACHE) >= 256:
                    _OAUTH_READY_CACHE.clear()
                _OAUTH_READY_CACHE[key] = (st.st_ino, st.st_ctime_ns)
        except OSError:
            pass

    def register_client(self, req: ClientRegistrationRequest) -> dict[str, Any]:
        self.initialize()
        if req.token_endpoint_auth_method not in {"none", "client_secret_post", "client_secret_basic"}:
            raise ValueError("Unsupported token_endpoint_auth_method; expected 'none', 'client_secret_post', or 'client_secret_basic'.")
        if "authorization_code" not in req.grant_types or any(g not in {"authorization_code", "refresh_token"} for g in req.grant_types):
            raise ValueError("Unsupported grant_types; only authorization_code and refresh_token are allowed.")
        if any(r != "code" for r in (req.response_types or ["code"])):
            raise ValueError("Unsupported response_types; only 'code' is allowed.")
        clean_redirects = [validate_oauth_redirect_uri(uri) for uri in req.redirect_uris]
        scopes = _parse_scopes(req.scope or " ".join(supported_mcp_oauth_scopes()))
        is_confidential = req.token_endpoint_auth_method in {"client_secret_post", "client_secret_basic"}
        signing_key = _oauth_client_signing_key()
        signed_pair = (
            _encode_signed_client_id(
                signing_key,
                client_name=req.client_name.strip(),
                redirect_uris=clean_redirects,
                token_endpoint_auth_method=req.token_endpoint_auth_method,
                grant_types=list(req.grant_types),
                scopes=scopes,
            )
            if signing_key
            else None
        )
        if signed_pair is not None:
            client_id, client_secret = signed_pair
        else:
            client_id = f"ba_client_{secrets.token_urlsafe(18)}"
            client_secret = secrets.token_urlsafe(32) if is_confidential else ""
            secret_hash = _sha256_hex(client_secret) if client_secret else ""
            now = _iso_now()
            with self._connect(immediate=True) as conn:
                total = conn.execute("SELECT COUNT(*) FROM mcp_oauth_clients").fetchone()[0]
                if int(total) >= MCP_MAX_REGISTERED_CLIENTS:
                    raise OverflowError("Maximum registered OAuth clients reached.")
                conn.execute(
                    """INSERT INTO mcp_oauth_clients (
                        client_id, client_secret_hash, client_name, redirect_uris_json,
                        token_endpoint_auth_method, grant_types_json, scope, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        client_id,
                        secret_hash,
                        req.client_name.strip(),
                        json.dumps(clean_redirects),
                        req.token_endpoint_auth_method,
                        json.dumps(req.grant_types),
                        " ".join(scopes),
                        now,
                    ),
                )
        payload: dict[str, Any] = {
            "client_id": client_id,
            "client_id_issued_at": int(_now_ts()),
            "client_name": req.client_name.strip(),
            "redirect_uris": clean_redirects,
            "grant_types": req.grant_types,
            "response_types": ["code"],
            "token_endpoint_auth_method": req.token_endpoint_auth_method,
            "scope": " ".join(scopes),
        }
        if client_secret:
            payload["client_secret"] = client_secret
            payload["client_secret_expires_at"] = 0
        return payload

    def get_client(self, client_id: str) -> dict[str, Any] | None:
        clean_id = str(client_id or "").strip()
        if not _CLIENT_ID_RE.fullmatch(clean_id):
            return None
        self.initialize()
        if clean_id.startswith(_SIGNED_CLIENT_ID_PREFIX):
            return _decode_signed_client_id(clean_id)
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM mcp_oauth_clients WHERE client_id = ?", (clean_id,)).fetchone()
        if not row:
            return None
        return {
            "client_id": row["client_id"],
            "client_secret_hash": row["client_secret_hash"],
            "client_name": row["client_name"],
            "redirect_uris": json.loads(row["redirect_uris_json"]),
            "token_endpoint_auth_method": row["token_endpoint_auth_method"],
            "grant_types": json.loads(row["grant_types_json"]),
            "scope": row["scope"],
        }

    def authenticate_client(self, client_id: str, client_secret: str) -> dict[str, Any] | None:
        client = self.get_client(client_id)
        if not client:
            return None
        if client["token_endpoint_auth_method"] in {"client_secret_post", "client_secret_basic"}:
            if not client_secret or not hmac.compare_digest(_sha256_hex(client_secret), client["client_secret_hash"]):
                return None
        return client

    def create_auth_request(
        self,
        *,
        client_id: str,
        redirect_uri: str,
        scope: str,
        state: str,
        code_challenge: str,
        code_challenge_method: str,
        resource: str,
    ) -> str:
        self.initialize()
        csrf_token = secrets.token_urlsafe(32)
        now_ts = _now_ts()
        with self._connect(immediate=True) as conn:
            conn.execute("DELETE FROM mcp_oauth_auth_requests WHERE expires_at < ? OR used = 1", (now_ts - 60,))
            conn.execute(
                """INSERT INTO mcp_oauth_auth_requests (
                    csrf_token_hash, client_id, redirect_uri, scope, state,
                    code_challenge, code_challenge_method, resource, expires_at, used, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)""",
                (
                    _sha256_hex(csrf_token),
                    client_id,
                    redirect_uri,
                    scope,
                    state,
                    code_challenge,
                    code_challenge_method,
                    resource,
                    now_ts + 600.0,
                    _iso_now(),
                ),
            )
        return csrf_token

    def consume_auth_request(self, csrf_token: str) -> dict[str, Any] | None:
        raw = str(csrf_token or "").strip()
        if not raw:
            return None
        self.initialize()
        now_ts = _now_ts()
        tok_hash = _sha256_hex(raw)
        with self._connect(immediate=True) as conn:
            row = conn.execute(
                "SELECT * FROM mcp_oauth_auth_requests WHERE csrf_token_hash = ?",
                (tok_hash,),
            ).fetchone()
            if not row or int(row["used"]) != 0 or float(row["expires_at"]) <= now_ts:
                return None
            cur = conn.execute(
                "UPDATE mcp_oauth_auth_requests SET used = 1 WHERE csrf_token_hash = ? AND used = 0 AND expires_at > ?",
                (tok_hash, now_ts),
            )
            if cur.rowcount != 1:
                return None
            return dict(row)

    def create_authorization_code(self, auth_req: dict[str, Any], *, subject_id: str = "operator") -> str:
        self.initialize()
        code = f"ba_code_{secrets.token_urlsafe(32)}"
        now_ts = _now_ts()
        with self._connect(immediate=True) as conn:
            conn.execute("DELETE FROM mcp_oauth_codes WHERE expires_at < ?", (now_ts - 3600,))
            conn.execute(
                """INSERT INTO mcp_oauth_codes (
                    code_hash, client_id, redirect_uri, scope, code_challenge,
                    code_challenge_method, resource, subject_id, expires_at, used, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)""",
                (
                    _sha256_hex(code),
                    auth_req["client_id"],
                    auth_req["redirect_uri"],
                    auth_req["scope"],
                    auth_req["code_challenge"],
                    auth_req["code_challenge_method"],
                    auth_req["resource"],
                    subject_id,
                    now_ts + 180.0,
                    _iso_now(),
                ),
            )
        return code

    def exchange_authorization_code(
        self,
        *,
        client: dict[str, Any],
        code: str,
        redirect_uri: str,
        code_verifier: str,
        resource: str | None = None,
    ) -> dict[str, Any]:
        if not _PKCE_VERIFIER_RE.fullmatch(str(code_verifier or "")):
            raise ValueError("invalid_grant: Invalid PKCE code_verifier format.")
        self.initialize()
        code_hash = _sha256_hex(code)
        now_ts = _now_ts()
        replay_error: str | None = None
        token_result: dict[str, Any] | None = None
        with self._connect(immediate=True) as conn:
            row = conn.execute("SELECT * FROM mcp_oauth_codes WHERE code_hash = ?", (code_hash,)).fetchone()
            if not row:
                raise ValueError("invalid_grant: Unknown or expired authorization code.")
            if int(row["used"]) != 0:
                if row["client_id"] != client["client_id"]:
                    raise ValueError("invalid_grant: Authorization code was not issued to this client.")
                conn.execute(
                    "UPDATE mcp_oauth_tokens SET revoked = 1 WHERE client_id = ? AND subject_id = ?",
                    (row["client_id"], row["subject_id"]),
                )
                replay_error = "invalid_grant: Authorization code replay detected; active tokens revoked."
            else:
                if row["client_id"] != client["client_id"]:
                    raise ValueError("invalid_grant: Authorization code was not issued to this client.")
                if float(row["expires_at"]) <= now_ts:
                    raise ValueError("invalid_grant: Authorization code expired.")
                if row["redirect_uri"] != redirect_uri:
                    raise ValueError("invalid_grant: redirect_uri mismatch.")
                if resource and row["resource"] and resource != row["resource"]:
                    raise ValueError("invalid_grant: resource mismatch.")
                expected_challenge = _pkce_s256_challenge(code_verifier)
                if not hmac.compare_digest(expected_challenge, row["code_challenge"]):
                    raise ValueError("invalid_grant: PKCE code_verifier verification failed.")
                cur = conn.execute(
                    "UPDATE mcp_oauth_codes SET used = 1 WHERE code_hash = ? AND used = 0 AND expires_at > ?",
                    (code_hash, now_ts),
                )
                if cur.rowcount != 1:
                    raise ValueError("invalid_grant: Authorization code already consumed.")
                scopes = _parse_scopes(row["scope"])
                issue_refresh = "refresh_token" in client["grant_types"]
                token_result = self._mint_token_row(
                    conn,
                    client_id=client["client_id"],
                    subject_id=row["subject_id"],
                    scope=" ".join(scopes),
                    resource=row["resource"],
                    family_id=f"fam_{secrets.token_urlsafe(12)}",
                    issue_refresh=issue_refresh,
                )
        if replay_error:
            raise ValueError(replay_error)
        assert token_result is not None
        return token_result

    def rotate_refresh_token(
        self,
        *,
        client: dict[str, Any],
        refresh_token: str,
        requested_scope: str | None = None,
    ) -> dict[str, Any]:
        if "refresh_token" not in client["grant_types"]:
            raise ValueError("unauthorized_client: Client is not authorized for refresh_token grant.")
        self.initialize()
        ref_hash = _sha256_hex(refresh_token)
        now_ts = _now_ts()
        replay_error: str | None = None
        token_result: dict[str, Any] | None = None
        with self._connect(immediate=True) as conn:
            row = conn.execute("SELECT * FROM mcp_oauth_tokens WHERE refresh_token_hash = ?", (ref_hash,)).fetchone()
            if not row:
                raise ValueError("invalid_grant: Unknown refresh token.")
            if row["client_id"] != client["client_id"]:
                raise ValueError("invalid_grant: Refresh token does not belong to this client.")
            if int(row["refresh_used"]) != 0 or int(row["revoked"]) != 0:
                conn.execute("UPDATE mcp_oauth_tokens SET revoked = 1 WHERE family_id = ?", (row["family_id"],))
                replay_error = "invalid_grant: Refresh token reuse detected; token family revoked."
            else:
                if float(row["refresh_expires_at"]) <= now_ts:
                    raise ValueError("invalid_grant: Refresh token expired.")
                granted_scopes = set(_parse_scopes(row["scope"]))
                if requested_scope:
                    wanted = set(_parse_scopes(requested_scope))
                    if not wanted.issubset(granted_scopes):
                        raise ValueError("invalid_scope: Requested scope exceeds original grant.")
                    effective_scope = " ".join(s for s in _parse_scopes(requested_scope))
                else:
                    effective_scope = " ".join(_parse_scopes(row["scope"]))
                cur = conn.execute(
                    "UPDATE mcp_oauth_tokens SET refresh_used = 1, revoked = 1 WHERE token_id = ? AND refresh_used = 0 AND revoked = 0",
                    (row["token_id"],),
                )
                if cur.rowcount != 1:
                    conn.execute("UPDATE mcp_oauth_tokens SET revoked = 1 WHERE family_id = ?", (row["family_id"],))
                    replay_error = "invalid_grant: Refresh token already rotated."
                else:
                    token_result = self._mint_token_row(
                        conn,
                        client_id=client["client_id"],
                        subject_id=row["subject_id"],
                        scope=effective_scope,
                        resource=row["resource"],
                        family_id=row["family_id"],
                        issue_refresh=True,
                    )
        if replay_error:
            raise ValueError(replay_error)
        assert token_result is not None
        return token_result

    def revoke_token(self, *, client_id: str, token: str) -> None:
        raw = str(token or "").strip()
        if not raw:
            return
        self.initialize()
        tok_hash = _sha256_hex(raw)
        with self._connect(immediate=True) as conn:
            row = conn.execute(
                """SELECT family_id FROM mcp_oauth_tokens
                   WHERE client_id = ? AND (access_token_hash = ? OR refresh_token_hash = ?)""",
                (client_id, tok_hash, tok_hash),
            ).fetchone()
            if row:
                conn.execute(
                    "UPDATE mcp_oauth_tokens SET revoked = 1 WHERE client_id = ? AND family_id = ?",
                    (client_id, row["family_id"]),
                )

    def verify_access_token(self, access_token: str) -> dict[str, Any] | None:
        raw = str(access_token or "").strip()
        if not raw or not is_mcp_oauth_enabled() or not _oauth_admin_password():
            return None
        try:
            self.initialize()
            now_ts = _now_ts()
            with self._connect() as conn:
                row = conn.execute(
                    """SELECT client_id, subject_id, scope, resource, access_expires_at, revoked
                       FROM mcp_oauth_tokens WHERE access_token_hash = ?""",
                    (_sha256_hex(raw),),
                ).fetchone()
        except AgentMemoryUnavailableError:
            return None
        if not row or int(row["revoked"]) != 0 or float(row["access_expires_at"]) <= now_ts:
            return None
        raw_scopes = [tok.strip() for tok in str(row["scope"] or "").split() if tok.strip()]
        if is_mcp_read_only_mode():
            effective_scopes = [s for s in raw_scopes if s in MCP_OAUTH_READ_ONLY_SCOPES]
            if not effective_scopes:
                effective_scopes = ["mcp:read"]
        else:
            effective_scopes = raw_scopes
        principal_hash = _sha256_hex(f"oauth:{row['client_id']}:{row['subject_id']}")[:32]
        return {
            "auth_type": "oauth2",
            "client_id": row["client_id"],
            "subject_id": row["subject_id"],
            "scopes": effective_scopes,
            "resource": row["resource"],
            "principal_hash": principal_hash,
        }

    def _mint_token_row(
        self,
        conn,
        *,
        client_id: str,
        subject_id: str,
        scope: str,
        resource: str,
        family_id: str,
        issue_refresh: bool,
    ) -> dict[str, Any]:
        access_token = f"ba_oauth_{secrets.token_urlsafe(32)}"
        refresh_token = f"ba_ref_{secrets.token_urlsafe(32)}" if issue_refresh else None
        now_ts = _now_ts()
        access_ttl = _oauth_access_ttl_seconds()
        refresh_ttl = _oauth_refresh_ttl_seconds()
        conn.execute(
            """INSERT INTO mcp_oauth_tokens (
                token_id, family_id, client_id, subject_id, scope, resource,
                access_token_hash, refresh_token_hash, access_expires_at,
                refresh_expires_at, refresh_used, revoked, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)""",
            (
                f"tok_{secrets.token_urlsafe(12)}",
                family_id,
                client_id,
                subject_id,
                scope,
                resource,
                _sha256_hex(access_token),
                _sha256_hex(refresh_token) if refresh_token else None,
                now_ts + access_ttl,
                now_ts + refresh_ttl,
                _iso_now(),
            ),
        )
        res: dict[str, Any] = {
            "access_token": access_token,
            "token_type": "Bearer",
            "expires_in": access_ttl,
            "scope": scope,
        }
        if refresh_token:
            res["refresh_token"] = refresh_token
        return res


def verify_oauth_access_token(token: str, memory_store: AgentMemoryStore) -> dict[str, Any] | None:
    """Validate an OAuth 2.1 Bearer access token without leaving OAuth tables initialized when disabled."""
    if not is_mcp_oauth_enabled() or not _oauth_admin_password():
        return None
    return McpOAuthStore(memory_store).verify_access_token(token)


def _render_consent_html(
    *,
    client_name: str,
    client_id: str,
    redirect_origin: str,
    scopes: list[str],
    csrf_token: str,
    read_only_mode: bool,
) -> str:
    scope_items = "".join(f"<li><code>{html.escape(s)}</code></li>" for s in scopes)
    mode_badge = "Read-Only MCP Mode" if read_only_mode else "Full Agentic MCP Mode"
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Authorize Browser Assistant MCP Access</title>
<style>
  body {{ font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 24px; }}
  .card {{ max-width: 480px; margin: 32px auto; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; }}
  h1 {{ font-size: 1.2rem; margin: 0 0 12px; }}
  .meta {{ font-size: 0.9rem; color: #cbd5e1; margin-bottom: 16px; }}
  ul {{ margin: 8px 0 16px 20px; padding: 0; }}
  .warn {{ font-size: 0.85rem; background: #0f172a; border: 1px solid #475569; padding: 10px 12px; border-radius: 8px; margin-bottom: 16px; }}
  label {{ display: block; font-size: 0.85rem; margin-bottom: 6px; }}
  input[type=password] {{ width: 100%; box-sizing: border-box; padding: 10px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; margin-bottom: 16px; }}
  .actions {{ display: flex; gap: 12px; }}
  button {{ flex: 1; padding: 10px 14px; border-radius: 8px; border: 0; cursor: pointer; font-weight: 600; }}
  .approve {{ background: #2563eb; color: #fff; }}
  .deny {{ background: #334155; color: #e2e8f0; }}
</style>
</head>
<body>
  <div class="card">
    <h1>Authorize Remote MCP Client</h1>
    <p class="meta"><strong>Client:</strong> {html.escape(client_name)} (<code>{html.escape(client_id)}</code>)<br>
    <strong>Redirect Target:</strong> <code>{html.escape(redirect_origin)}</code><br>
    <strong>Profile:</strong> {html.escape(mode_badge)}</p>
    <p class="meta">Requested scopes:</p>
    <ul>{scope_items}</ul>
    <div class="warn">Private local OmniMind notes, browser cookies, and restricted assessments remain blocked regardless of client scope.</div>
    <form method="post" action="/oauth/authorize">
      <input type="hidden" name="csrf_token" value="{html.escape(csrf_token)}">
      <label for="admin_password">Operator Authorization Password</label>
      <input id="admin_password" name="admin_password" type="password" autocomplete="current-password" required>
      <div class="actions">
        <button class="approve" type="submit" name="action" value="approve">Approve</button>
        <button class="deny" type="submit" name="action" value="deny" formnovalidate>Deny</button>
      </div>
    </form>
  </div>
</body>
</html>"""


_CSP_TRUSTED_REDIRECT_ORIGINS: tuple[str, ...] = (
    "https://chatgpt.com",
    "https://chat.openai.com",
    "https://auth.openai.com",
    "https://platform.openai.com",
    "https://claude.ai",
    "https://claude.com",
    "https://console.anthropic.com",
)


def _render_oauth_notice_html(title: str, message: str) -> str:
    return (
        "<!DOCTYPE html><html lang='en'><head><meta charset='utf-8'>"
        f"<title>{html.escape(title)}</title></head>"
        "<body style='font-family:system-ui,sans-serif;padding:24px;'>"
        f"<h2>{html.escape(title)}</h2><p>{html.escape(message)}</p></body></html>"
    )


def _security_html_response(
    content: str,
    *,
    status_code: int = 200,
    allowed_form_origins: tuple[str, ...] = (),
) -> HTMLResponse:
    form_sources = ["'self'"]
    for orig in allowed_form_origins:
        clean = str(orig or "").strip()
        if clean and clean not in form_sources and not any(ch.isspace() or ch == ";" for ch in clean):
            form_sources.append(clean)
    csp = (
        "default-src 'none'; "
        "style-src 'unsafe-inline'; "
        f"form-action {' '.join(form_sources)}; "
        "frame-ancestors 'none'"
    )
    return HTMLResponse(
        content=content,
        status_code=status_code,
        headers={
            "Cache-Control": "no-store",
            "Pragma": "no-cache",
            "X-Frame-Options": "DENY",
            "Content-Security-Policy": csp,
        },
    )


def _extract_client_credentials(request: Request, form_data: dict[str, list[str]]) -> tuple[str, str]:
    client_id = (form_data.get("client_id") or [""])[0].strip()
    client_secret = (form_data.get("client_secret") or [""])[0]
    auth = (request.headers.get("authorization") or "").strip()
    if auth.lower().startswith("basic "):
        try:
            decoded = base64.b64decode(auth[6:].strip(), validate=True).decode("utf-8")
            basic_id, sep, basic_secret = decoded.partition(":")
            if sep:
                if not client_id:
                    client_id = unquote_plus(basic_id)
                if not client_secret:
                    client_secret = unquote_plus(basic_secret)
        except Exception:
            return "", ""
    return client_id, client_secret


def create_mcp_oauth_router(memory_store: AgentMemoryStore | Callable[[], AgentMemoryStore]) -> APIRouter:
    """Create RFC 8414 metadata + RFC 7591 DCR + OAuth 2.1 PKCE endpoints (disabled by default)."""
    router = APIRouter(tags=["mcp-oauth"])
    store_getter = memory_store if callable(memory_store) else (lambda: memory_store)

    def _oauth_store() -> McpOAuthStore:
        return McpOAuthStore(store_getter())

    def _require_oauth_configured() -> None:
        if not is_mcp_oauth_enabled():
            raise HTTPException(status_code=404, detail="Not Found")
        if not _oauth_admin_password():
            raise HTTPException(
                status_code=503,
                detail={
                    "code": "oauth_not_configured",
                    "message": "MCP OAuth admin authorization password (MCP_OAUTH_ADMIN_PASSWORD) is not configured.",
                },
            )

    def _build_as_metadata(request: Request) -> dict[str, Any]:
        _require_oauth_configured()
        issuer = oauth_issuer_for_request(request)
        return {
            "issuer": issuer,
            "authorization_endpoint": f"{issuer}/oauth/authorize",
            "token_endpoint": f"{issuer}/oauth/token",
            "registration_endpoint": f"{issuer}/oauth/register",
            "revocation_endpoint": f"{issuer}/oauth/revoke",
            "response_types_supported": ["code"],
            "response_modes_supported": ["query"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
            "code_challenge_methods_supported": ["S256"],
            "token_endpoint_auth_methods_supported": ["none", "client_secret_post", "client_secret_basic"],
            "scopes_supported": list(supported_mcp_oauth_scopes()),
            "service_documentation": f"{issuer}/.well-known/oauth-protected-resource/mcp",
        }

    @router.get("/.well-known/oauth-authorization-server")
    @router.get("/.well-known/oauth-authorization-server/mcp")
    @router.get("/.well-known/openid-configuration")
    def oauth_authorization_server_metadata(request: Request):
        return _no_store_json(_build_as_metadata(request))

    @router.post("/oauth/register", status_code=201)
    async def oauth_register_client(request: Request):
        _require_oauth_configured()
        try:
            raw_bytes = await request.body()
            if len(raw_bytes) > _MAX_OAUTH_BODY_BYTES:
                return _oauth_error("invalid_request", "Request body too large.", status_code=413)
            body = json.loads(raw_bytes.decode("utf-8"))
            parsed = ClientRegistrationRequest.model_validate(body)
            registered = _oauth_store().register_client(parsed)
        except (ValueError, ValidationError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            return _oauth_error("invalid_client_metadata", str(exc), status_code=400)
        except OverflowError as exc:
            return _oauth_error("too_many_requests", str(exc), status_code=429)
        except AgentMemoryUnavailableError:
            return _oauth_error("server_error", "OAuth persistence store is temporarily unavailable.", status_code=503)
        return _no_store_json(registered, status_code=201)

    @router.get("/oauth/authorize")
    def oauth_authorize_get(
        request: Request,
        response_type: str = "",
        client_id: str = "",
        redirect_uri: str = "",
        code_challenge: str = "",
        code_challenge_method: str = "",
        state: str = "",
        scope: str = "",
        resource: str = "",
    ):
        _require_oauth_configured()
        try:
            client = _oauth_store().get_client(client_id)
        except AgentMemoryUnavailableError as exc:
            return _security_html_response(_render_oauth_notice_html("OAuth Unavailable", str(exc)), status_code=503)
        if not client or redirect_uri not in client["redirect_uris"]:
            return _security_html_response(
                _render_oauth_notice_html("Invalid OAuth Request", "Unknown client_id or unregistered redirect_uri."),
                status_code=400,
            )

        def _redirect_err(err: str, desc: str) -> RedirectResponse:
            return RedirectResponse(
                url=_append_query_params(redirect_uri, {"error": err, "error_description": desc, "state": state}),
                status_code=302,
                headers={"Cache-Control": "no-store"},
            )

        if response_type != "code":
            return _redirect_err("unsupported_response_type", "Only response_type=code is supported.")
        if code_challenge_method != "S256" or not _PKCE_CHALLENGE_RE.fullmatch(code_challenge):
            return _redirect_err("invalid_request", "PKCE with code_challenge_method=S256 is mandatory.")
        try:
            parsed_scopes = _parse_scopes(scope)
            client_scopes = set(_parse_scopes(client.get("scope")))
            disallowed_for_client = [s for s in parsed_scopes if s not in client_scopes]
            if disallowed_for_client:
                raise ValueError(f"Requested scope(s) not granted to client: {', '.join(disallowed_for_client)}")
            bound_resource = _validate_resource_param(resource, request)
        except ValueError as exc:
            err_code = "invalid_scope" if "scope" in str(exc).lower() else "invalid_request"
            return _redirect_err(err_code, str(exc))

        try:
            csrf_token = _oauth_store().create_auth_request(
                client_id=client["client_id"],
                redirect_uri=redirect_uri,
                scope=" ".join(parsed_scopes),
                state=state,
                code_challenge=code_challenge,
                code_challenge_method="S256",
                resource=bound_resource,
            )
        except AgentMemoryUnavailableError as exc:
            return _security_html_response(_render_oauth_notice_html("OAuth Unavailable", str(exc)), status_code=503)

        redirect_origin = f"{urlsplit(redirect_uri).scheme}://{urlsplit(redirect_uri).netloc}"
        page = _render_consent_html(
            client_name=client["client_name"],
            client_id=client["client_id"],
            redirect_origin=redirect_origin,
            scopes=parsed_scopes,
            csrf_token=csrf_token,
            read_only_mode=is_mcp_read_only_mode(),
        )
        form_origins = tuple(sorted(_allowed_redirect_origins() | set(_CSP_TRUSTED_REDIRECT_ORIGINS) | {redirect_origin}))
        return _security_html_response(page, status_code=200, allowed_form_origins=form_origins)

    @router.post("/oauth/authorize")
    async def oauth_authorize_post(request: Request):
        _require_oauth_configured()
        content_type = (request.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
        if content_type and content_type != "application/x-www-form-urlencoded":
            return _security_html_response(
                _render_oauth_notice_html("Invalid OAuth Request", "Authorization form requires application/x-www-form-urlencoded."),
                status_code=400,
            )
        raw_bytes = await request.body()
        if len(raw_bytes) > _MAX_OAUTH_BODY_BYTES:
            return _security_html_response(
                _render_oauth_notice_html("Invalid OAuth Request", "Authorization request body too large."),
                status_code=413,
            )
        raw_body = raw_bytes.decode("utf-8", errors="replace")
        form = parse_qs(raw_body, keep_blank_values=True)
        csrf_token = (form.get("csrf_token") or [""])[0].strip()
        action = (form.get("action") or ["deny"])[0].strip().lower()
        supplied_password = (form.get("admin_password") or [""])[0]
        try:
            auth_req = _oauth_store().consume_auth_request(csrf_token)
        except AgentMemoryUnavailableError as exc:
            return _security_html_response(_render_oauth_notice_html("OAuth Unavailable", str(exc)), status_code=503)
        if not auth_req:
            return _security_html_response(
                _render_oauth_notice_html(
                    "Authorization Expired",
                    "Invalid, expired, or already-used authorization request. Close this tab and restart Connect in your MCP client.",
                ),
                status_code=400,
            )
        if action != "approve":
            target = _append_query_params(
                auth_req["redirect_uri"],
                {"error": "access_denied", "error_description": "Operator denied MCP client authorization.", "state": auth_req["state"]},
            )
            return RedirectResponse(url=target, status_code=303, headers={"Cache-Control": "no-store"})

        expected_password = _oauth_admin_password()
        if not supplied_password or not hmac.compare_digest(supplied_password.encode("utf-8"), expected_password.encode("utf-8")):
            return _security_html_response(
                _render_oauth_notice_html("Authorization Failed", "Invalid operator password. Restart the client authorization flow."),
                status_code=401,
            )
        try:
            code = _oauth_store().create_authorization_code(auth_req, subject_id="operator")
        except AgentMemoryUnavailableError as exc:
            return _security_html_response(_render_oauth_notice_html("OAuth Unavailable", str(exc)), status_code=503)
        params = {"code": code}
        if auth_req["state"]:
            params["state"] = auth_req["state"]
        return RedirectResponse(
            url=_append_query_params(auth_req["redirect_uri"], params),
            status_code=303,
            headers={"Cache-Control": "no-store"},
        )

    @router.post("/oauth/token")
    async def oauth_token(request: Request):
        _require_oauth_configured()
        content_type = (request.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
        if content_type != "application/x-www-form-urlencoded":
            return _oauth_error("invalid_request", "Token endpoint requires application/x-www-form-urlencoded.", status_code=400)
        raw_bytes = await request.body()
        if len(raw_bytes) > _MAX_OAUTH_BODY_BYTES:
            return _oauth_error("invalid_request", "Request body too large.", status_code=413)
        raw_body = raw_bytes.decode("utf-8", errors="replace")
        form = parse_qs(raw_body, keep_blank_values=True)
        grant_type = (form.get("grant_type") or [""])[0].strip()
        client_id, client_secret = _extract_client_credentials(request, form)
        try:
            client = _oauth_store().authenticate_client(client_id, client_secret)
        except AgentMemoryUnavailableError as exc:
            return _oauth_error("server_error", str(exc), status_code=503)
        if not client:
            return _oauth_error("invalid_client", "Client authentication failed.", status_code=401)

        if grant_type == "authorization_code":
            code = (form.get("code") or [""])[0].strip()
            redirect_uri = (form.get("redirect_uri") or [""])[0].strip()
            code_verifier = (form.get("code_verifier") or [""])[0].strip()
            resource = (form.get("resource") or [""])[0].strip() or None
            if not code or not redirect_uri or not code_verifier:
                return _oauth_error("invalid_request", "code, redirect_uri, and code_verifier are required.")
            try:
                bound_res = _validate_resource_param(resource, request) if resource else None
                tokens = _oauth_store().exchange_authorization_code(
                    client=client,
                    code=code,
                    redirect_uri=redirect_uri,
                    code_verifier=code_verifier,
                    resource=bound_res,
                )
            except ValueError as exc:
                err_code, _, msg = str(exc).partition(": ")
                return _oauth_error(err_code if msg else "invalid_grant", msg or str(exc), status_code=400)
            except AgentMemoryUnavailableError as exc:
                return _oauth_error("server_error", str(exc), status_code=503)
            return _no_store_json(tokens, status_code=200)

        if grant_type == "refresh_token":
            refresh_tok = (form.get("refresh_token") or [""])[0].strip()
            req_scope = (form.get("scope") or [""])[0].strip() or None
            if not refresh_tok:
                return _oauth_error("invalid_request", "refresh_token is required.")
            try:
                tokens = _oauth_store().rotate_refresh_token(
                    client=client,
                    refresh_token=refresh_tok,
                    requested_scope=req_scope,
                )
            except ValueError as exc:
                err_code, _, msg = str(exc).partition(": ")
                return _oauth_error(err_code if msg else "invalid_grant", msg or str(exc), status_code=400)
            except AgentMemoryUnavailableError as exc:
                return _oauth_error("server_error", str(exc), status_code=503)
            return _no_store_json(tokens, status_code=200)

        return _oauth_error("unsupported_grant_type", f"Unsupported grant_type: {grant_type}", status_code=400)

    @router.post("/oauth/revoke")
    async def oauth_revoke(request: Request):
        _require_oauth_configured()
        content_type = (request.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
        if content_type != "application/x-www-form-urlencoded":
            return _oauth_error("invalid_request", "Revocation endpoint requires application/x-www-form-urlencoded.", status_code=400)
        raw_bytes = await request.body()
        if len(raw_bytes) > _MAX_OAUTH_BODY_BYTES:
            return _oauth_error("invalid_request", "Request body too large.", status_code=413)
        raw_body = raw_bytes.decode("utf-8", errors="replace")
        form = parse_qs(raw_body, keep_blank_values=True)
        client_id, client_secret = _extract_client_credentials(request, form)
        token = (form.get("token") or [""])[0].strip()
        try:
            oauth = _oauth_store()
            client = oauth.authenticate_client(client_id, client_secret)
            if not client:
                return _oauth_error("invalid_client", "Client authentication failed.", status_code=401)
            oauth.revoke_token(client_id=client["client_id"], token=token)
        except AgentMemoryUnavailableError as exc:
            return _oauth_error("server_error", str(exc), status_code=503)
        return _no_store_json({"revoked": True}, status_code=200)

    return router
