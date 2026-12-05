"""Local browser-request guards and secret-safe error text; no user credentials stored."""
import os
import re
import hmac
from urllib.parse import urlsplit

from starlette.responses import JSONResponse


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


def install_local_guards(app):
    allowed_hosts = {'localhost', '127.0.0.1', '::1', 'testserver'}
    allowed_hosts.update(name.strip().lower() for name in os.getenv('SERVER_ALLOWED_HOSTS', '').split(',') if name.strip())
    api_token = os.getenv('SERVER_API_TOKEN', '').strip()
    # Render supplies the exact service hostname. Do not trust forwarded headers
    # or every onrender.com tenant, and never enable it without API authentication.
    render_host = os.getenv('RENDER_EXTERNAL_HOSTNAME', '').strip().lower()
    if api_token and re.fullmatch(r'[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.onrender\.com', render_host):
        allowed_hosts.add(render_host)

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
        origin = request.headers.get('origin')
        if origin:
            try:
                parsed = urlsplit(origin)
            except ValueError:
                return JSONResponse({'detail':'Invalid Origin header.'}, status_code=403)
            extension_origin = bool(re.fullmatch(r'chrome-extension://[a-p]{32}', origin))
            local_origin = parsed.scheme in {'http', 'https'} and parsed.hostname in {'localhost','127.0.0.1','::1'}
            if not extension_origin and not local_origin:
                return JSONResponse({'detail':'Cross-site access to this API is not allowed.'}, status_code=403)
        if api_token:
            scheme, _, supplied = request.headers.get('authorization', '').partition(' ')
            if scheme.lower() != 'bearer' or not supplied or not hmac.compare_digest(supplied.encode(), api_token.encode()):
                return JSONResponse({'detail':'API authorization is required.'}, status_code=401)
        return await call_next(request)
