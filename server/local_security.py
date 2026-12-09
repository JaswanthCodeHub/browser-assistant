"""Local browser-request guards, rate limiting, bearer auth, and secret-safe error text."""
from collections import deque
import hmac
import math
import os
import re
from threading import Lock
import time
from typing import Any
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
        "CLOUD_BROWSER_API_TOKEN",
        "ERP_API_TOKEN",
        "MOBILE_API_TOKEN",
        "ERP_CLOUD_READONLY_TOKEN",
        "ERP_LIBSQL_AUTH_TOKEN",
        "MOBILE_VAPID_PRIVATE_PKCS8_B64",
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
    return re.sub(r'gsk_[\w-]+|\bsk-[\w-]+|Bearer\s+[^\s,;\"\'}]+', '[redacted]', text, flags=re.I)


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
                "message": f"{label} Bearer authorization is required.",
            },
        )


def install_local_guards(
    app,
    *,
    rate_limiter: SlidingWindowRateLimiter | None = None,
    public_paths: tuple[str, ...] = (),
    allow_extension_cors: bool = False,
    allow_mobile_public_host: bool = False,
):
    allowed_hosts = {'localhost', '127.0.0.1', '::1', 'testserver'}
    allowed_hosts.update(name.strip().lower() for name in os.getenv('SERVER_ALLOWED_HOSTS', '').split(',') if name.strip())
    api_token = os.getenv('SERVER_API_TOKEN', '').strip()
    mobile_token = os.getenv('MOBILE_API_TOKEN', '').strip()
    erp_token = os.getenv('ERP_API_TOKEN', '').strip()
    has_hosted_auth = bool(api_token or mobile_token or erp_token)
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
    if allow_mobile_public_host and (api_token or mobile_token):
        raw_pub_base = os.getenv('MOBILE_PUBLIC_BASE_URL', '').strip()
        if raw_pub_base:
            try:
                parsed_pub = urlsplit(raw_pub_base)
                if parsed_pub.scheme == 'https' and parsed_pub.hostname and not parsed_pub.username and not parsed_pub.password:
                    allowed_hosts.add(parsed_pub.hostname.lower())
            except ValueError:
                pass

    if rate_limiter is None:
        max_reqs = int(os.getenv('RATE_LIMIT_MAX_REQUESTS', '120'))
        window_secs = float(os.getenv('RATE_LIMIT_WINDOW_SECONDS', '60'))
        rate_limiter = SlidingWindowRateLimiter(max_requests=max_reqs, window_seconds=window_secs)
    app.state.rate_limiter = rate_limiter
    public_path_set = set(public_paths)

    @app.middleware('http')
    async def local_browser_guard(request, call_next):
        raw_host = request.headers.get('host', '').strip().lower()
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
            same_mobile_origin = path.startswith('/mobile/') and parsed.scheme in {'http', 'https'} and bool(raw_host) and parsed.netloc.lower() == raw_host
            if not extension_origin and not local_origin and not same_mobile_origin:
                return JSONResponse({'detail':'Cross-site access to this API is not allowed.'}, status_code=403)
        if allow_extension_cors and extension_origin and request.method == 'OPTIONS':
            return Response(
                status_code=204,
                headers={
                    'Access-Control-Allow-Origin': origin,
                    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
                    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
                    'Access-Control-Max-Age': '600',
                    'Vary': 'Origin',
                },
            )
        # Phase 3 /erp/* and /mobile/* enforce dedicated scoped tokens (ERP_API_TOKEN,
        # MOBILE_API_TOKEN, single-use pairing code, or per-device tokens) so the
        # paired phone PWA and ERP sync never require the master SERVER_API_TOKEN.
        uses_scoped_phase3_auth = path.startswith(('/erp/', '/mobile/'))
        if api_token and path not in public_path_set and not uses_scoped_phase3_auth:
            scheme, _, supplied = request.headers.get('authorization', '').partition(' ')
            if scheme.lower() != 'bearer' or not supplied or not hmac.compare_digest(supplied.encode(), api_token.encode()):
                return JSONResponse({'detail':'API authorization is required.'}, status_code=401)
        if path in {'/solve', '/solve-vision', '/journal'} or path.startswith(('/agent/', '/mcp/', '/erp/', '/mobile/')):
            client_host = request.client.host if request.client else 'local'
            group = ('vision' if path == '/solve-vision'
                     else 'agent' if path.startswith('/agent/')
                     else 'mcp' if path.startswith('/mcp/')
                     else 'erp_mobile' if path.startswith(('/erp/', '/mobile/'))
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
            existing_vary = response.headers.get('Vary', '')
            if 'Origin' not in existing_vary:
                response.headers['Vary'] = f'{existing_vary}, Origin'.lstrip(', ')
        return response
