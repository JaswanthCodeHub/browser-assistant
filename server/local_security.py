"""Local browser-request guards, rate limiting, bearer auth, and secret-safe error text."""
from collections import deque
import hmac
import math
import os
import re
from threading import Lock
import time
from typing import Any, Callable
from urllib.parse import urlsplit

from fastapi import HTTPException
from starlette.responses import JSONResponse, Response


def env_flag(name: str, default: bool = False) -> bool:
    """Parse a boolean environment flag safely with an explicit default."""
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def configured_secrets(*extra_collections) -> tuple[str, ...]:
    """Collect active API secrets and tokens for log/error redaction."""
    ordered: list[str] = []
    seen: set[str] = set()
    for collection in extra_collections:
        for secret in collection:
            token = str(secret or "").strip()
            if token and token not in seen:
                seen.add(token)
                ordered.append(token)
    for env_var in (
        "SERVER_API_TOKEN",
        "AGENT_API_TOKEN",
        "MCP_API_TOKEN",
        "MCP_OAUTH_ADMIN_PASSWORD",
        "MCP_OAUTH_CLIENT_SIGNING_KEY",
        "MCP_OAUTH_TURSO_AUTH_TOKEN",
        "CLOUD_BROWSER_API_TOKEN",
        "OLLAMA_API_KEY",
    ):
        token = os.getenv(env_var, "").strip()
        if token and token not in seen:
            seen.add(token)
            ordered.append(token)
    return tuple(ordered)


def redact(value, secrets=()):
    text = str(value)
    for secret in secrets:
        if secret:
            text = text.replace(secret, '[redacted]')
    text = re.sub(
        r'-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----',
        '[redacted]',
        text,
    )
    return re.sub(
        r'gsk_[\w-]+'
        r'|\bsk-(?:proj-|ant-|live-|test-)?[\w-]+'
        r'|\bAIza[0-9A-Za-z_-]{20,}'
        r'|\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}'
        r'|\bgithub_pat_[A-Za-z0-9_]{22,}'
        r'|\bAKIA[0-9A-Z]{16}\b'
        r'|\bxox[baprs]-[A-Za-z0-9-]{10,}'
        r'|\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}'
        r'|Bearer\s+[^\s,;\"\'}]+',
        '[redacted]',
        text,
        flags=re.I,
    )


def redact_pii(value, *, emails: bool = True, phones: bool = True, passwords: bool = True) -> str:
    """Redact emails, phone numbers, and password assignments from text safely."""
    text = str(value or "")
    if passwords:
        text = re.sub(
            r'((?:"password"|"passwd"|"pwd"|"passcode"|password|passwd|pwd|passcode)\s*[:=]\s*["\']?)(?!\[REDACTED)([^\s"\'`,;}{)]{3,})(["\']?)',
            r'\1[REDACTED_PASSWORD]\3',
            text,
            flags=re.I,
        )
    if emails:
        text = re.sub(r'\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b', '[REDACTED_EMAIL]', text)
    if phones:
        text = re.sub(
            r'(?<!\w)\+(?:[1-9]\d{0,2}[\s.-]?)(?:\(?\d{2,4}\)?[\s.-]?){2,4}\d{2,4}\b',
            lambda m: '[REDACTED_PHONE]' if 8 <= len(re.sub(r'\D', '', m.group(0))) <= 15 else m.group(0),
            text,
        )
        text = re.sub(
            r'(?<![\w./:-])(?:\(\d{3}\)\s*\d{3}[-.\s]\d{4}|\d{3}[-.\s]\d{3}[-.\s]\d{4})(?![\w./:-])',
            '[REDACTED_PHONE]',
            text,
        )
    return text


def sanitize_data(value, secrets=()):
    if isinstance(value, dict):
        return {key:sanitize_data(item, secrets) for key,item in value.items()}
    if isinstance(value, list):
        return [sanitize_data(item, secrets) for item in value]
    return redact(value, secrets) if isinstance(value, str) else value


_FORBIDDEN_TRANSPORT_KEYS = frozenset({
    "cookie",
    "cookies",
    "set-cookie",
    "authorization",
    "session",
    "session_id",
    "sessionstorage",
    "localstorage",
    "token",
    "access_token",
    "refresh_token",
    "password",
    "secret",
    "credentials",
})


def sanitize_transport_payload(value: Any) -> Any:
    """Strip any credential, cookie, or local browser session keys before external transport."""
    if isinstance(value, dict):
        cleaned: dict[str, Any] = {}
        for k, v in value.items():
            if str(k).strip().lower() in _FORBIDDEN_TRANSPORT_KEYS:
                continue
            cleaned[k] = sanitize_transport_payload(v)
        return cleaned
    if isinstance(value, list):
        return [sanitize_transport_payload(item) for item in value]
    return value


