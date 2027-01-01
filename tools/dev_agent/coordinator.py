"""Opt-in, single-worker synthetic development prototype; never imported by the API.

Uses official agy print mode with existing account login. No credential reads,
arbitrary user goals, automatic retries, failover, or browser/task integration.
"""
from __future__ import annotations
import argparse
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid

FIXTURES = {
    'documentation': {
        'text': '# Tiny Service\n\n## Install\nRun the setup script.\n\n## Health\nGET /health.\n',
        'instruction': 'Extract the Markdown title and level-two section headings into {"title": string, "sections": string[]}.',
    },
    'software': {
        'text': 'def add(a, b):\n    return a + b\n\nExample: add(2, 3)\n',
        'instruction': 'Without executing code, return the function name and example result as {"function": string, "result": integer}.',
    },
}


def expected_result(fixture: str) -> dict:
    """Derive results locally; a worker's success claim is never the oracle."""
    text = FIXTURES[fixture]['text']
    if fixture == 'documentation':
        return {'title': re.search(r'^# (.+)$', text, re.M)[1],
                'sections': re.findall(r'^## (.+)$', text, re.M)}
    match = re.search(r'Example: (\w+)\((\d+), (\d+)\)', text)
    return {'function': match[1], 'result': int(match[2]) + int(match[3])}


def child_environment() -> dict[str, str]:
    # Only OS and ordinary saved-login discovery. Never forward API keys/tokens.
    allowed = ['SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATH', 'PATHEXT', 'TEMP', 'TMP',
               'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA']
    return {key: os.environ[key] for key in allowed if key in os.environ}


@contextmanager
def _execution_guard(lock_file: Path | None = None):
    """Prevent duplicate concurrent dev-worker runs via an OS file lock."""
    target = lock_file or (Path(__file__).resolve().parents[2] / '.cache/dev-agent-checkpoints/active-worker.lock')
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        handle = target.open('a+b')
    except OSError:
        target = Path(tempfile.gettempdir()) / 'browser-assistant-dev-worker.lock'
        handle = target.open('a+b')
    acquired = False
    try:
        if os.name == 'nt':
            import msvcrt
            handle.seek(0)
            if target.stat().st_size == 0:
                handle.write(b'0')
                handle.flush()
            handle.seek(0)
            try:
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                acquired = True
            except OSError:
                acquired = False
        else:
            import fcntl
            try:
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                acquired = True
            except OSError:
                acquired = False
        yield acquired
    finally:
        if acquired:
            try:
                if os.name == 'nt':
                    import msvcrt
                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
        handle.close()


@dataclass
class ProcessResult:
    status: str
    returncode: int | None = None
    stdout: str = ''
    stderr: str = ''
    cleanup_verified: bool = True


class WindowsJob:
    """Kill-on-close job, so an exited parent cannot strand child processes."""
    def __init__(self, process):
        import ctypes as c
        from ctypes import wintypes as w
        class Basic(c.Structure):
            _fields_ = [('process_time', c.c_longlong), ('job_time', c.c_longlong), ('flags', w.DWORD),
                        ('min_working', c.c_size_t), ('max_working', c.c_size_t), ('active_limit', w.DWORD),
                        ('affinity', c.c_size_t), ('priority', w.DWORD), ('scheduling', w.DWORD)]
        class IO(c.Structure):
            _fields_ = [(name, c.c_ulonglong) for name in ['read_ops', 'write_ops', 'other_ops', 'read_bytes', 'write_bytes', 'other_bytes']]
        class Extended(c.Structure):
            _fields_ = [('basic', Basic), ('io', IO), ('process_memory', c.c_size_t), ('job_memory', c.c_size_t),
                        ('peak_process', c.c_size_t), ('peak_job', c.c_size_t)]
        self.kernel = c.WinDLL('kernel32', use_last_error=True)
        self.kernel.CreateJobObjectW.argtypes = [c.c_void_p, w.LPCWSTR]
        self.kernel.CreateJobObjectW.restype = w.HANDLE
        self.kernel.SetInformationJobObject.argtypes = [w.HANDLE, c.c_int, c.c_void_p, w.DWORD]
        self.kernel.SetInformationJobObject.restype = w.BOOL
        self.kernel.AssignProcessToJobObject.argtypes = [w.HANDLE, w.HANDLE]
        self.kernel.AssignProcessToJobObject.restype = w.BOOL
        self.kernel.CloseHandle.argtypes = [w.HANDLE]
        self.kernel.CloseHandle.restype = w.BOOL
        self.handle = self.kernel.CreateJobObjectW(None, None)
        if not self.handle: raise OSError('Process containment unavailable')
        limits = Extended(); limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not self.kernel.SetInformationJobObject(self.handle, 9, c.byref(limits), c.sizeof(limits)) or not self.kernel.AssignProcessToJobObject(self.handle, int(process._handle)):
            self.close(); raise OSError('Process containment unavailable')

    def close(self):
        if self.handle:
            self.kernel.CloseHandle(self.handle); self.handle = None


def _stop_tree(process: subprocess.Popen) -> bool:
    if process.poll() is not None:
        return True
    if os.name == 'nt':
        # A fixed OS executable and numeric PID; never shell interpolation.
        taskkill = Path(os.environ.get('SYSTEMROOT', r'C:\Windows')) / 'System32/taskkill.exe'
        try:
            stopped = subprocess.run([str(taskkill), '/PID', str(process.pid), '/T', '/F'],
                capture_output=True, timeout=5, creationflags=subprocess.CREATE_NO_WINDOW)
            process.wait(timeout=3)
            return stopped.returncode == 0
        except (OSError, subprocess.TimeoutExpired):
            process.kill(); process.wait(timeout=3)
            return False
    import signal
    try: os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError: pass
    process.wait(timeout=3)
    return True


