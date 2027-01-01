"""Secure, default-disabled optional stdio MCP client adapter for OmniMind Brain.

Keeps Browser Assistant's local SQLite database authoritative for task state,
approvals, cancellation, verification, and grants. OmniMind is used strictly as
an optional, read-only-by-default long-term knowledge and checkpoint context layer.
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import queue
import threading
from dataclasses import dataclass
import hashlib
import json
import math
import os
import posixpath
from pathlib import Path
import re
import subprocess
import sys
import time
from typing import Any

from agentic_memory import contains_prompt_injection, sanitize_memory_text
from local_security import configured_secrets, env_flag, redact, sanitize_data


ALLOWED_OMNIMIND_TOOLS = frozenset({
    "brain_health",
    "brain_context",
    "brain_search",
    "brain_read",
    "brain_tasks",
    "brain_capture",
    "brain_task",
})
READ_ONLY_OMNIMIND_TOOLS = frozenset({
    "brain_health",
    "brain_context",
    "brain_search",
    "brain_read",
    "brain_tasks",
})
OMNIMIND_PROTOCOL_VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26")
MAX_STDIO_LINE_BYTES = 2 * 1024 * 1024
_SHELL_META_RE = re.compile(r"[|;&><$`\r\n]")
_STOPWORDS = frozenset({
    "the", "and", "for", "with", "this", "that", "from", "into", "in", "on", "to",
    "of", "by", "at", "as", "is", "be", "or", "an", "page", "site", "inspect",
    "summarize", "summary", "check", "authorized",
})


class OmniMindError(RuntimeError):
    """Base error for optional OmniMind MCP integration failures."""


class OmniMindConfigurationError(OmniMindError):
    """Raised when OmniMind configuration paths or binaries fail validation."""


class OmniMindPermissionError(OmniMindError):
    """Raised when an operation violates read-only, tool-allowlist, or privacy policy."""


class OmniMindToolError(OmniMindError):
    """Raised for non-fatal MCP tool errors (`isError: true`) without killing the bridge."""


class OmniMindUnavailableError(OmniMindError):
    """Raised cleanly when OmniMind cannot start, times out, or returns protocol errors."""


@dataclass(frozen=True)
class OmniMindConfig:
    enabled: bool
    node_path: str
    bridge_path: str
    vault_path: str
    read_only: bool
    allow_cloud_context: bool
    allow_mcp_principal_access: bool
    timeout_seconds: float
    max_context_chars: int


def is_hosted_backend_env() -> bool:
    """Detect hosted PaaS environment where local laptop stdio vault processes cannot be reached directly."""
    return bool(
        os.getenv("RENDER_EXTERNAL_HOSTNAME", "").strip()
        or os.getenv("KOYEB_PUBLIC_DOMAIN", "").strip()
    )


def _validate_clean_path_string(raw: str, *, label: str) -> Path:
    val = (raw or "").strip().strip('"').strip("'")
    if not val or _SHELL_META_RE.search(val):
        raise OmniMindConfigurationError(f"Invalid {label} path.")
    if ".." in Path(val).parts:
        raise OmniMindConfigurationError(f"{label} path cannot contain parent traversal segments.")
    p = Path(val)
    if not p.is_absolute():
        raise OmniMindConfigurationError(f"{label} must be an explicit absolute path.")
    return p


def load_omnimind_config(*, require_valid: bool = False) -> OmniMindConfig:
    """Load and deterministically validate OmniMind integration configuration from env."""
    enabled = env_flag("OMNIMIND_ENABLED", False)
    read_only = env_flag("OMNIMIND_READ_ONLY", True)
    allow_cloud = env_flag("OMNIMIND_ALLOW_CLOUD_CONTEXT", False)
    allow_mcp = env_flag("OMNIMIND_ALLOW_MCP_PRINCIPAL_ACCESS", False)
    try:
        timeout = float((os.getenv("OMNIMIND_TIMEOUT_SECONDS", "10") or "10").strip())
    except ValueError:
        timeout = 10.0
    if not math.isfinite(timeout):
        timeout = 10.0
    timeout = max(2.0, min(60.0, timeout))
    try:
        max_chars = int((os.getenv("OMNIMIND_MAX_CONTEXT_CHARS", "6000") or "6000").strip())
    except ValueError:
        max_chars = 6000
    max_chars = max(500, min(16000, max_chars))

    raw_node = os.getenv("OMNIMIND_NODE_PATH", "").strip()
    raw_bridge = os.getenv("OMNIMIND_BRIDGE_PATH", "").strip()
    raw_vault = os.getenv("OMNIMIND_VAULT", "").strip()

    if not enabled and not require_valid:
        return OmniMindConfig(
            enabled=False,
            node_path=raw_node,
            bridge_path=raw_bridge,
            vault_path=raw_vault,
            read_only=read_only,
            allow_cloud_context=allow_cloud,
            allow_mcp_principal_access=allow_mcp,
            timeout_seconds=timeout,
            max_context_chars=max_chars,
        )

    node_p = _validate_clean_path_string(raw_node, label="OMNIMIND_NODE_PATH")
    if not node_p.is_file() or node_p.name.lower() not in {"node.exe", "node"}:
        raise OmniMindConfigurationError("OMNIMIND_NODE_PATH must point to an existing Node.js executable.")

    bridge_p = _validate_clean_path_string(raw_bridge, label="OMNIMIND_BRIDGE_PATH")
    if not bridge_p.is_file() or bridge_p.name.lower() != "server.mjs":
        raise OmniMindConfigurationError("OMNIMIND_BRIDGE_PATH must point to an existing OmniMind packages/bridge/server.mjs file.")

    vault_p = _validate_clean_path_string(raw_vault, label="OMNIMIND_VAULT")
    if not vault_p.is_dir():
        raise OmniMindConfigurationError("OMNIMIND_VAULT must point to an existing OmniMind vault directory.")
    if (vault_p / (".master" + "mind")).exists():
        raise OmniMindConfigurationError("Legacy pre-migration OmniMind vault database detected; refusing automatic migration.")

    return OmniMindConfig(
        enabled=enabled,
        node_path=str(node_p.resolve()),
        bridge_path=str(bridge_p.resolve()),
        vault_path=str(vault_p.resolve()),
        read_only=read_only,
        allow_cloud_context=allow_cloud,
        allow_mcp_principal_access=allow_mcp,
        timeout_seconds=timeout,
        max_context_chars=max_chars,
    )


def _minimal_subprocess_env(vault_path: str) -> dict[str, str]:
    """Pass only minimal OS/runtime environment + OMNIMIND_VAULT; never pass Browser Assistant secrets."""
    allowed_keys = (
        "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP",
        "USERPROFILE", "HOME", "HOMEDRIVE", "HOMEPATH", "LANG", "LC_ALL",
    )
    env: dict[str, str] = {}
    for k in allowed_keys:
        val = os.getenv(k)
        if val:
            env[k] = val
    env["OMNIMIND_VAULT"] = vault_path
    return env


def _is_mutating_call(tool_name: str, arguments: dict[str, Any]) -> bool:
    if tool_name == "brain_capture":
        return True
    if tool_name == "brain_task":
        action = str((arguments or {}).get("action") or "").strip().lower()
        return action != "get"
    return False


def _sanitize_query_terms(text: str, *, max_terms: int = 8) -> str:
    tokens = [
        tok for tok in re.findall(r"[a-zA-Z0-9_-]{2,}", str(text or ""))
        if tok.lower() not in _STOPWORDS
    ]
    deduped = list(dict.fromkeys(tokens))[:max_terms]
    return " ".join(deduped) if deduped else sanitize_memory_text(text, max_len=80)


class OmniMindStdioClient:
    """Bounded async MCP stdio client communicating cleanly with OmniMind server.mjs."""

    def __init__(
        self,
        config: OmniMindConfig | None = None,
        *,
        cooldown_seconds: float = 15.0,
    ):
        self._explicit_config = config
        self._cooldown_seconds = max(0.0, float(cooldown_seconds))
        self._cooldown_until = 0.0
        self._last_error = ""
        # Ordinary binary pipes are independent of the caller's event loop.
        # FastAPI TestClient portals and sync/async entrypoints can change loops.
        self._proc: subprocess.Popen | None = None
        self._io_lock = threading.Lock()
        self._pipe_stop: threading.Event | None = None
        self._frames: queue.Queue | None = None
        self._readers: list[threading.Thread] = []
        self._connected_config: OmniMindConfig | None = None
        self._req_seq = 0
        self._discovered_tools: dict[str, dict[str, Any]] = {}
        self._initialized = False
        self._protocol_version = ""

    def current_config(self, *, require_valid: bool = False) -> OmniMindConfig:
        if self._explicit_config is not None:
            return self._explicit_config
        return load_omnimind_config(require_valid=require_valid)

    @asynccontextmanager
    async def _locked(self):
        # No blocking lock acquisition on an asyncio loop and no abandoned
        # acquisition in a cancelled executor future.
        while not self._io_lock.acquire(blocking=False):
            await asyncio.sleep(0.01)
        try:
            yield
        finally:
            self._io_lock.release()

    def status_snapshot(self) -> dict[str, Any]:
        try:
            cfg = self.current_config(require_valid=False)
        except OmniMindConfigurationError as exc:
            return {
                "enabled": env_flag("OMNIMIND_ENABLED", False),
                "configured": False,
                "connected": False,
                "read_only": env_flag("OMNIMIND_READ_ONLY", True),
                "error": redact(str(exc), configured_secrets()),
            }
        running = bool(self._proc is not None and self._proc.poll() is None and self._initialized)
        return {
            "enabled": cfg.enabled,
            "configured": bool(cfg.node_path and cfg.bridge_path and cfg.vault_path),
            "connected": running,
            "read_only": cfg.read_only,
            "allow_cloud_context": cfg.allow_cloud_context,
            "protocol_version": self._protocol_version,
            "tools_count": len(self._discovered_tools),
            "hosted_backend_detected": is_hosted_backend_env(),
            "cooldown_active": time.monotonic() < self._cooldown_until,
            "last_error": redact(self._last_error, configured_secrets()),
        }

    @staticmethod
    def _reap_proc_sync(
        proc: subprocess.Popen,
        stop: threading.Event | None,
        readers: list[threading.Thread],
    ) -> None:
        if stop is not None:
            stop.set()
        # Stop before closing pipe objects: a reader/writer may be blocked in
        # an OS call. Reap on the same ordinary Popen regardless of event loop.
        if proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=2)
            except (subprocess.TimeoutExpired, OSError):
                if proc.poll() is None:
                    proc.kill()
                try:
                    proc.wait(timeout=2)
                except (subprocess.TimeoutExpired, OSError):
                    pass
        for reader in readers:
            reader.join(timeout=2)
        for pipe in (proc.stdin, proc.stdout, proc.stderr):
            if pipe is not None:
                try:
                    pipe.close()
                except (OSError, ValueError):
                    pass

    async def _terminate_proc(self) -> None:
        proc = self._proc
        stop, readers = self._pipe_stop, self._readers
        self._proc = None
        self._pipe_stop = None
        self._frames = None
        self._readers = []
        self._connected_config = None
        self._initialized = False
        self._discovered_tools = {}
        self._protocol_version = ""
        if proc is None:
            return
        try:
            await asyncio.to_thread(self._reap_proc_sync, proc, stop, readers)
        except BaseException:
            self._reap_proc_sync(proc, stop, readers)
            raise

    async def aclose(self) -> None:
        """Terminate and reap the owned stdio server on any caller loop."""
        async with self._locked():
            await self._terminate_proc()

    async def _send_json_line(self, payload: dict[str, Any]) -> None:
        proc = self._proc
        if proc is None or proc.stdin is None or proc.poll() is not None:
            raise OmniMindUnavailableError("OmniMind stdio process is not running.")
        encoded = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
        if len(encoded) > MAX_STDIO_LINE_BYTES:
            raise OmniMindUnavailableError("OmniMind request exceeded maximum buffer limit.")
        def send():
            proc.stdin.write(encoded)
            proc.stdin.flush()
        try:
            await asyncio.wait_for(asyncio.to_thread(send), timeout=self._connected_config.timeout_seconds)
        except (OSError, ValueError, asyncio.TimeoutError) as exc:
            raise OmniMindUnavailableError("OmniMind stdio send failed or timed out.") from exc

    async def _read_rpc_response(self, expected_id: int, timeout: float) -> dict[str, Any]:
        proc, frames = self._proc, self._frames
        if proc is None or frames is None:
            raise OmniMindUnavailableError("OmniMind stdout stream unavailable.")
        deadline = time.monotonic() + timeout
        while True:
            if time.monotonic() >= deadline:
                raise OmniMindUnavailableError("Timed out waiting for OmniMind stdio response.")
            try:
                line_bytes = frames.get_nowait()
            except queue.Empty:
                await asyncio.sleep(0.01)
                continue
            if not line_bytes:
                raise OmniMindUnavailableError("OmniMind stdio server exited unexpectedly.")
            if len(line_bytes) > MAX_STDIO_LINE_BYTES:
                raise OmniMindUnavailableError("OmniMind stdio response exceeded maximum buffer limit.")
            line = line_bytes.decode("utf-8", "replace").strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError as exc:
                raise OmniMindUnavailableError("Malformed JSON-RPC frame received from OmniMind.") from exc
            if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0":
                raise OmniMindUnavailableError("Invalid JSON-RPC header received from OmniMind.")
            # Skip server notifications cleanly while waiting for matching request id
            if "id" not in msg:
                continue
            if msg.get("id") != expected_id:
                raise OmniMindUnavailableError("Mismatched JSON-RPC response id from OmniMind.")
            if "error" in msg and msg["error"] is not None:
                err_obj = msg["error"]
                err_msg = err_obj.get("message") if isinstance(err_obj, dict) else str(err_obj)
                raise OmniMindUnavailableError(
                    sanitize_memory_text(f"OmniMind RPC error: {err_msg}", max_len=300)
                )
            result = msg.get("result")
            if not isinstance(result, dict):
                raise OmniMindUnavailableError("OmniMind JSON-RPC result must be an object.")
            return result

    async def _ensure_connected_locked(self, cfg: OmniMindConfig) -> None:
        now = time.monotonic()
        running = self._proc is not None and self._proc.poll() is None and self._connected_config == cfg
        if running and self._initialized:
            return
        if self._proc is not None:
            await self._terminate_proc()
        if now < self._cooldown_until:
            raise OmniMindUnavailableError(
                self._last_error or "OmniMind integration is temporarily in cooldown after an earlier failure."
            )

        kwargs: dict[str, Any] = {
            "stdin": subprocess.PIPE,
            "stdout": subprocess.PIPE,
            "stderr": subprocess.PIPE,
            "cwd": str(Path(cfg.bridge_path).parent),
            "env": _minimal_subprocess_env(cfg.vault_path),

        }
        if sys.platform == "win32":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)

        try:
            command = [cfg.node_path, cfg.bridge_path]
            # Reuse the installed v1 bridge, with a process-local Windows
            # atomic no-replace fallback. Synthetic fault bridges stay intact.
            bridge_dir = Path(cfg.bridge_path).parent
            if (cfg.read_only or sys.platform == "win32") and (bridge_dir / "brain.mjs").is_file() and (bridge_dir / "package.json").is_file():
                command = [cfg.node_path, str(Path(__file__).with_name("omnimind_windows_bridge.mjs")),
                           cfg.bridge_path, sys.executable, str(Path(__file__).with_name("omnimind_atomic_move.py")),
                           "read-only" if cfg.read_only else "read-write"]
            self._proc = subprocess.Popen(command, **kwargs)
            self._connected_config = cfg
            frames = self._frames = queue.Queue(maxsize=8)
            stop = self._pipe_stop = threading.Event()
            proc = self._proc
            def read_stdout():
                try:
                    while not stop.is_set():
                        line = proc.stdout.readline(MAX_STDIO_LINE_BYTES + 1)
                        while not stop.is_set():
                            try:
                                frames.put(line, timeout=0.05)
                                break
                            except queue.Full:
                                continue
                        if not line or len(line) > MAX_STDIO_LINE_BYTES:
                            break
                except (OSError, ValueError):
                    if not stop.is_set():
                        try: frames.put_nowait(b"")
                        except queue.Full: pass
            def drain_stderr():
                # Never retain or expose arbitrary bridge stderr (private paths).
                try:
                    while not stop.is_set() and proc.stderr.read(4096):
                        pass
                except (OSError, ValueError):
                    pass
            self._readers = [threading.Thread(target=fn, daemon=True, name="omnimind-pipe")
                             for fn in (read_stdout, drain_stderr)]
            for reader in self._readers:
                reader.start()
            self._req_seq = 1
            await self._send_json_line({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": OMNIMIND_PROTOCOL_VERSIONS[0],
                    "capabilities": {},
                    "clientInfo": {"name": "browser-assistant", "version": "3.8.4"},
                },
            })
            init_res = await self._read_rpc_response(1, cfg.timeout_seconds)
            proto = str(init_res.get("protocolVersion") or "").strip()
            server_name = str((init_res.get("serverInfo") or {}).get("name") or "").strip()
            if server_name and server_name != "omnimind":
                raise OmniMindUnavailableError(f"Unexpected MCP server identity: {server_name}")
            if not proto:
                raise OmniMindUnavailableError("OmniMind initialize omitted protocolVersion.")

            await self._send_json_line({
                "jsonrpc": "2.0",
                "method": "notifications/initialized",
            })

            self._req_seq = 2
            await self._send_json_line({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/list",
                "params": {},
            })
            tools_res = await self._read_rpc_response(2, cfg.timeout_seconds)
            raw_tools = tools_res.get("tools")
            if not isinstance(raw_tools, list):
                raise OmniMindUnavailableError("OmniMind tools/list returned invalid schema.")
            discovered: dict[str, dict[str, Any]] = {}
            for entry in raw_tools:
                if not isinstance(entry, dict):
                    continue
                tname = str(entry.get("name") or "").strip()
                if tname in ALLOWED_OMNIMIND_TOOLS:
                    discovered[tname] = entry
            if not discovered:
                raise OmniMindUnavailableError("OmniMind exposed zero allowlisted tools.")
            self._discovered_tools = discovered
            self._protocol_version = proto
            self._initialized = True
            self._last_error = ""
            self._cooldown_until = 0.0
        except asyncio.CancelledError:
            await self._terminate_proc()
            raise
        except Exception as exc:
            self._last_error = redact(str(exc), configured_secrets())[:300]
            self._cooldown_until = time.monotonic() + self._cooldown_seconds
            await self._terminate_proc()
            if isinstance(exc, OmniMindError):
                raise
            raise OmniMindUnavailableError(f"Failed to start OmniMind stdio server: {self._last_error}") from exc

    async def initialize(self) -> dict[str, Any]:
        """Connect cleanly, initialize MCP session, and discover allowlisted tools."""
        cfg = self.current_config(require_valid=True)
        if not cfg.enabled:
            raise OmniMindPermissionError("OmniMind integration is disabled (OMNIMIND_ENABLED=false).")
        async with self._locked():
            await self._ensure_connected_locked(cfg)
            return {
                "connected": True,
                "protocol_version": self._protocol_version,
                "tools": sorted(self._discovered_tools.keys()),
                "read_only": cfg.read_only,
                "vault_path": cfg.vault_path,
            }

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any] | None = None,
        *,
        allow_write: bool = False,
    ) -> dict[str, Any]:
        """Invoke an allowlisted OmniMind MCP tool safely with bounded timeout and redaction."""
        cfg = self.current_config(require_valid=True)
        if not cfg.enabled:
            raise OmniMindPermissionError("OmniMind integration is disabled (OMNIMIND_ENABLED=false).")
        if tool_name not in ALLOWED_OMNIMIND_TOOLS:
            raise OmniMindPermissionError(f"OmniMind tool '{tool_name}' is not allowlisted.")
        args = dict(arguments or {})
        if _is_mutating_call(tool_name, args):
            if cfg.read_only or not allow_write:
                raise OmniMindPermissionError(
                    "OmniMind is in read-only mode or missing explicit user authorization for persistent writes."
                )

        async with self._locked():
            attempts = 2 if not _is_mutating_call(tool_name, args) else 1
            for attempt in range(attempts):
                try:
                    await self._ensure_connected_locked(cfg)
                    if tool_name not in self._discovered_tools:
                        raise OmniMindPermissionError(f"OmniMind tool '{tool_name}' was not advertised during tools/list.")
                    self._req_seq += 1
                    req_id = self._req_seq
                    await self._send_json_line({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "method": "tools/call",
                        "params": {"name": tool_name, "arguments": args},
                    })
                    res = await self._read_rpc_response(req_id, cfg.timeout_seconds)
                    is_err = bool(res.get("isError"))
                    content_items = res.get("content")
                    if not isinstance(content_items, list) or not content_items:
                        raise OmniMindUnavailableError("OmniMind tool returned empty content list.")
                    text_parts = [
                        str(item.get("text") or "")
                        for item in content_items
                        if isinstance(item, dict) and item.get("type") == "text"
                    ]
                    joined = "\n".join(text_parts)
                    if is_err:
                        raise OmniMindToolError(
                            sanitize_memory_text(joined or "OmniMind tool failed.", max_len=300)
                        )
                    if not joined.strip():
                        raise OmniMindUnavailableError("OmniMind tool returned empty text payload.")
                    try:
                        parsed = json.loads(joined)
                    except json.JSONDecodeError as exc:
                        raise OmniMindUnavailableError("OmniMind tool returned non-JSON response payload.") from exc
                    if not isinstance(parsed, dict):
                        raise OmniMindUnavailableError("OmniMind tool payload must be a JSON object.")
                    return sanitize_data(parsed, configured_secrets())
                except asyncio.CancelledError:
                    await self._terminate_proc()
                    raise
                except (OmniMindPermissionError, OmniMindToolError):
                    raise
                except OmniMindUnavailableError as exc:
                    self._last_error = redact(str(exc), configured_secrets())[:300]
                    await self._terminate_proc()
                    if attempt + 1 < attempts and "exited unexpectedly" in str(exc).lower():
                        # Only retry once without tripping long cooldown if an already-connected pipe closed transiently
                        continue
                    self._cooldown_until = time.monotonic() + self._cooldown_seconds
                    raise

    async def health_check(self) -> dict[str, Any]:
        """Run OmniMind brain_health and verify vault availability cleanly."""
        info = await self.initialize()
        health = await self.call_tool("brain_health", {})
        return {
            "status": "ok",
            "protocol_version": info["protocol_version"],
            "tools": info["tools"],
            "read_only": info["read_only"],
            "vault_notes": int(health.get("notes") or 0),
            "vault_tasks": int(health.get("tasks") or 0),
            "database": health.get("database") or [],
            "version": str(health.get("version") or ""),
        }

    async def retrieve_advisory_context(
        self,
        *,
        goal: str,
        origin: str,
        allow_cloud: bool,
        project_id: str | None = None,
    ) -> dict[str, Any]:
        """Retrieve bounded, sanitized, non-private advisory context relevant to the user goal."""
        cfg = self.current_config(require_valid=True)
        if not cfg.enabled:
            return {"used": False, "items": [], "reason": "disabled", "latency_ms": 0.0}
        if allow_cloud and not cfg.allow_cloud_context:
            return {
                "used": False,
                "items": [],
                "reason": "omnimind_cloud_context_disabled",
                "privacy_filtered": 1,
                "latency_ms": 0.0,
            }

        started = time.monotonic()
        query_terms = _sanitize_query_terms(goal)
        search_args: dict[str, Any] = {"query": query_terms, "limit": 5}
        if project_id:
            search_args["scope"] = "Projects"
        search_res = await self.call_tool("brain_search", search_args)
        results = search_res.get("results") if isinstance(search_res.get("results"), list) else []

        items: list[dict[str, Any]] = []
        used_chars = 0
        budget = cfg.max_context_chars
        read_reads = 0

        for hit in results:
            if not isinstance(hit, dict) or len(items) >= 3:
                break
            rel_path = str(hit.get("path") or "").strip()
            rel_norm = posixpath.normpath(rel_path.replace("\\", "/")).lstrip("/").lower()
            # Protect private profile/identity notes (case/separator/./ normalized) from unsolicited retrieval into browser tasks
            if not rel_norm or rel_norm in {".", "..", "me"} or rel_norm.startswith(("me/", "../")):
                continue
            raw_snippet = str(hit.get("snippet") or "")
            if read_reads < 2 and len(raw_snippet) < 400:
                try:
                    note = await self.call_tool("brain_read", {"path": rel_path, "offset": 0, "limit": 2000})
                    raw_snippet = str(note.get("content") or raw_snippet)
                    read_reads += 1
                except OmniMindError:
                    pass
            body_snippet = re.sub(r"\A---\s*\r?\n.*?\r?\n---\s*(?:\r?\n|$)", "", raw_snippet, count=1, flags=re.S)
            cleaned = sanitize_memory_text(body_snippet, max_len=1400)
            if not cleaned:
                continue
            entry = {
                "experience_id": f"omnimind:{rel_path}",
                "origin": origin,
                "goal_intent": "omnimind_knowledge",
                "summary": f"[{rel_path}] {cleaned}",
                "verified_steps": [],
                "source": "omnimind",
                "advisory_only": True,
                "injection_detected": contains_prompt_injection(raw_snippet),
            }
            entry_len = len(entry["summary"])
            if items and used_chars + entry_len > budget:
                break
            items.append(entry)
            used_chars += entry_len

        return {
            "used": bool(items),
            "items": items,
            "reason": "ok" if items else "no_relevant_notes",
            "query": query_terms,
            "latency_ms": round((time.monotonic() - started) * 1000.0, 2),
        }

    async def capture_verified_experience(
        self,
        *,
        task: dict[str, Any],
        summary: str,
        verified_steps: list[dict[str, Any]],
        explicit_user_authorization: bool,
        session_id: str,
        project_id: str | None = None,
    ) -> dict[str, Any]:
        """Store an explicitly user-authorized verified experience summary into OmniMind with dedup."""
        cfg = self.current_config(require_valid=True)
        if not cfg.enabled:
            raise OmniMindPermissionError("OmniMind integration is disabled.")
        if cfg.read_only or not explicit_user_authorization:
            raise OmniMindPermissionError("Explicit user authorization and OMNIMIND_READ_ONLY=false are required to write to OmniMind.")
        if task.get("state") != "COMPLETED":
            raise OmniMindPermissionError("Only COMPLETED tasks can be promoted to OmniMind memory.")
        plan_steps = (task.get("plan") or {}).get("steps") or []
        if any(
            isinstance(s, dict) and (s.get("requires_vision") or s.get("risk_tier") == "EXTERNAL_OR_SUBMIT")
            for s in plan_steps
        ):
            raise OmniMindPermissionError("Sensitive, credential, submission, or vision tasks cannot be stored in OmniMind.")
        step_records = [row for row in (task.get("steps") or []) if row.get("status") == "COMPLETED"]
        if len(step_records) < len(plan_steps) or any(row.get("postcondition_status") != "VERIFIED" for row in step_records):
            raise OmniMindPermissionError("All task steps must be independently verified before saving to OmniMind.")

        clean_goal = sanitize_memory_text(task.get("goal") or "", max_len=140)
        clean_summary = sanitize_memory_text(summary, max_len=1200)
        if not clean_summary:
            raise OmniMindPermissionError("Experience summary cannot be empty.")

        fp = hashlib.sha256(
            json.dumps(
                {
                    "origin": task.get("origin"),
                    "goal": " ".join(clean_goal.lower().split()),
                    "summary": clean_summary,
                },
                sort_keys=True,
                ensure_ascii=False,
            ).encode("utf-8")
        ).hexdigest()
        marker = f"experience_fingerprint: {fp[:24]}"

        existing = await self.call_tool("brain_search", {"query": fp[:24], "limit": 3})
        for hit in existing.get("results") or []:
            if isinstance(hit, dict) and fp[:24] in str(hit.get("snippet") or ""):
                return {
                    "saved": True,
                    "deduplicated": True,
                    "path": hit.get("path"),
                    "fingerprint": fp[:24],
                }

        step_lines = "\n".join(
            f"- {sanitize_memory_text(s.get('action'), max_len=24)}: "
            f"{sanitize_memory_text(s.get('description'), max_len=140)} "
            f"(postcondition: {sanitize_memory_text(s.get('expected_postcondition'), max_len=140)})"
            for s in verified_steps[:12]
        )
        note_body = (
            f"## Verified Browser Assistant Experience\n\n"
            f"- Origin: {sanitize_memory_text(task.get('origin'), max_len=160)}\n"
            f"- Task ID: `{task.get('id')}`\n"
            f"- Recorded At: {task.get('updated_at')}\n"
            f"- {marker}\n\n"
            f"### Summary\n{clean_summary}\n\n"
            f"### Verified Workflow Pattern\n{step_lines}\n"
        )
        capture_args: dict[str, Any] = {
            "category": "lesson",
            "title": f"Browser Assistant - {clean_goal[:90]}",
            "content": note_body,
            "agent": "browser-assistant",
            "session_id": sanitize_memory_text(session_id, max_len=120) or "extension-session",
            "request_id": f"ba-exp-{fp[:24]}",
            "sources": [sanitize_memory_text(task.get("origin"), max_len=160)],
        }
        if project_id:
            capture_args["project_id"] = sanitize_memory_text(project_id, max_len=100)
        captured = await self.call_tool("brain_capture", capture_args, allow_write=True)
        read_back = await self.call_tool("brain_read", {"path": captured["path"], "limit": 1500})
        return {
            "saved": True,
            "deduplicated": False,
            "path": captured["path"],
            "sha256": read_back.get("sha256") or captured.get("sha256"),
            "fingerprint": fp[:24],
        }

    async def checkpoint_task_context(
        self,
        *,
        task: dict[str, Any],
        summary: str,
        next_steps: list[str],
        explicit_user_authorization: bool,
        session_id: str,
        project_id: str = "browser-assistant",
        omnimind_task_id: str | None = None,
        expected_revision: int | None = None,
    ) -> dict[str, Any]:
        """Create or update an optional OmniMind task checkpoint (never confers browser approval)."""
        cfg = self.current_config(require_valid=True)
        if not cfg.enabled:
            raise OmniMindPermissionError("OmniMind integration is disabled.")
        if cfg.read_only or not explicit_user_authorization:
            raise OmniMindPermissionError("Explicit user authorization and OMNIMIND_READ_ONLY=false are required.")
        clean_agent = "browser-assistant"
        clean_session = sanitize_memory_text(session_id, max_len=120) or "extension-session"
        clean_summary = sanitize_memory_text(summary, max_len=1200)
        clean_next = [sanitize_memory_text(x, max_len=160) for x in (next_steps or []) if str(x).strip()][:10]
        if not omnimind_task_id:
            created = await self.call_tool(
                "brain_task",
                {
                    "action": "create",
                    "agent": clean_agent,
                    "session_id": clean_session,
                    "request_id": f"ba-chk-create-{task.get('id')}-{task.get('revision')}",
                    "title": f"Task Checkpoint - {sanitize_memory_text(task.get('goal'), max_len=100)}",
                    "project_id": sanitize_memory_text(project_id, max_len=100) or "browser-assistant",
                    "objective": sanitize_memory_text(task.get("goal"), max_len=400),
                    "acceptance": ["Fresh Chrome extension UI approval verified before any resumed browser step."],
                },
                allow_write=True,
            )
            claimed = await self.call_tool(
                "brain_task",
                {
                    "action": "claim",
                    "task_id": created["id"],
                    "expected_revision": created["revision"],
                    "agent": clean_agent,
                    "session_id": clean_session,
                    "request_id": f"ba-chk-claim-{task.get('id')}-{task.get('revision')}",
                },
                allow_write=True,
            )
            checkpointed = await self.call_tool(
                "brain_task",
                {
                    "action": "checkpoint",
                    "task_id": claimed["id"],
                    "expected_revision": claimed["revision"],
                    "agent": clean_agent,
                    "session_id": clean_session,
                    "request_id": f"ba-chk-save-{task.get('id')}-{task.get('revision')}",
                    "status": "blocked" if task.get("state") == "PAUSED" else "in_progress",
                    "summary": clean_summary,
                    "next_steps": clean_next,
                    "artifacts": [f"browser-assistant-task:{task.get('id')}"],
                },
                allow_write=True,
            )
            return checkpointed
        if expected_revision is None:
            raise ValueError("expected_revision is required when checkpointing an existing omnimind_task_id.")
        return await self.call_tool(
            "brain_task",
            {
                "action": "checkpoint",
                "task_id": omnimind_task_id,
                "expected_revision": int(expected_revision),
                "agent": clean_agent,
                "session_id": clean_session,
                "request_id": f"ba-chk-upd-{task.get('id')}-{task.get('revision')}",
                "status": "blocked" if task.get("state") == "PAUSED" else "in_progress",
                "summary": clean_summary,
                "next_steps": clean_next,
                "artifacts": [f"browser-assistant-task:{task.get('id')}"],
            },
            allow_write=True,
        )
