"""Standards-compliant OAuth 2.1 + PKCE (S256) + RFC 7591 DCR authorization server for Remote MCP."""
from __future__ import annotations

import base64
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import html
import json
import os
import re
import secrets
from typing import Any, Callable
from urllib.parse import parse_qs, unquote_plus, urlencode, urlsplit, urlunsplit

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from agentic_memory import AgentMemoryStore, AgentMemoryUnavailableError
from local_security import configured_secrets, env_flag, is_trusted_https_request, sanitize_data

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
_PKCE_CHALLENGE_RE = re.compile(r"^[A-Za-z0-9_-]{43,128}$")
_PKCE_VERIFIER_RE = re.compile(r"^[A-Za-z0-9._~-]{43,128}$")
_CLIENT_ID_RE = re.compile(r"^ba_client_[A-Za-z0-9_-]{16,64}$")
_OAUTH_READY_CACHE: dict[str, tuple[int, int]] = {}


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
    origin = f"https://{parsed.netloc.lower()}"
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


class McpOAuthStore:
    """SQLite-backed OAuth 2.1 client, consent CSRF, auth-code, and token store."""

    def __init__(self, memory_store: AgentMemoryStore):
        self.memory_store = memory_store

    def initialize(self) -> None:
        self.memory_store.initialize()
        key = self.memory_store._schema_key(self.memory_store.db_path)
        try:
            st = self.memory_store.db_path.stat()
            sig = (st.st_ino, st.st_ctime_ns)
            if _OAUTH_READY_CACHE.get(key) == sig:
                return
        except OSError:
            _OAUTH_READY_CACHE.pop(key, None)
        with self.memory_store._connect() as conn:
            conn.execute(
                """CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
                    client_id TEXT PRIMARY KEY,
                    client_secret_hash TEXT NOT NULL DEFAULT '',
                    client_name TEXT NOT NULL,
                    redirect_uris_json TEXT NOT NULL,
                    token_endpoint_auth_method TEXT NOT NULL,
                    grant_types_json TEXT NOT NULL,
                    scope TEXT NOT NULL,
                    created_at TEXT NOT NULL
                )"""
            )
            conn.execute(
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
                )"""
            )
            conn.execute(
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
                )"""
            )
            conn.execute(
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
                )"""
            )
            conn.execute("CREATE INDEX IF NOT EXISTS idx_oauth_tokens_access ON mcp_oauth_tokens(access_token_hash)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_oauth_tokens_refresh ON mcp_oauth_tokens(refresh_token_hash)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_oauth_tokens_family ON mcp_oauth_tokens(family_id)")
        try:
            st = self.memory_store.db_path.stat()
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
        client_id = f"ba_client_{secrets.token_urlsafe(18)}"
        is_confidential = req.token_endpoint_auth_method in {"client_secret_post", "client_secret_basic"}
        client_secret = secrets.token_urlsafe(32) if is_confidential else ""
        secret_hash = _sha256_hex(client_secret) if client_secret else ""
        now = _iso_now()
        with self.memory_store._connect(immediate=True) as conn:
            total = conn.execute("SELECT COUNT(*) FROM mcp_oauth_clients").fetchone()[0]
            if total >= MCP_MAX_REGISTERED_CLIENTS:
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
        if not _CLIENT_ID_RE.fullmatch(str(client_id or "").strip()):
            return None
        self.initialize()
        with self.memory_store._connect() as conn:
            row = conn.execute("SELECT * FROM mcp_oauth_clients WHERE client_id = ?", (client_id,)).fetchone()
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
        with self.memory_store._connect(immediate=True) as conn:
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
        with self.memory_store._connect(immediate=True) as conn:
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
        with self.memory_store._connect(immediate=True) as conn:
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
        with self.memory_store._connect(immediate=True) as conn:
            row = conn.execute("SELECT * FROM mcp_oauth_codes WHERE code_hash = ?", (code_hash,)).fetchone()
            if not row:
                raise ValueError("invalid_grant: Unknown or expired authorization code.")
            if int(row["used"]) != 0:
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
                issue_refresh = ("offline_access" in scopes) or ("refresh_token" in client["grant_types"])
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
        self.initialize()
        ref_hash = _sha256_hex(refresh_token)
        now_ts = _now_ts()
        replay_error: str | None = None
        token_result: dict[str, Any] | None = None
        with self.memory_store._connect(immediate=True) as conn:
            row = conn.execute("SELECT * FROM mcp_oauth_tokens WHERE refresh_token_hash = ?", (ref_hash,)).fetchone()
            if not row:
                raise ValueError("invalid_grant: Unknown refresh token.")
            if int(row["refresh_used"]) != 0 or int(row["revoked"]) != 0:
                conn.execute("UPDATE mcp_oauth_tokens SET revoked = 1 WHERE family_id = ?", (row["family_id"],))
                replay_error = "invalid_grant: Refresh token reuse detected; token family revoked."
            else:
                if row["client_id"] != client["client_id"]:
                    raise ValueError("invalid_grant: Refresh token does not belong to this client.")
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
        with self.memory_store._connect(immediate=True) as conn:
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
            with self.memory_store._connect() as conn:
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
            body = await request.json()
            parsed = ClientRegistrationRequest.model_validate(body)
            registered = _oauth_store().register_client(parsed)
        except (ValueError, ValidationError, json.JSONDecodeError) as exc:
            return _oauth_error("invalid_client_metadata", str(exc), status_code=400)
        except OverflowError as exc:
            return _oauth_error("too_many_requests", str(exc), status_code=429)
        except AgentMemoryUnavailableError as exc:
            return _oauth_error("server_error", str(exc), status_code=503)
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
        raw_body = (await request.body()).decode("utf-8", errors="replace")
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
        raw_body = (await request.body()).decode("utf-8", errors="replace")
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
        raw_body = (await request.body()).decode("utf-8", errors="replace")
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