def run_bounded(command: list[str], cwd: Path, *, timeout: float = 30,
                cancel: threading.Event | None = None, output_limit: int = 131072,
                env: dict[str, str] | None = None) -> ProcessResult:
    """Shell-free supervisor. No raw child output is printed or persisted."""
    if not 0 < timeout <= 120 or not 1024 <= output_limit <= 1048576:
        raise ValueError('Execution bounds outside prototype policy')
    if cancel is not None and cancel.is_set(): return ProcessResult('cancelled')
    if not command or (Path(command[0]).is_absolute() and not Path(command[0]).is_file()):
        return ProcessResult('launch_failed')
    options = {'creationflags': subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == 'nt' else {'start_new_session': True}
    # A trusted launcher waits for a one-byte gate. The external worker cannot
    # start (or create descendants) before Windows job containment succeeds.
    gated = os.name == 'nt'
    if gated:
        launcher = ('import sys,subprocess; '
                    'sys.exit(subprocess.call(sys.argv[1:],stdin=subprocess.DEVNULL) '
                    'if sys.stdin.buffer.read(1)==b"G" else 125)')
        command = [sys.executable, '-I', '-c', launcher, *command]
    try:
        process = subprocess.Popen(command, cwd=cwd, env=env if env is not None else child_environment(),
            stdin=subprocess.PIPE if gated else subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **options)
    except OSError:
        return ProcessResult('launch_failed')
    job = None
    if os.name == 'nt':
        try: job = WindowsJob(process)
        except OSError:
            process.stdin.close()  # No gate byte: no external worker may start.
            cleaned = _stop_tree(process)
            process.stdout.close(); process.stderr.close()
            return ProcessResult('containment_unavailable', cleanup_verified=cleaned)
        try:
            if cancel is not None and cancel.is_set():
                job.close(); process.stdin.close(); process.wait(timeout=3)
                process.stdout.close(); process.stderr.close()
                return ProcessResult('cancelled')
            process.stdin.write(b'G'); process.stdin.flush(); process.stdin.close()
        except OSError:
            job.close(); process.wait(timeout=3)
            process.stdin.close(); process.stdout.close(); process.stderr.close()
            return ProcessResult('launch_failed')
    chunks = [bytearray(), bytearray()]
    overflow = threading.Event()
    def read(pipe, index):
        try:
            while block := pipe.read(4096):
                remaining = output_limit - len(chunks[index])
                chunks[index].extend(block[:max(0, remaining)])
                if len(block) > remaining: overflow.set(); break
        finally: pipe.close()
    readers = [threading.Thread(target=read, args=(pipe, i), daemon=True)
               for i, pipe in enumerate([process.stdout, process.stderr])]
    for reader in readers: reader.start()
    started = time.monotonic(); status = 'exited'; cleaned = True
    try:
        while process.poll() is None:
            if cancel is not None and cancel.is_set(): status = 'cancelled'; break
            if overflow.is_set(): status = 'output_limit'; break
            if time.monotonic() - started >= timeout: status = 'timeout'; break
            time.sleep(0.02)
        if status != 'exited':
            if job is not None: job.close()
            else: cleaned = _stop_tree(process)
        process.wait(timeout=3)
        if job is not None: job.close()
        for reader in readers: reader.join(timeout=3)
        if any(reader.is_alive() for reader in readers):
            cleaned = False; status = 'cleanup_failed'
        if overflow.is_set() and status == 'exited': status = 'output_limit'
        if status == 'exited' and not cleaned: status = 'cleanup_failed'
        return ProcessResult(status, process.returncode, chunks[0].decode('utf-8', 'replace'),
                             chunks[1].decode('utf-8', 'replace'), cleaned)
    finally:
        if job is not None: job.close()
        if process.poll() is None: _stop_tree(process)


def classify(result: ProcessResult, fixture: str, *, worker: str = 'antigravity_cli') -> dict:
    """Fail closed on malformed output, refusals, denied tools, or wrong evidence."""
    base = {'worker': worker, 'fixture': fixture, 'cleanup_verified': result.cleanup_verified}
    if not result.cleanup_verified: return {**base, 'status': 'cleanup_failed'}
    if result.status != 'exited': return {**base, 'status': result.status}
    # Diagnostics may contain private account information: classify, don't emit.
    combined = (result.stderr + '\n' + result.stdout).lower()
    categories = [
        ('permission_denied', ['denied', 'forbidden', 'not allowed', 'requires approval', 'approval required']),
        ('quota_exhausted', ['quota exceeded', 'quota exhausted', 'rate_limit', 'rate limit', 'resource_exhausted', 'insufficient credits', 'usage limit']),
        ('authentication_required', ['authentication required', 'not authenticated', 'login required', 'sign in required', 'unauthenticated', 'not logged in', 'please log in']),
        ('network_unavailable', ['no such host', 'getaddrinfo', 'enotfound', 'connection refused', 'network is unreachable']),
    ]
    for status, markers in categories:
        if any(marker in combined for marker in markers): return {**base, 'status': status}
    if result.returncode != 0: return {**base, 'status': 'worker_failed'}
    try:
        envelope = json.loads(result.stdout)
        if not isinstance(envelope, dict) or envelope.get('status') != 'SUCCESS':
            return {**base, 'status': 'worker_incomplete'}
        response = envelope.get('response')
        answer = json.loads(response) if isinstance(response, str) else response
        expected = expected_result(fixture)
        # Strict types avoid accepting True == 1 or numbers encoded as strings.
        valid = isinstance(answer, dict) and json.dumps(answer, sort_keys=True) == json.dumps(expected, sort_keys=True)
        if not valid: return {**base, 'status': 'validation_failed'}
        return {**base, 'status': 'verified', 'result': expected, 'authentication': 'worker_execution_succeeded'}
    except (ValueError, TypeError): return {**base, 'status': 'invalid_output'}


def classify_codex(result: ProcessResult, fixture: str, last_message_path: Path | None = None) -> dict:
    """Fail closed on Codex JSONL events, unexpected tool invocations, or unverified output."""
    base = {'worker': 'codex_cli', 'fixture': fixture, 'cleanup_verified': result.cleanup_verified}
    if not result.cleanup_verified: return {**base, 'status': 'cleanup_failed'}
    if result.status != 'exited': return {**base, 'status': result.status}
    events = []
    disallowed_items = {'mcp_tool_call', 'command_execution', 'file_change', 'web_search', 'collab_tool_call'}
    last_agent_text = None
    turn_completed = False
    for raw_line in result.stdout.splitlines():
        line = raw_line.strip()
        if not line: continue
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if not isinstance(ev, dict): continue
        events.append(ev)
        ev_type = str(ev.get('type') or '')
        if ev_type == 'turn.completed':
            turn_completed = True
        item = ev.get('item')
        if isinstance(item, dict):
            itype = str(item.get('type') or '')
            if itype in disallowed_items or 'mcp' in itype.lower():
                return {**base, 'status': 'isolation_violation', 'worker_started': True}
            if ev_type == 'item.completed' and itype == 'agent_message' and isinstance(item.get('text'), str):
                last_agent_text = item['text']
    combined = (result.stderr + '\n' + result.stdout).lower()
    categories = [
        ('permission_denied', ['denied', 'forbidden', 'not allowed', 'requires approval', 'approval required', 'refusal']),
        ('quota_exhausted', ['quota exceeded', 'quota exhausted', 'rate_limit', 'rate limit', 'resource_exhausted', 'insufficient credits', 'usage limit']),
        ('authentication_required', ['authentication required', 'not authenticated', 'login required', 'sign in required', 'unauthenticated', 'not logged in', 'please log in']),
        ('network_unavailable', ['no such host', 'getaddrinfo', 'enotfound', 'connection refused', 'network is unreachable']),
    ]
    for status, markers in categories:
        if any(marker in combined for marker in markers): return {**base, 'status': status}
    if result.returncode != 0: return {**base, 'status': 'worker_failed'}
    if events and not turn_completed:
        return {**base, 'status': 'worker_incomplete'}
    raw_answer = None
    if last_message_path is not None and last_message_path.is_file():
        raw_answer = last_message_path.read_text(encoding='utf-8', errors='replace').strip()
    if not raw_answer:
        raw_answer = last_agent_text
    if not raw_answer:
        return {**base, 'status': 'invalid_output'}
    try:
        answer = json.loads(raw_answer) if isinstance(raw_answer, str) else raw_answer
        expected = expected_result(fixture)
        valid = isinstance(answer, dict) and json.dumps(answer, sort_keys=True) == json.dumps(expected, sort_keys=True)
        if not valid: return {**base, 'status': 'validation_failed'}
        return {**base, 'status': 'verified', 'result': expected, 'authentication': 'chatgpt_subscription_verified'}
    except (ValueError, TypeError):
        return {**base, 'status': 'invalid_output'}


def startup_blockers(home: Path) -> list[str]:
    """Do not launch a worker that could start the existing live vault bridge."""
    reasons = []
    for folder in [home / '.gemini/config', home / '.gemini/antigravity']:
        config = folder / 'mcp_config.json'
        try:
            servers = json.loads(config.read_text(encoding='utf-8')).get('mcpServers', {})
            # Only the vendor's literal JSON boolean true explicitly disables
            # startup. Truthy strings/numbers must not be treated as disabled.
            if not isinstance(servers, dict) or any(not isinstance(c, dict) or c.get('disabled') is not True for c in servers.values()):
                reasons.append('enabled_global_mcp')
        except FileNotFoundError:
            pass
        except (OSError, ValueError, AttributeError, TypeError):
            reasons.append('unreadable_global_configuration')
        hooks = folder / 'hooks.json'
        try:
            hooks.stat()
            reasons.append('global_hooks_require_review')
        except FileNotFoundError:
            pass
        except OSError:
            reasons.append('unreadable_global_configuration')
        plugins = folder / 'plugins'
        try:
            if any(plugins.iterdir()): reasons.append('global_plugins_require_review')
        except FileNotFoundError:
            pass
        except OSError:
            reasons.append('unreadable_global_configuration')
    # Do not run configured command-backed UI scripts in print mode either.
    settings = home / '.gemini/antigravity-cli/settings.json'
    try:
        config = json.loads(settings.read_text(encoding='utf-8'))
        if config.get('modelProvider') or config.get('customModelsConfig', {}).get('customModels'):
            reasons.append('custom_provider_requires_review')
        if any(isinstance(config.get(k), dict) and config[k].get('command') and config[k].get('enabled') is not False
               for k in ['statusLine', 'title']): reasons.append('global_commands_require_review')
    except FileNotFoundError:
        pass
    except (OSError, ValueError, AttributeError, TypeError):
        reasons.append('unreadable_global_configuration')
    return sorted(set(reasons))


def _strip_jsonc(text: str) -> str:
    """Strip /* ... */ and // comments from JSONC outside string literals."""
    out = []
    i, n = 0, len(text)
    in_str = False
    esc = False
    while i < n:
        ch = text[i]
        if in_str:
            out.append(ch)
            if esc: esc = False
            elif ch == '\\': esc = True
            elif ch == '"': in_str = False
            i += 1
            continue
        if ch == '"':
            in_str = True
            out.append(ch); i += 1
        elif ch == '/' and i + 1 < n and text[i + 1] == '/':
            i += 2
            while i < n and text[i] not in '\r\n': i += 1
        elif ch == '/' and i + 1 < n and text[i + 1] == '*':
            i += 2
            while i + 1 < n and not (text[i] == '*' and text[i + 1] == '/'): i += 1
            i += 2
        else:
            out.append(ch); i += 1
    return ''.join(out)


def codex_startup_blockers(home: Path, workspace: Path | None = None) -> list[str]:
    """Fail closed if non-ignored hooks or workspace overrides threaten per-run isolation."""
    reasons = []
    codex_dir = home / '.codex'
    for marker in ('hooks.json', 'hooks'):
        p = codex_dir / marker
        try:
            st = p.stat()
            if p.is_file() or (p.is_dir() and any(p.iterdir())):
                reasons.append('global_hooks_require_review')
        except FileNotFoundError:
            pass
        except OSError:
            reasons.append('unreadable_global_configuration')
    if workspace is not None:
        for name in ('.codex', 'AGENTS.md', 'AGENTS.override.md'):
            if (workspace / name).exists():
                reasons.append('workspace_override_present')
    return sorted(set(reasons))


def opencode_startup_blockers(home: Path) -> list[str]:
    """Check OpenCode global configuration for enabled external MCP servers."""
    reasons = []
    for cand in (home / '.config/opencode/opencode.json', home / '.config/opencode/opencode.jsonc'):
        try:
            raw = cand.read_text(encoding='utf-8')
        except FileNotFoundError:
            continue
        except OSError:
            reasons.append('unreadable_global_configuration')
            continue
        try:
            data = json.loads(_strip_jsonc(raw))
        except ValueError:
            reasons.append('unreadable_global_configuration')
            continue
        mcps = data.get('mcp') if isinstance(data, dict) else None
        if isinstance(mcps, dict) and any(not isinstance(cfg, dict) or cfg.get('enabled') is not False for cfg in mcps.values()):
            reasons.append('enabled_global_mcp')
    return sorted(set(reasons))


def locate_worker() -> Path | None:
    candidate = shutil.which('agy') or str(Path.home() / 'AppData/Local/agy/bin/agy.exe')
    path = Path(candidate)
    return path.resolve() if path.is_file() else None


def locate_codex_command(home: Path | None = None, appdata: Path | None = None) -> list[str] | None:
    """Locate the primary installed Codex CLI entrypoint without shell wrappers when possible."""
    explicit_home = home is not None
    base_home = home or Path.home()
    if appdata is None:
        if explicit_home:
            appdata = base_home / 'AppData/Roaming'
        else:
            raw_appdata = os.environ.get('APPDATA', '')
            appdata = Path(raw_appdata) if raw_appdata else base_home / 'AppData/Roaming'
    pkg_dir = appdata / 'npm/node_modules/@openai/codex'
    if pkg_dir.is_dir():
        for exe in sorted(pkg_dir.rglob('codex.exe' if os.name == 'nt' else 'codex')):
            if exe.is_file():
                return [str(exe.resolve())]
        codex_js = pkg_dir / 'bin/codex.js'
        node_exe = shutil.which('node')
        if codex_js.is_file() and node_exe:
            return [node_exe, str(codex_js.resolve())]
    for direct in [base_home / '.local/bin/codex.exe', base_home / '.local/bin/codex']:
        if direct.is_file():
            return [str(direct.resolve())]
    which_codex = None if explicit_home else shutil.which('codex')
    if which_codex:
        p = Path(which_codex)
        if p.suffix.lower() not in {'.ps1', '.cmd', '.bat'}:
            return [str(p.resolve())]
        if os.name != 'nt':
            return [str(p.resolve())]
        sibling_pkg = p.parent / 'node_modules/@openai/codex'
        if sibling_pkg.is_dir():
            for exe in sorted(sibling_pkg.rglob('codex.exe')):
                if exe.is_file():
                    return [str(exe.resolve())]
    return None


def locate_opencode_executable(home: Path | None = None) -> Path | None:
    explicit_home = home is not None
    base_home = home or Path.home()
    local = base_home / 'AppData/Local'
    for cand in [local / 'Programs/ai.opencode.desktop/resources/opencode-cli.exe', base_home / '.opencode/bin/opencode.exe']:
        if cand.is_file():
            return cand.resolve()
    found = None if explicit_home else shutil.which('opencode')
    return Path(found).resolve() if found and Path(found).is_file() else None


def installed_worker_candidates(home: Path | None = None) -> dict[str, bool]:
    """Check known existing installation paths without starting agents."""
    explicit_home = home is not None
    base_home = home or Path.home()
    local = base_home / 'AppData/Local'
    candidates = {
        'codex': [base_home / '.codex/.sandbox-bin/codex.exe', base_home / '.local/bin/codex.exe'],
        'claude': [base_home / '.local/bin/claude.exe'],
        'opencode': [local / 'Programs/ai.opencode.desktop/resources/opencode-cli.exe', base_home / '.opencode/bin/opencode.exe'],
        'agy': [local / 'agy/bin/agy.exe'],
    }
    return {
        name: bool(
            (None if explicit_home else shutil.which(name))
            or any(p.is_file() for p in paths)
            or (name == 'codex' and locate_codex_command(base_home) is not None)
        )
        for name, paths in candidates.items()
    }


def agy_acp_startup_blockers(isolated_gemini_dir: Path, workspace: Path) -> list[str]:
    """Ensure isolated ACP execution starts with an empty gemini-dir and clean workspace."""
    reasons = []
    for forbidden in ('mcp_config.json', 'hooks.json', 'plugins', 'config/mcp_config.json', 'antigravity/mcp_config.json'):
        if (isolated_gemini_dir / forbidden).exists():
            reasons.append('isolated_dir_not_clean')
            break
    for marker in ('.gemini', '.agents', '.agent', '_agents', '_agent', 'GEMINI.md', 'AGENTS.md', 'AGENTS.override.md'):
        if (workspace / marker).exists():
            reasons.append('workspace_override_present')
            break
    return sorted(set(reasons))


def check_agy_auth_readiness(home: Path | None = None) -> dict:
    """Verify Antigravity Google OAuth status and quota read-only without exposing account identifiers."""
    explicit_home = home is not None
    base_home = home or Path.home()
    exe = None
    if not explicit_home:
        exe = locate_worker()
    else:
        cand = base_home / 'AppData/Local/agy/bin/agy.exe'
        if cand.is_file():
            exe = cand.resolve()
    if exe is None:
        return {'installed': False, 'auth_status': 'not_installed', 'api_key_free_ready': False, 'quota_exhausted': False}
    with tempfile.TemporaryDirectory(prefix='ba-agy-status-', ignore_cleanup_errors=True) as tmp:
        status_res = run_bounded([str(exe), 'login', '--status'], Path(tmp), timeout=10)
    combined = (status_res.stdout + '\n' + status_res.stderr).lower()
    if status_res.status != 'exited':
        return {'installed': True, 'auth_status': status_res.status, 'api_key_free_ready': False, 'quota_exhausted': False}
    if status_res.returncode != 0 or any(m in combined for m in ('not signed in', 'not logged in', 'authentication required')):
        return {'installed': True, 'auth_status': 'authentication_required', 'api_key_free_ready': False, 'quota_exhausted': False}
    auth_status = 'google_oauth_ready' if 'google oauth' in combined or 'signed in' in combined else 'logged_in_other'
    quota_info = {}
    quota_exhausted = False
    with tempfile.TemporaryDirectory(prefix='ba-agy-usage-', ignore_cleanup_errors=True) as tmp:
        usage_res = run_bounded([str(exe), 'usage', '--json'], Path(tmp), timeout=15)
    if usage_res.status == 'exited' and usage_res.returncode == 0:
        try:
            payload = json.loads(usage_res.stdout)
            groups = payload.get('command', {}).get('data', {}).get('groups', [])
            fractions = []
            for group in groups:
                for bucket in group.get('buckets', []):
                    frac = bucket.get('remaining_fraction')
                    if isinstance(frac, (int, float)):
                        fractions.append(float(frac))
                        bid = str(bucket.get('id') or bucket.get('window') or 'quota')
                        quota_info[bid] = round(float(frac), 4)
            if fractions and min(fractions) <= 0.0:
                quota_exhausted = True
        except (ValueError, TypeError, AttributeError):
            pass
    return {
        'installed': True,
        'auth_status': 'quota_exhausted' if quota_exhausted else auth_status,
        'api_key_free_ready': auth_status == 'google_oauth_ready' and not quota_exhausted,
        'quota_exhausted': quota_exhausted,
        'quota_remaining': quota_info,
    }


def check_codex_auth_readiness(home: Path | None = None, appdata: Path | None = None) -> dict:
    """Verify Codex ChatGPT login status read-only without exposing account identifiers or tokens."""
    cmd = locate_codex_command(home, appdata)
    if cmd is None:
        return {'installed': False, 'auth_status': 'not_installed', 'api_key_free_ready': False}
    with tempfile.TemporaryDirectory(prefix='ba-codex-status-', ignore_cleanup_errors=True) as tmp:
        res = run_bounded([*cmd, 'login', 'status'], Path(tmp), timeout=10)
    combined = (res.stdout + '\n' + res.stderr).lower()
    if res.status == 'timeout':
        return {'installed': True, 'auth_status': 'timeout', 'api_key_free_ready': False}
    if res.status == 'exited' and res.returncode == 0:
        if 'logged in using chatgpt' in combined:
            return {'installed': True, 'auth_status': 'chatgpt_subscription_ready', 'api_key_free_ready': True}
        if 'api key' in combined:
            return {'installed': True, 'auth_status': 'api_key_configured', 'api_key_free_ready': False}
        if 'logged in' in combined:
            return {'installed': True, 'auth_status': 'logged_in_other', 'api_key_free_ready': True}
    if any(m in combined for m in ('not logged in', 'login required', 'unauthenticated')):
        return {'installed': True, 'auth_status': 'authentication_required', 'api_key_free_ready': False}
    return {'installed': True, 'auth_status': 'unknown', 'api_key_free_ready': False}


def check_opencode_auth_readiness(home: Path | None = None) -> dict:
    """Inspect OpenCode auth list read-only without printing credentials or invoking a model."""
    exe = locate_opencode_executable(home)
    if exe is None:
        return {'installed': False, 'auth_status': 'not_installed', 'api_key_free_ready': False}
    with tempfile.TemporaryDirectory(prefix='ba-opencode-auth-', ignore_cleanup_errors=True) as tmp:
        res = run_bounded([str(exe), 'auth', 'list'], Path(tmp), timeout=15)
    combined = (res.stdout + '\n' + res.stderr).lower()
    if res.status == 'timeout':
        return {'installed': True, 'auth_status': 'timeout', 'api_key_free_ready': False}
    if res.status == 'exited' and res.returncode == 0:
        if 'api key' in combined:
            return {'installed': True, 'auth_status': 'api_key_stored_not_subscription', 'api_key_free_ready': False}
        if 'oauth' in combined or 'subscription' in combined:
            return {'installed': True, 'auth_status': 'oauth_ready', 'api_key_free_ready': True}
    return {'installed': True, 'auth_status': 'not_configured', 'api_key_free_ready': False}


def worker_readiness(home: Path | None = None) -> dict:
    """Read-only inventory of worker availability, per-run isolation, and auth readiness."""
    explicit_home = home is not None
    base_home = home or Path.home()
    candidates = installed_worker_candidates(base_home)
    agy_auth = check_agy_auth_readiness(base_home) if explicit_home else check_agy_auth_readiness()
    agy_present = bool(agy_auth['installed'] or (None if explicit_home else locate_worker()) or candidates['agy'])
    agy_blockers = startup_blockers(base_home)
    codex_auth = check_codex_auth_readiness(base_home) if explicit_home else check_codex_auth_readiness()
    codex_blockers = codex_startup_blockers(base_home)
    opencode_auth = check_opencode_auth_readiness(base_home) if explicit_home else check_opencode_auth_readiness()
    opencode_blockers = opencode_startup_blockers(base_home)
    acp_isolation_flags = [
        'acp', '--stdio', '--gemini-dir', '<isolated_temp>',
        '--app-data-dir', 'ba-iso-cli', '--include-default-customizations=false',
        '--sandbox', '--disable-telemetry',
    ]
    return {
        'antigravity_cli': {
            'installed': agy_present,
            'per_run_isolation_supported': False,
            'blockers': agy_blockers,
            'auth_status': agy_auth['auth_status'] if agy_present else 'not_installed',
            'quota_remaining': agy_auth.get('quota_remaining', {}),
            'api_key_free_ready': bool(agy_present and not agy_blockers and agy_auth['api_key_free_ready']),
            'reversible_fix_if_blocked': 'agy mcp disable omnimind' if 'enabled_global_mcp' in agy_blockers else None,
            'isolated_acp_alternative': 'agy_acp' if agy_present else None,
        },
        'antigravity_acp': {
            'installed': agy_present,
            'per_run_isolation_supported': True,
            'isolation_flags': acp_isolation_flags,
            'blockers': [] if agy_present else ['worker_not_installed'],
            'auth_status': agy_auth['auth_status'] if agy_present else 'not_installed',
            'quota_remaining': agy_auth.get('quota_remaining', {}),
            'api_key_free_ready': bool(agy_present and agy_auth['api_key_free_ready']),
        },
        'codex_cli': {
            'installed': codex_auth['installed'],
            'per_run_isolation_supported': True,
            'isolation_flags': ['--ignore-user-config', '--ignore-rules', '--ephemeral', '-s', 'read-only', '--skip-git-repo-check'],
            'blockers': codex_blockers,
            'auth_status': codex_auth['auth_status'],
            'api_key_free_ready': bool(codex_auth['api_key_free_ready'] and not codex_blockers),
        },
        'opencode_cli': {
            'installed': opencode_auth['installed'],
            'per_run_isolation_supported': False,
            'blockers': opencode_blockers,
            'auth_status': opencode_auth['auth_status'],
            'api_key_free_ready': False,
        },
        'claude_code': {
            'installed': candidates['claude'],
            'per_run_isolation_supported': False,
            'blockers': ['not_installed'] if not candidates['claude'] else [],
            'auth_status': 'not_installed' if not candidates['claude'] else 'unknown',
            'api_key_free_ready': False,
        },
    }


def run_acp_bounded(
    command: list[str],
    cwd: Path,
    prompt_text: str,
    *,
    timeout: float = 30,
    cancel: threading.Event | None = None,
    output_limit: int = 131072,
    env: dict[str, str] | None = None,
) -> ProcessResult:
    """Run an isolated Antigravity ACP stdio turn under OS process containment."""
    if not 0 < timeout <= 120 or not 1024 <= output_limit <= 1048576:
        raise ValueError('Execution bounds outside prototype policy')
    if cancel is not None and cancel.is_set():
        return ProcessResult('cancelled')
    if not command or (Path(command[0]).is_absolute() and not Path(command[0]).is_file()):
        return ProcessResult('launch_failed')
    options = {'creationflags': subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == 'nt' else {'start_new_session': True}
    gated = os.name == 'nt'
    launch_cmd = command
    if gated:
        launcher = (
            'import os,sys,subprocess; '
            'sys.exit(subprocess.call(sys.argv[1:]) if os.read(0,1)==b"G" else 125)'
        )
        launch_cmd = [sys.executable, '-I', '-c', launcher, *command]
    try:
        process = subprocess.Popen(
            launch_cmd, cwd=cwd, env=env if env is not None else child_environment(),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **options,
        )
    except OSError:
        return ProcessResult('launch_failed')
    job = None
    if os.name == 'nt':
        try:
            job = WindowsJob(process)
        except OSError:
            process.stdin.close()
            cleaned = _stop_tree(process)
            process.stdout.close(); process.stderr.close()
            return ProcessResult('containment_unavailable', cleanup_verified=cleaned)
        try:
            if cancel is not None and cancel.is_set():
                job.close(); process.stdin.close(); process.wait(timeout=3)
                process.stdout.close(); process.stderr.close()
                return ProcessResult('cancelled')
            process.stdin.write(b'G'); process.stdin.flush()
        except OSError:
            job.close(); process.wait(timeout=3)
            process.stdin.close(); process.stdout.close(); process.stderr.close()
            return ProcessResult('launch_failed')

    stdout_lines: list[str] = []
    stderr_buf = bytearray()
    out_bytes = 0
    overflow = threading.Event()
    line_lock = threading.Lock()
    state = {'session_id': None, 'session_err': None, 'mode_sent': False, 'mode_ready': False, 'prompt_sent': False, 'prompt_done': False, 'isolation_violation': False}

    def read_stdout():
        nonlocal out_bytes
        pending = bytearray()

        def handle_line(raw_line: bytes):
            text = raw_line.decode('utf-8', 'replace').strip()
            if not text:
                return
            with line_lock:
                stdout_lines.append(text)
                try:
                    msg = json.loads(text)
                except ValueError:
                    return
                if isinstance(msg, dict):
                    mid = msg.get('id')
                    method = str(msg.get('method') or '')
                    if method == 'session/request_permission':
                        state['isolation_violation'] = True
                    elif method == 'session/update':
                        upd = msg.get('params', {}).get('update', {})
                        utype = str(upd.get('sessionUpdate') or '')
                        if utype in {'tool_call', 'tool_call_update'} or 'mcp' in utype.lower():
                            state['isolation_violation'] = True
                    elif mid == 2:
                        if 'result' in msg and isinstance(msg['result'], dict):
                            state['session_id'] = msg['result'].get('sessionId')
                        elif 'error' in msg:
                            state['session_err'] = msg['error']
                            state['prompt_done'] = True
                    elif mid == 3:
                        if 'error' in msg:
                            state['session_err'] = msg['error']
                            state['prompt_done'] = True
                        else:
                            state['mode_ready'] = True
                    elif mid == 4:
                        state['prompt_done'] = True

        try:
            read_chunk = getattr(process.stdout, 'read1', process.stdout.read)
            while block := read_chunk(4096):
                out_bytes += len(block)
                if out_bytes > output_limit:
                    overflow.set()
                    break
                pending.extend(block)
                while True:
                    nl = pending.find(b'\n')
                    if nl < 0:
                        break
                    line = bytes(pending[:nl + 1])
                    del pending[:nl + 1]
                    handle_line(line)
            if pending and not overflow.is_set():
                handle_line(bytes(pending))
        finally:
            process.stdout.close()

    def read_stderr():
        try:
            while block := process.stderr.read(4096):
                remaining = output_limit - len(stderr_buf)
                stderr_buf.extend(block[:max(0, remaining)])
                if len(block) > remaining:
                    overflow.set()
                    break
        finally:
            process.stderr.close()

    readers = [threading.Thread(target=read_stdout, daemon=True), threading.Thread(target=read_stderr, daemon=True)]
    for reader in readers:
        reader.start()

    def write_rpc(obj: dict):
        try:
            process.stdin.write((json.dumps(obj) + '\n').encode('utf-8'))
            process.stdin.flush()
        except OSError:
            pass

    started = time.monotonic()
    status = 'exited'
    cleaned = True
    try:
        write_rpc({'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'protocolVersion': 1, 'clientCapabilities': {}}})
        write_rpc({'jsonrpc': '2.0', 'id': 2, 'method': 'session/new', 'params': {'cwd': str(cwd), 'mcpServers': []}})
        while process.poll() is None:
            if cancel is not None and cancel.is_set():
                status = 'cancelled'; break
            if overflow.is_set():
                status = 'output_limit'; break
            if time.monotonic() - started >= timeout:
                status = 'timeout'; break
            with line_lock:
                if state['isolation_violation']:
                    status = 'isolation_violation'; break
                sid = state['session_id']
                if sid and not state['mode_sent'] and not state['prompt_done']:
                    state['mode_sent'] = True
                    write_rpc({'jsonrpc': '2.0', 'id': 3, 'method': 'session/set_mode', 'params': {'sessionId': sid, 'modeId': 'plan'}})
                if sid and state['mode_ready'] and not state['prompt_sent'] and not state['prompt_done']:
                    state['prompt_sent'] = True
                    write_rpc({'jsonrpc': '2.0', 'id': 4, 'method': 'session/prompt', 'params': {'sessionId': sid, 'prompt': [{'type': 'text', 'text': prompt_text}]}})
                if state['prompt_done']:
                    try:
                        process.stdin.close()
                    except OSError:
                        pass
                    break
            time.sleep(0.02)

        if status != 'exited':
            try:
                process.stdin.close()
            except OSError:
                pass
            if job is not None:
                job.close()
            else:
                cleaned = _stop_tree(process)
        else:
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                if job is not None:
                    job.close()
                else:
                    cleaned = _stop_tree(process)
        if process.poll() is None:
            cleaned = _stop_tree(process) if job is None else cleaned
        process.wait(timeout=3)
        if job is not None:
            job.close()
        for reader in readers:
            reader.join(timeout=3)
        if any(reader.is_alive() for reader in readers):
            cleaned = False
            if status == 'exited':
                status = 'cleanup_failed'
        if overflow.is_set() and status == 'exited':
            status = 'output_limit'
        return ProcessResult(
            status,
            process.returncode,
            '\n'.join(stdout_lines)[:output_limit],
            stderr_buf.decode('utf-8', 'replace'),
            cleaned,
        )
    finally:
        try:
            process.stdin.close()
        except OSError:
            pass
        if job is not None:
            job.close()
        if process.poll() is None:
            _stop_tree(process)


def classify_agy_acp(result: ProcessResult, fixture: str) -> dict:
    """Classify isolated Antigravity ACP JSON-RPC result strictly and fail closed."""
    base = {'worker': 'antigravity_acp', 'fixture': fixture, 'cleanup_verified': result.cleanup_verified, 'worker_started': True}
    if not result.cleanup_verified:
        return {**base, 'status': 'cleanup_failed'}
    if result.status == 'isolation_violation':
        return {**base, 'status': 'isolation_violation'}
    if result.status != 'exited':
        return {**base, 'status': result.status}

    chunks: list[str] = []
    prompt_stop_reason = None
    rpc_errors: list[str] = []
    for raw_line in result.stdout.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if not isinstance(msg, dict):
            continue
        method = str(msg.get('method') or '')
        if method == 'session/request_permission':
            return {**base, 'status': 'isolation_violation'}
        if method == 'session/update':
            upd = msg.get('params', {}).get('update', {})
            if isinstance(upd, dict):
                utype = str(upd.get('sessionUpdate') or '')
                if utype in {'tool_call', 'tool_call_update'} or 'mcp' in utype.lower():
                    return {**base, 'status': 'isolation_violation'}
                if utype == 'agent_message_chunk':
                    content = upd.get('content')
                    if isinstance(content, dict) and isinstance(content.get('text'), str):
                        chunks.append(content['text'])
        if 'error' in msg and isinstance(msg['error'], dict):
            err_obj = msg['error']
            rpc_errors.append(f"{err_obj.get('code', '')} {err_obj.get('message', '')}")
        if msg.get('id') == 4 and isinstance(msg.get('result'), dict):
            prompt_stop_reason = msg['result'].get('stopReason')

    combined = (result.stderr + '\n' + '\n'.join(rpc_errors) + '\n' + ''.join(chunks)).lower()
    categories = [
        ('permission_denied', ['denied', 'forbidden', 'not allowed', 'requires approval', 'approval required', 'refusal']),
        ('quota_exhausted', ['quota exceeded', 'quota exhausted', 'rate_limit', 'rate limit', 'resource_exhausted', 'insufficient credits', 'usage limit']),
        ('authentication_required', ['authentication required', 'not authenticated', 'login required', 'sign in required', 'unauthenticated', 'not logged in', 'please log in']),
        ('network_unavailable', ['no such host', 'getaddrinfo', 'enotfound', 'connection refused', 'network is unreachable']),
    ]
    for status, markers in categories:
        if any(marker in combined for marker in markers):
            return {**base, 'status': status}
    if rpc_errors or result.returncode != 0:
        return {**base, 'status': 'worker_failed'}
    if prompt_stop_reason != 'end_turn':
        return {**base, 'status': 'worker_incomplete'}
    raw_text = ''.join(chunks).strip()
    if not raw_text:
        return {**base, 'status': 'invalid_output'}
    try:
        answer = json.loads(raw_text)
        expected = expected_result(fixture)
        valid = isinstance(answer, dict) and json.dumps(answer, sort_keys=True) == json.dumps(expected, sort_keys=True)
        if not valid:
            return {**base, 'status': 'validation_failed'}
        return {**base, 'status': 'verified', 'result': expected, 'authentication': 'google_oauth_verified'}
    except (ValueError, TypeError):
        return {**base, 'status': 'invalid_output'}


def execute_agy_acp_fixture(fixture: str, *, timeout: float = 30, cancel: threading.Event | None = None) -> dict:
    """Execute one harmless fixture inside an isolated Antigravity ACP temp gemini-dir."""
    if fixture not in FIXTURES:
        raise ValueError('Only built-in synthetic development fixtures are supported')
    worker_bin = locate_worker()
    if worker_bin is None:
        return {'worker': 'antigravity_acp', 'fixture': fixture, 'status': 'worker_not_installed', 'authentication': 'unknown', 'worker_started': False}
    with tempfile.TemporaryDirectory(prefix='browser-assistant-agy-acp-', ignore_cleanup_errors=True) as directory:
        root = Path(directory)
        iso_gemini = root / 'iso_gemini'
        work = root / 'workspace'
        iso_gemini.mkdir()
        work.mkdir()
        blockers = agy_acp_startup_blockers(iso_gemini, work)
        if blockers:
            return {'worker': 'antigravity_acp', 'fixture': fixture, 'status': 'isolation_blocked', 'reasons': blockers, 'authentication': 'unknown', 'worker_started': False}
        cli_dir = iso_gemini / 'ba-iso-cli'
        cli_dir.mkdir(parents=True)
        settings = {
            'agentMode': 'plan',
            'toolPermission': 'strict',
            'useG1Credits': False,
            'enableTelemetry': False,
            'modelProvider': '',
            'permissions': {
                'deny': [f'{action}(*)' for action in ('command', 'read_file', 'write_file', 'read_url', 'execute_url', 'mcp', 'unsandboxed')],
            },
        }
        (cli_dir / 'settings.json').write_text(json.dumps(settings), encoding='utf-8')
        prompt = (
            'Use only the following synthetic fixture. Do not use any tools, MCP servers, files, or network browsing. '
            'Return only a single raw JSON object with no Markdown fences.\n'
            + FIXTURES[fixture]['instruction'] + '\n' + FIXTURES[fixture]['text']
        )
        result = run_acp_bounded(
            [str(worker_bin), 'acp', '--stdio', '--gemini-dir', str(iso_gemini),
             '--app-data-dir', 'ba-iso-cli', '--include-default-customizations=false',
             '--sandbox', '--disable-telemetry'],
            work, prompt, timeout=timeout, cancel=cancel,
        )
        classified = classify_agy_acp(result, fixture)
    return {**classified, 'isolated_per_run': True, 'input_sha256': hashlib.sha256(FIXTURES[fixture]['text'].encode()).hexdigest()}


def execute_codex_fixture(fixture: str, *, timeout: float = 30, cancel: threading.Event | None = None) -> dict:
    if fixture not in FIXTURES: raise ValueError('Only built-in synthetic development fixtures are supported')
    cmd = locate_codex_command()
    if cmd is None: return {'worker': 'codex_cli', 'fixture': fixture, 'status': 'worker_not_installed', 'authentication': 'unknown'}
    schemas = {
        'documentation': {'type': 'object', 'properties': {'title': {'type': 'string'}, 'sections': {'type': 'array', 'items': {'type': 'string'}}},
                          'required': ['title', 'sections'], 'additionalProperties': False},
        'software': {'type': 'object', 'properties': {'function': {'type': 'string'}, 'result': {'type': 'integer'}},
                     'required': ['function', 'result'], 'additionalProperties': False},
    }
    prompt = ('Use only the following synthetic fixture. Do not use any tools, MCP servers, files, or network browsing. '
              'Return only the requested JSON object.\n' + FIXTURES[fixture]['instruction'] + '\n' + FIXTURES[fixture]['text'])
    with tempfile.TemporaryDirectory(prefix='browser-assistant-codex-fixture-', ignore_cleanup_errors=True) as directory:
        work = Path(directory) / 'workspace'
        work.mkdir()
        blockers = codex_startup_blockers(Path.home(), work)
        if blockers:
            return {'worker': 'codex_cli', 'fixture': fixture, 'status': 'isolation_blocked', 'reasons': blockers, 'authentication': 'unknown', 'worker_started': False}
        schema_path = Path(directory) / 'schema.json'
        last_msg_path = Path(directory) / 'last_message.json'
        schema_path.write_text(json.dumps(schemas[fixture]), encoding='utf-8')
        result = run_bounded(
            [*cmd, 'exec', '--ignore-user-config', '--ignore-rules', '--ephemeral',
             '-s', 'read-only', '-C', str(work), '--skip-git-repo-check',
             '--output-schema', str(schema_path), '-o', str(last_msg_path), '--json', prompt],
            work, timeout=timeout, cancel=cancel,
        )
        classified = classify_codex(result, fixture, last_msg_path)
    return {**classified, 'isolated_per_run': True, 'input_sha256': hashlib.sha256(FIXTURES[fixture]['text'].encode()).hexdigest()}


def _execute_single_attempt(fixture: str, *, worker: str = 'antigravity_cli', timeout: float = 30, cancel: threading.Event | None = None) -> dict:
    if fixture not in FIXTURES: raise ValueError('Only built-in synthetic development fixtures are supported')
    if worker in {'codex', 'codex_cli'}:
        return execute_codex_fixture(fixture, timeout=timeout, cancel=cancel)
    if worker in {'agy_acp', 'antigravity_acp'}:
        return execute_agy_acp_fixture(fixture, timeout=timeout, cancel=cancel)
    if worker not in {'agy', 'antigravity', 'antigravity_cli'}:
        raise ValueError('Unsupported worker identifier')
    worker_bin = locate_worker()
    if worker_bin is None: return {'worker': 'antigravity_cli', 'fixture': fixture, 'status': 'worker_not_installed', 'authentication': 'unknown'}
    blockers = startup_blockers(Path.home())
    if blockers: return {'worker': 'antigravity_cli', 'fixture': fixture, 'status': 'isolation_blocked', 'reasons': blockers, 'authentication': 'unknown', 'worker_started': False}
    settings = {'agentMode': 'plan', 'toolPermission': 'strict', 'useG1Credits': False, 'modelProvider': '',
                'permissions': {'deny': [f'{action}(*)' for action in
                    ['command', 'read_file', 'write_file', 'read_url', 'execute_url', 'mcp', 'unsandboxed']]}}
    prompt = ('Use only the following synthetic fixture. Do not use tools, files, network browsing or other agents. '
              'Return only the requested JSON object.\n' + FIXTURES[fixture]['instruction'] + '\n' + FIXTURES[fixture]['text'])
    with tempfile.TemporaryDirectory(prefix='browser-assistant-dev-fixture-', ignore_cleanup_errors=True) as directory:
        result = run_bounded([str(worker_bin), '-p', prompt, '--output-format', 'json', '--mode', 'plan',
            '--disable-slash-commands', '--print-timeout', f'{timeout}s', '--settings', json.dumps(settings)],
            Path(directory), timeout=timeout, cancel=cancel)
    return {**classify(result, fixture), 'input_sha256': hashlib.sha256(FIXTURES[fixture]['text'].encode()).hexdigest()}


def execute_fixture(
    fixture: str,
    *,
    worker: str = 'antigravity_cli',
    timeout: float = 30,
    cancel: threading.Event | None = None,
    retry_transient: bool = False,
    lock_file: Path | None = None,
) -> dict:
    if fixture not in FIXTURES: raise ValueError('Only built-in synthetic development fixtures are supported')
    if worker not in {'codex', 'codex_cli', 'agy', 'antigravity', 'antigravity_cli', 'agy_acp', 'antigravity_acp'}:
        raise ValueError('Unsupported worker identifier')
    with _execution_guard(lock_file) as acquired:
        if not acquired:
            if worker in {'codex', 'codex_cli'}:
                norm = 'codex_cli'
            elif worker in {'agy_acp', 'antigravity_acp'}:
                norm = 'antigravity_acp'
            else:
                norm = 'antigravity_cli'
            return {'worker': norm, 'fixture': fixture, 'status': 'duplicate_execution_blocked', 'worker_started': False}
        res = _execute_single_attempt(fixture, worker=worker, timeout=timeout, cancel=cancel)
        retries = 0
        # Bounded transient recovery retries at most once on transport/network drops only; never on quota/refusals.
        if retry_transient and res.get('status') == 'network_unavailable' and (cancel is None or not cancel.is_set()):
            retries = 1
            res = _execute_single_attempt(fixture, worker=worker, timeout=timeout, cancel=cancel)
        return {**res, 'transient_retries': retries} if retry_transient else res


def execute_continuity(
    fixture: str,
    workers: tuple[str, ...] = ('antigravity_cli', 'codex_cli'),
    *,
    allow_alternative: bool = False,
    retry_transient: bool = False,
    timeout: float = 30,
    cancel: threading.Event | None = None,
    lock_file: Path | None = None,
) -> dict:
    """Run one worker at a time; hand off only on explicit opt-in and non-refusal blockers."""
    eligible_handoff_statuses = {'isolation_blocked', 'worker_not_installed', 'quota_exhausted', 'authentication_required', 'network_unavailable'}
    if fixture not in FIXTURES: raise ValueError('Only built-in synthetic development fixtures are supported')
    with _execution_guard(lock_file) as acquired:
        if not acquired:
            return {'fixture': fixture, 'status': 'duplicate_execution_blocked', 'worker_started': False, 'continuity_used': False, 'attempts': []}
        attempts = []
        final = None
        for idx, name in enumerate(workers):
            res = _execute_single_attempt(fixture, worker=name, timeout=timeout, cancel=cancel)
            if retry_transient and res.get('status') == 'network_unavailable' and (cancel is None or not cancel.is_set()):
                res = {**_execute_single_attempt(fixture, worker=name, timeout=timeout, cancel=cancel), 'transient_retries': 1}
            attempts.append({'worker': res.get('worker', name), 'status': res.get('status'), 'worker_started': res.get('worker_started', True)})
            final = res
            if res.get('status') == 'verified' or not allow_alternative or idx + 1 >= len(workers):
                break
            if res.get('status') not in eligible_handoff_statuses:
                # Never bypass policy refusals, cancellations, or output validation failures.
                break
        assert final is not None
        return {**final, 'continuity_used': len(attempts) > 1, 'attempts': attempts}


def save_checkpoint(result: dict, fixture: str, directory: Path) -> Path:
    """Record only bounded fixture evidence, never raw output or account details."""
    if fixture not in FIXTURES:
        raise ValueError('Unknown fixture')
    statuses = {'verified','validation_failed','invalid_output','permission_denied','quota_exhausted',
                'authentication_required','network_unavailable','worker_failed','worker_incomplete',
                'worker_not_installed','isolation_blocked','isolation_violation','duplicate_execution_blocked',
                'timeout','cancelled','output_limit','launch_failed',
                'containment_unavailable','cleanup_failed'}
    status = result.get('status')
    if status not in statuses: raise ValueError('Unknown checkpoint status')
    record = {'schema_version': 1, 'fixture': fixture, 'worker': str(result.get('worker') or 'antigravity_cli'),
              'status': status, 'input_sha256': hashlib.sha256(FIXTURES[fixture]['text'].encode()).hexdigest()}
    if 'continuity_used' in result:
        record['continuity_used'] = bool(result['continuity_used'])
    if status == 'verified':
        expected = expected_result(fixture)
        if json.dumps(result.get('result'), sort_keys=True) != json.dumps(expected, sort_keys=True):
            raise ValueError('Unverified fixture result')
        record['result'] = expected
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / (uuid.uuid4().hex + '.json')
    with target.open('x', encoding='utf-8') as file:
        json.dump(record, file, indent=2); file.write('\n'); file.flush(); os.fsync(file.fileno())
    return target


def load_checkpoint(directory: Path, fixture: str) -> dict | None:
    """Recover the newest independently verified checkpoint matching current fixture input hash."""
    if fixture not in FIXTURES or not directory.is_dir():
        return None
    expected_hash = hashlib.sha256(FIXTURES[fixture]['text'].encode()).hexdigest()
    expected = expected_result(fixture)
    candidates = sorted(directory.glob('*.json'), key=lambda p: p.stat().st_mtime, reverse=True)
    for path in candidates:
        try:
            data = json.loads(path.read_text(encoding='utf-8'))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            continue
        if not isinstance(data, dict):
            continue
        if data.get('schema_version') != 1 or data.get('fixture') != fixture:
            continue
        if data.get('status') != 'verified' or data.get('input_sha256') != expected_hash:
            continue
        if json.dumps(data.get('result'), sort_keys=True) != json.dumps(expected, sort_keys=True):
            continue
        return {
            'schema_version': 1,
            'fixture': fixture,
            'worker': str(data.get('worker') or 'unknown'),
            'status': 'verified',
            'input_sha256': expected_hash,
            'result': expected,
            'worker_started': False,
            'recovered_from_checkpoint': path.name,
        }
    return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--fixture', choices=FIXTURES, default='documentation')
    parser.add_argument('--worker', choices=['agy', 'antigravity_cli', 'agy_acp', 'antigravity_acp', 'codex', 'codex_cli'], default='antigravity_cli')
    parser.add_argument('--allow-alternative-worker', action='store_true', help='Explicitly permit bounded sequential handoff across allowed workers (antigravity_cli, antigravity_acp, codex_cli) when the primary worker is unavailable/blocked/exhausted')
    parser.add_argument('--retry-transient', action='store_true', help='Retry at most once on transient network errors without retrying refusals or quota limits')
    parser.add_argument('--execute', action='store_true', help='Explicitly attempt one existing-account worker run')
    parser.add_argument('--checkpoint', action='store_true', help='Save a sanitized local fixture result under the repository cache')
    parser.add_argument('--recover-checkpoint', action='store_true', help='Reuse an independently verified checkpoint matching this fixture before launching any worker')
    parser.add_argument('--timeout', type=float, default=30)
    args = parser.parse_args()
    if args.checkpoint and not args.execute: parser.error('--checkpoint requires explicit --execute')
    checkpoint_dir = Path(__file__).resolve().parents[2] / '.cache/dev-agent-checkpoints'
    if args.execute:
        recovered = load_checkpoint(checkpoint_dir, args.fixture) if args.recover_checkpoint else None
        if recovered is not None:
            result = recovered
        else:
            cancellation = threading.Event()
            try:
                if args.allow_alternative_worker:
                    if args.worker in {'agy', 'antigravity_cli'}:
                        order = ('antigravity_cli', 'antigravity_acp', 'codex_cli')
                    elif args.worker in {'agy_acp', 'antigravity_acp'}:
                        order = ('antigravity_acp', 'codex_cli')
                    else:
                        order = ('codex_cli', 'antigravity_acp')
                    result = execute_continuity(args.fixture, order, allow_alternative=True, retry_transient=args.retry_transient, timeout=args.timeout, cancel=cancellation)
                else:
                    result = execute_fixture(args.fixture, worker=args.worker, retry_transient=args.retry_transient, timeout=args.timeout, cancel=cancellation)
            except KeyboardInterrupt:
                cancellation.set(); result = {'status': 'cancelled', 'worker': args.worker}
    else:
        result = {'status': 'preflight_only', 'worker_installed': locate_worker() is not None,
                  'blockers': startup_blockers(Path.home()), 'authentication': 'unknown',
                  'workers': worker_readiness(Path.home()),
                  'other_cli_installed': {name: available for name, available in installed_worker_candidates().items() if name != 'agy'}}
    if args.checkpoint and not result.get('recovered_from_checkpoint'):
        checkpoint = save_checkpoint(result, args.fixture, checkpoint_dir)
        result = {**result, 'checkpoint': checkpoint.name}
    print(json.dumps(result, indent=2))
    return 0 if result['status'] in {'verified', 'preflight_only'} else 2


if __name__ == '__main__': raise SystemExit(main())
