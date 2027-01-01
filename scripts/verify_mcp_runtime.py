"""Run SDK/browser checks against an isolated temporary loopback service.

Requires an existing official MCP JS SDK installation and optionally Chrome.
Never loads production dotenv, existing DBs, or provider credentials.
"""
import argparse
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]


def serve(port, db):
    sys.path.insert(0, str(ROOT / 'server'))
    import uvicorn
    from fastapi import FastAPI
    from agentic_memory import AgentMemoryStore
    from agentic_orchestrator import AgenticOrchestrator
    from agentic_mcp import create_mcp_router, create_mcp_well_known_router
    from agentic_oauth import create_mcp_oauth_router, verify_oauth_access_token
    from local_security import install_local_guards
    expected_version = json.loads((ROOT / 'extension/manifest.json').read_text(encoding='utf-8'))['version']
    app = FastAPI(version=expected_version)
    store = AgentMemoryStore(Path(db))
    orch = AgenticOrchestrator(store=store)
    install_local_guards(app, scoped_token_prefixes={'/mcp': ('MCP_API_TOKEN', 'MCP_SERVER_ENABLED', 'MCP')},
                         mcp_token_verifier=lambda t: verify_oauth_access_token(t, store))
    app.include_router(create_mcp_router(orchestrator_provider=lambda: orch, backend_version_provider=lambda: app.version))
    app.include_router(create_mcp_well_known_router())
    app.include_router(create_mcp_oauth_router(lambda: store))
    @app.get('/health')
    def health(): return {'status': 'ok'}
    uvicorn.run(app, host='127.0.0.1', port=port, log_level='error', access_log=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sdk', type=Path, help='Existing SDK package directory containing package.json')
    parser.add_argument('--chrome', action='store_true', help='Attempt existing Chrome in a fresh Playwright context')
    parser.add_argument('--serve', nargs=2, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.serve:
        serve(int(args.serve[0]), args.serve[1]); return 0
    if not args.sdk or not (args.sdk / 'package.json').is_file(): parser.error('Specify an existing SDK directory')
    base = ROOT / '.cache'; base.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=base, prefix='mcp-runtime-') as temp:
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0)); port = sock.getsockname()[1]
        env = {k: v for k, v in os.environ.items() if k.upper() in {'PATH','SYSTEMROOT','WINDIR','TEMP','TMP','COMSPEC','LOCALAPPDATA','USERPROFILE','APPDATA','HOME','PATHEXT'}}
        env.update({'BROWSER_ASSISTANT_DISABLE_DOTENV':'1','MCP_SERVER_ENABLED':'true','MCP_OAUTH_ENABLED':'true',
                    'MCP_READ_ONLY_TOOLS_ONLY':'true','MCP_API_TOKEN':'synthetic-sdk-static-credential',
                    'MCP_OAUTH_ADMIN_PASSWORD':'synthetic-sdk-consent-password','RATE_LIMIT_MAX_REQUESTS':'200',
                    'AGENTIC_V3_ENABLED':'false','OMNIMIND_ENABLED':'false','CLOUD_BROWSER_ENABLED':'false'})
        child = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), '--serve', str(port), str(Path(temp)/'agent.db')],
                                 cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            url = f'http://127.0.0.1:{port}'
            for _ in range(100):
                if child.poll() is not None: raise RuntimeError('Synthetic server exited before readiness')
                try:
                    with urlopen(url+'/health', timeout=0.3): break
                except OSError: time.sleep(0.1)
            else: raise RuntimeError('Synthetic service not available')
            result = subprocess.run(['node', str(ROOT/'scripts/verify_mcp_runtime.cjs'), url,
                                     str(args.sdk.resolve()), 'chrome' if args.chrome else 'sdk'],
                                    cwd=ROOT, env=env, capture_output=True, text=True, timeout=90)
            print(result.stdout.strip())
            if result.returncode:
                err_tail = (result.stderr or '').strip()[-800:]
                if err_tail:
                    print(err_tail, file=sys.stderr)
                print('Integration check failed or was blocked; no production state used.')
            return result.returncode
        finally:
            child.terminate()
            try: child.wait(timeout=5)
            except subprocess.TimeoutExpired: child.kill(); child.wait(timeout=5)


if __name__ == '__main__': raise SystemExit(main())