class SlidingWindowRateLimiter:
    """Bounded in-memory sliding-window rate limiter for expensive endpoints."""

    def __init__(self, max_requests: int = 120, window_seconds: float = 60.0, max_keys: int = 2048):
        self.max_requests = max(0, int(max_requests))
        self.window_seconds = max(0.0, float(window_seconds))
        self.max_keys = max(16, int(max_keys))
        self._buckets: dict[str, deque[float]] = {}
        self._lock = Lock()

    def check(self, key: str, now: float | None = None) -> tuple[bool, int]:
        if self.max_requests <= 0 or self.window_seconds <= 0:
            return True, 0
        ts = time.monotonic() if now is None else now
        cutoff = ts - self.window_seconds
        with self._lock:
            bucket = self._buckets.get(key)
            if bucket is None:
                if len(self._buckets) >= self.max_keys:
                    stale = [k for k, q in self._buckets.items() if not q or q[-1] <= cutoff]
                    for k in stale:
                        del self._buckets[k]
                    if len(self._buckets) >= self.max_keys:
                        del self._buckets[next(iter(self._buckets))]
                bucket = deque()
                self._buckets[key] = bucket
            while bucket and bucket[0] <= cutoff:
                bucket.popleft()
            if len(bucket) >= self.max_requests:
                retry_after = max(1, math.ceil(bucket[0] + self.window_seconds - ts))
                return False, retry_after
            bucket.append(ts)
            return True, 0


def require_bearer_token(auth_header: str, env_var: str, *, label: str = "API") -> None:
    """Require a configured, matching Bearer token regardless of loopback binding."""
    expected = os.getenv(env_var, "").strip()
    if not expected:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "token_not_configured",
                "message": f"{label} authorization token ({env_var}) is not configured.",
            },
        )
    scheme, _, supplied = (auth_header or "").partition(" ")
    if scheme.lower() != "bearer" or not supplied or not hmac.compare_digest(supplied.encode(), expected.encode()):
        raise HTTPException(
            status_code=401,
            detail={
                "code": "unauthorized",
                "message": f"{label} authorization credential is missing or invalid.",
            },
        )


def is_trusted_https_request(request, host: str | None = None) -> bool:
    """Resolve HTTPS scheme safely, honoring X-Forwarded-Proto only behind trusted PaaS/proxies."""
    if getattr(getattr(request, "url", None), "scheme", "") == "https":
        return True
    trusted_proxy = bool(
        os.getenv("RENDER", "").strip()
        or os.getenv("RENDER_EXTERNAL_HOSTNAME", "").strip()
        or os.getenv("KOYEB_PUBLIC_DOMAIN", "").strip()
        or env_flag("TRUST_PROXY_HEADERS", False)
    )
    if trusted_proxy:
        fwd_proto = (request.headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()
        if fwd_proto == "https":
            return True
    clean_host = (host or "").split(":", 1)[0].strip().lower()
    return bool(clean_host and (clean_host.endswith(".onrender.com") or clean_host.endswith(".koyeb.app")))


def install_local_guards(
    app,
    *,
    rate_limiter: SlidingWindowRateLimiter | None = None,
    public_paths: tuple[str, ...] = (),
    allow_extension_cors: bool = False,
    scoped_token_prefixes: dict[str, tuple[str, str, str]] | None = None,
    mcp_token_verifier: Callable[[str], dict[str, Any] | None] | None = None,
):
    allowed_hosts = {'localhost', '127.0.0.1', '::1', 'testserver'}
    api_token = os.getenv('SERVER_API_TOKEN', '').strip()
    # Preserve the fork's hosted guard: extra hostnames require API authentication.
    if api_token:
        allowed_hosts.update(name.strip().lower() for name in os.getenv('SERVER_ALLOWED_HOSTS', '').split(',') if name.strip())
    has_hosted_auth = bool(api_token)
    allowed_extension_ids = {
        ext_id.strip().lower()
        for ext_id in os.getenv('SERVER_ALLOWED_EXTENSION_IDS', '').split(',')
        if re.fullmatch(r'[a-p]{32}', ext_id.strip().lower())
    }
    # Free PaaS platforms supply exact tenant domains; never trust X-Forwarded-Host
    # or wildcard domains, and never enable hosted domains without API authentication.
    render_host = os.getenv('RENDER_EXTERNAL_HOSTNAME', '').strip().lower()
    if has_hosted_auth and re.fullmatch(
        r'[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.onrender\.com', render_host
    ):
        allowed_hosts.add(render_host)
    koyeb_host = os.getenv('KOYEB_PUBLIC_DOMAIN', '').strip().lower()
    if has_hosted_auth and re.fullmatch(
        r'[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.koyeb\.app', koyeb_host
    ):
        allowed_hosts.add(koyeb_host)

    if rate_limiter is None:
        max_reqs = int(os.getenv('RATE_LIMIT_MAX_REQUESTS', '120'))
        window_secs = float(os.getenv('RATE_LIMIT_WINDOW_SECONDS', '60'))
        rate_limiter = SlidingWindowRateLimiter(max_requests=max_reqs, window_seconds=window_secs)
    app.state.rate_limiter = rate_limiter
    public_path_set = set(public_paths)
    scoped_prefixes = tuple(
        (prefix.rstrip("/"), cfg)
        for prefix, cfg in sorted((scoped_token_prefixes or {}).items(), key=lambda item: len(item[0]), reverse=True)
    )

    def _match_scoped_prefix(req_path: str):
        for prefix, cfg in scoped_prefixes:
            if req_path == prefix or req_path.startswith(f"{prefix}/"):
                return cfg
        return None

    @app.middleware('http')
    async def local_browser_guard(request, call_next):
        try:
            parsed_host = urlsplit('http://' + request.headers.get('host', ''))
            host = parsed_host.hostname
            _ = parsed_host.port
            if parsed_host.username or parsed_host.password or parsed_host.path or parsed_host.query or parsed_host.fragment:
                raise ValueError('Invalid host authority')
        except ValueError:
            return JSONResponse({'detail':'Invalid Host header.'}, status_code=400)
        if not host or host.lower() not in allowed_hosts:
            return JSONResponse({'detail':'Host is not allowed for this API.'}, status_code=400)
        path = request.url.path
        origin = request.headers.get('origin')
        extension_origin = False
        req_scheme = 'https' if is_trusted_https_request(request, host) else 'http'
        raw_host_hdr = (request.headers.get('host') or host or '').strip()
        oauth_active = env_flag('MCP_SERVER_ENABLED', False) and env_flag('MCP_OAUTH_ENABLED', False)
        is_oauth_route = path in {'/oauth/register', '/oauth/authorize', '/oauth/token', '/oauth/revoke'}
        is_oauth_form_same_origin = bool(
            oauth_active
            and path == '/oauth/authorize'
            and request.method == 'POST'
            and origin
            and raw_host_hdr
            and origin.lower() == f'{req_scheme}://{raw_host_hdr.lower()}'
        )
        if origin:
            try:
                parsed = urlsplit(origin)
            except ValueError:
                return JSONResponse({'detail':'Invalid Origin header.'}, status_code=403)
            if allowed_extension_ids:
                extension_origin = parsed.scheme == 'chrome-extension' and parsed.netloc.lower() in allowed_extension_ids and origin == f'chrome-extension://{parsed.netloc.lower()}'
            else:
                extension_origin = bool(re.fullmatch(r'chrome-extension://[a-p]{32}', origin))
            local_origin = parsed.scheme in {'http', 'https'} and parsed.hostname in {'localhost','127.0.0.1','::1'}
            if not extension_origin and not local_origin and not is_oauth_form_same_origin:
                return JSONResponse({'detail':'Cross-site access to this API is not allowed.'}, status_code=403)
        if allow_extension_cors and extension_origin and request.method == 'OPTIONS':
            return Response(
                status_code=204,
                headers={
                    'Access-Control-Allow-Origin': origin,
                    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
                    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID',
                    'Access-Control-Expose-Headers': 'Mcp-Session-Id, MCP-Protocol-Version, Retry-After',
                    'Access-Control-Max-Age': '600',
                    'Vary': 'Origin',
                },
            )
        is_mcp_route = path == '/mcp' or path.startswith('/mcp/')
        is_agent_route = path == '/agent' or path.startswith('/agent/')
        is_oauth_protected_meta = path in {
            '/.well-known/oauth-protected-resource',
            '/.well-known/oauth-protected-resource/mcp',
        }
        is_oauth_as_meta = path in {
            '/.well-known/oauth-authorization-server',
            '/.well-known/oauth-authorization-server/mcp',
            '/.well-known/openid-configuration',
        }
        if (is_mcp_route or is_agent_route) and any(
            k.lower() in {'token', 'access_token', 'api_key', 'bearer', 'mcp_token', 'agent_token', 'server_token'}
            for k in request.query_params.keys()
        ):
            return JSONResponse(
                {'detail': {'code': 'credential_in_query', 'message': 'Passing credentials in URL query parameters is forbidden; use Authorization: Bearer headers.'}},
                status_code=401,
            )
        scoped_cfg = _match_scoped_prefix(path)
        if (
            (is_oauth_protected_meta and env_flag('MCP_SERVER_ENABLED', False) and request.method == 'GET')
            or (((is_oauth_as_meta and request.method == 'GET') or is_oauth_route) and oauth_active)
        ):
            enforce_server_token = False
        else:
            enforce_server_token = bool(api_token and path not in public_path_set)
        if scoped_cfg is not None and env_flag(scoped_cfg[1], False):
            env_var, _flag_var, label = scoped_cfg
            enforce_server_token = False
            auth_hdr = request.headers.get('authorization', '')
            scheme, _, supplied = auth_hdr.partition(' ')
            oauth_ctx = None
            if is_mcp_route and mcp_token_verifier is not None and scheme.lower() == 'bearer' and supplied:
                oauth_ctx = mcp_token_verifier(supplied)
            if oauth_ctx is not None:
                request.state.mcp_oauth_context = oauth_ctx
                request.state.mcp_authentication = {"authenticated": True, "method": "oauth"}
            else:
                try:
                    require_bearer_token(
                        auth_hdr,
                        env_var,
                        label=label,
                    )
                    if is_mcp_route:
                        request.state.mcp_authentication = {"authenticated": True, "method": "static_bearer"}
                except HTTPException as exc:
                    headers = {}
                    oauth_ready = oauth_active and bool(os.getenv('MCP_OAUTH_ADMIN_PASSWORD', '').strip())
                    if is_mcp_route and exc.status_code == 503 and oauth_ready:
                        exc = HTTPException(
                            status_code=401,
                            detail={
                                'code': 'unauthorized',
                                'message': f'{label} authorization credential is missing or invalid.',
                            },
                        )
                    if is_mcp_route and exc.status_code == 401 and host:
                        headers['WWW-Authenticate'] = (
                            'Bearer realm="browser-assistant-mcp", '
                            f'resource_metadata="{req_scheme}://{raw_host_hdr}/.well-known/oauth-protected-resource/mcp"'
                        )
                    return JSONResponse(
                        {'detail': sanitize_data(exc.detail, configured_secrets())},
                        status_code=exc.status_code,
                        headers=headers,
                    )
        if enforce_server_token:
            scheme, _, supplied = request.headers.get('authorization', '').partition(' ')
            if scheme.lower() != 'bearer' or not supplied or not hmac.compare_digest(supplied.encode(), api_token.encode()):
                return JSONResponse({'detail': 'API authorization is required.'}, status_code=401)
        if path in {'/solve', '/solve-vision', '/ask', '/journal'}:
            assistant_mode = (request.headers.get('x-assistant-mode') or '').strip().lower()
            if assistant_mode == 'privacy':
                return JSONResponse(
                    {'detail': {'code': 'privacy_mode_active', 'message': 'Privacy Mode is active; AI request rejected by server.'}},
                    status_code=423,
                )
            if assistant_mode == 'recording':
                return JSONResponse(
                    {'detail': {'code': 'recording_privacy_mode_active', 'message': 'Recording Privacy Mode is active; AI request rejected by server.'}},
                    status_code=423,
                )
        if path in {'/solve', '/solve-vision', '/journal'} or is_agent_route or is_mcp_route or is_oauth_route:
            client_host = request.client.host if request.client else 'local'
            group = ('vision' if path == '/solve-vision'
                     else 'agent' if is_agent_route
                     else 'mcp' if is_mcp_route
                     else 'oauth' if is_oauth_route
                     else 'inference')
            limiter = getattr(request.app.state, 'rate_limiter', rate_limiter)
            allowed, retry_after = limiter.check(f'{client_host}:{group}')
            if not allowed:
                return JSONResponse(
                    {'detail': {'code': 'rate_limited', 'message': f'Too many requests. Retry in {retry_after}s.', 'retry_after_seconds': retry_after}},
                    status_code=429,
                    headers={'Retry-After': str(retry_after)},
                )
        response = await call_next(request)
        if allow_extension_cors and extension_origin and origin:
            response.headers['Access-Control-Allow-Origin'] = origin
            response.headers['Access-Control-Expose-Headers'] = 'Mcp-Session-Id, MCP-Protocol-Version, Retry-After'
            existing_vary = response.headers.get('Vary', '')
            if 'Origin' not in existing_vary:
                response.headers['Vary'] = f'{existing_vary}, Origin'.lstrip(', ')
        return response
