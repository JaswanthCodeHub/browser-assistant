"""Regression tests for durable OAuth 2.1 client registration and optional Turso persistence across restarts."""
from __future__ import annotations

import base64
import hashlib
import html
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from fastapi.testclient import TestClient
import httpx

SERVER_DIR = Path(__file__).resolve().parent
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

import agentic_memory  # noqa: E402
import agentic_oauth  # noqa: E402
from agentic_memory import AgentMemoryStore  # noqa: E402
from local_security import configured_secrets, sanitize_data  # noqa: E402
import main  # noqa: E402


def _pkce_pair() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).rstrip(b"=").decode("ascii")
    return verifier, challenge


def _extract_csrf(consent_html: str) -> str:
    match = re.search(r"""name=["']csrf_token["']\s+value=["']([^"']+)["']""", consent_html)
    assert match is not None, "Missing csrf_token input in consent HTML"
    return html.unescape(match.group(1))


class _HranaSqliteMockTransport(httpx.BaseTransport):
    """Real in-memory SQLite engine speaking Turso/libSQL Hrana v2 JSON over HTTP."""

    def __init__(self, *, expected_url: str, expected_token: str):
        self.expected_url = expected_url
        self.expected_token = expected_token
        self.conn = sqlite3.connect(":memory:", check_same_thread=False)
        self.requests_seen: list[dict] = []

    def reset_db(self) -> None:
        self.conn.close()
        self.conn = sqlite3.connect(":memory:", check_same_thread=False)

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        if str(request.url) != self.expected_url:
            return httpx.Response(404, json={"error": f"Unexpected URL: {request.url}"})
        if request.headers.get("authorization") != f"Bearer {self.expected_token}":
            return httpx.Response(401, json={"error": "Unauthorized"})
        payload = json.loads(request.content.decode("utf-8"))
        self.requests_seen.append(payload)
        results = []
        for item in payload.get("requests") or []:
            rtype = item.get("type")
            if rtype == "close":
                results.append({"type": "ok", "response": {"type": "close"}})
                continue
            if rtype != "execute":
                results.append({"type": "error", "error": {"message": f"Unsupported request type: {rtype}"}})
                continue
            stmt = item.get("stmt") or {}
            sql = stmt.get("sql") or ""
            params = []
            for arg in stmt.get("args") or []:
                atype = arg.get("type")
                if atype == "null":
                    params.append(None)
                elif atype == "integer":
                    params.append(int(arg["value"]))
                elif atype == "float":
                    params.append(float(arg["value"]))
                else:
                    params.append(str(arg.get("value") or ""))
            try:
                with self.conn:
                    cur = self.conn.execute(sql, tuple(params))
                    cols = [{"name": d[0], "decltype": None} for d in (cur.description or [])]
                    rows = []
                    for db_row in cur.fetchall() if cur.description else []:
                        cells = []
                        for val in db_row:
                            if val is None:
                                cells.append({"type": "null"})
                            elif isinstance(val, bool):
                                cells.append({"type": "integer", "value": str(int(val))})
                            elif isinstance(val, int):
                                cells.append({"type": "integer", "value": str(val)})
                            elif isinstance(val, float):
                                cells.append({"type": "float", "value": val})
                            else:
                                cells.append({"type": "text", "value": str(val)})
                        rows.append(cells)
                    affected = cur.rowcount if cur.rowcount and cur.rowcount > 0 else 0
                results.append(
                    {
                        "type": "ok",
                        "response": {
                            "type": "execute",
                            "result": {
                                "cols": cols,
                                "rows": rows,
                                "affected_row_count": affected,
                                "last_insert_rowid": None,
                            },
                        },
                    }
                )
            except sqlite3.Error as exc:
                results.append({"type": "error", "error": {"message": str(exc), "code": "SQLITE_ERROR"}})
        return httpx.Response(200, json={"results": results})


class OAuthClientPersistenceTests(unittest.TestCase):
    def setUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._orig_orch = getattr(main, "_shared_agentic_orchestrator", None)
        self.tmpdir = Path(tempfile.mkdtemp(prefix="ba_oauth_persist_"))
        self.db_path = self.tmpdir / "agent_memory.db"
        agentic_memory._SCHEMA_READY_CACHE.clear()
        agentic_oauth._OAUTH_READY_CACHE.clear()
        main._shared_agentic_orchestrator = None

    def tearDown(self) -> None:
        os.environ.clear()
        os.environ.update(self._orig_env)
        main._shared_agentic_orchestrator = self._orig_orch
        agentic_memory._SCHEMA_READY_CACHE.clear()
        agentic_oauth._OAUTH_READY_CACHE.clear()
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def _configure_base_oauth_env(self, *, extra: dict[str, str] | None = None) -> None:
        env_updates = {
            "AGENT_MEMORY_DB_PATH": str(self.db_path),
            "SERVER_API_TOKEN": "server-test-token-value",
            "RENDER_EXTERNAL_HOSTNAME": "browser-assistant.onrender.com",
            "MCP_SERVER_ENABLED": "true",
            "MCP_READ_ONLY_TOOLS_ONLY": "true",
            "MCP_OAUTH_ENABLED": "true",
            "MCP_OAUTH_ADMIN_PASSWORD": "OperatorStrongPassword!2026",
            "MCP_OAUTH_ISSUER": "https://browser-assistant.onrender.com",
            "MCP_OAUTH_CLIENT_SIGNING_KEY": "",
            "MCP_OAUTH_ALLOWED_REDIRECT_ORIGINS": "",
            "MCP_OAUTH_TURSO_URL": "",
            "MCP_OAUTH_TURSO_AUTH_TOKEN": "",
        }
        if extra:
            env_updates.update(extra)
        os.environ.update(env_updates)

    def _wipe_container_sqlite(self) -> None:
        """Simulate ephemeral Render container deploy/restart/spin-down."""
        for suffix in ("", "-wal", "-shm", "-journal"):
            candidate = Path(f"{self.db_path}{suffix}")
            if candidate.exists():
                candidate.unlink()
        agentic_memory._SCHEMA_READY_CACHE.clear()
        agentic_oauth._OAUTH_READY_CACHE.clear()
        main._shared_agentic_orchestrator = None

    def _complete_pkce_after_authorize(
        self,
        client: TestClient,
        *,
        client_id: str,
        redirect_uri: str,
        scope: str = "mcp:read mcp:research offline_access",
        client_secret: str = "",
        auth_method: str = "none",
    ) -> dict:
        verifier, challenge = _pkce_pair()
        auth_get = client.get(
            "/oauth/authorize",
            params={
                "response_type": "code",
                "client_id": client_id,
                "redirect_uri": redirect_uri,
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "state": "persist-state-1",
                "scope": scope,
            },
            headers={},
            follow_redirects=False,
        )
        self.assertEqual(auth_get.status_code, 200, auth_get.text)
        csrf_token = _extract_csrf(auth_get.text)

        auth_post = client.post(
            "/oauth/authorize",
            data={
                "csrf_token": csrf_token,
                "action": "approve",
                "admin_password": os.environ["MCP_OAUTH_ADMIN_PASSWORD"],
            },
            headers={},
            follow_redirects=False,
        )
        self.assertEqual(auth_post.status_code, 303, auth_post.text)
        loc = urlsplit(auth_post.headers["location"])
        code = parse_qs(loc.query)["code"][0]

        form = {
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": redirect_uri,
            "code_verifier": verifier,
        }
        headers = {}
        if auth_method == "client_secret_post":
            form["client_id"] = client_id
            form["client_secret"] = client_secret
        elif auth_method == "client_secret_basic":
            basic_raw = f"{client_id}:{client_secret}".encode("utf-8")
            headers["Authorization"] = f"Basic {base64.b64encode(basic_raw).decode('ascii')}"
        else:
            form["client_id"] = client_id

        tok = client.post("/oauth/token", data=form, headers=headers)
        self.assertEqual(tok.status_code, 200, tok.text)
        return tok.json()

    def test_signed_dcr_survives_ephemeral_db_wipe_for_chatgpt_and_claude(self) -> None:
        self._configure_base_oauth_env()
        client1 = TestClient(main.app, base_url="http://127.0.0.1:8000")

        chatgpt_reg = client1.post(
            "/oauth/register",
            json={
                "client_name": "ChatGPT MCP",
                "redirect_uris": ["https://chatgpt.com/connector_platform_oauth_redirect"],
                "token_endpoint_auth_method": "none",
                "grant_types": ["authorization_code", "refresh_token"],
            },
        )
        self.assertEqual(chatgpt_reg.status_code, 201, chatgpt_reg.text)
        chatgpt = chatgpt_reg.json()
        self.assertTrue(chatgpt["client_id"].startswith("ba_c1_"))
        self.assertNotIn("client_secret", chatgpt)

        chatgpt_basic_reg = client1.post(
            "/oauth/register",
            json={
                "client_name": "ChatGPT Confidential",
                "redirect_uris": ["https://chatgpt.com/connector_platform_oauth_redirect"],
                "token_endpoint_auth_method": "client_secret_basic",
                "grant_types": ["authorization_code", "refresh_token"],
            },
        )
        self.assertEqual(chatgpt_basic_reg.status_code, 201, chatgpt_basic_reg.text)
        chatgpt_basic = chatgpt_basic_reg.json()
        self.assertTrue(chatgpt_basic["client_secret"].startswith("ba_sec_"))

        claude_reg = client1.post(
            "/oauth/register",
            json={
                "client_name": "Claude",
                "redirect_uris": ["https://claude.ai/api/mcp/auth_callback"],
                "token_endpoint_auth_method": "client_secret_post",
                "grant_types": ["authorization_code", "refresh_token"],
            },
        )
        self.assertEqual(claude_reg.status_code, 201, claude_reg.text)
        claude = claude_reg.json()
        self.assertTrue(claude["client_id"].startswith("ba_c1_"))
        self.assertTrue(claude["client_secret"].startswith("ba_sec_"))

        # Wipe local container SQLite DB cleanly (simulating Render redeploy or spin-down).
        self._wipe_container_sqlite()
        self.assertFalse(self.db_path.exists())
        client2 = TestClient(main.app, base_url="http://127.0.0.1:8000")

        # ChatGPT public client succeeds WITHOUT calling /oauth/register again.
        tok_cgpt = self._complete_pkce_after_authorize(
            client2,
            client_id=chatgpt["client_id"],
            redirect_uri="https://chatgpt.com/connector_platform_oauth_redirect",
            auth_method="none",
        )
        tools_res = client2.get(
            "/mcp/tools",
            headers={"Authorization": f"Bearer {tok_cgpt['access_token']}"},
        )
        self.assertEqual(tools_res.status_code, 200)
        tool_names = [t["name"] for t in tools_res.json()["tools"]]
        self.assertEqual(len(tool_names), 6)
        self.assertIn("assistant_get_health", tool_names)

        # Refresh token works for ChatGPT client.
        ref_res = client2.post(
            "/oauth/token",
            data={
                "grant_type": "refresh_token",
                "client_id": chatgpt["client_id"],
                "refresh_token": tok_cgpt["refresh_token"],
            },
        )
        self.assertEqual(ref_res.status_code, 200, ref_res.text)

        # ChatGPT confidential basic client authenticates across wiped DB using deterministic derived secret.
        tok_basic = self._complete_pkce_after_authorize(
            client2,
            client_id=chatgpt_basic["client_id"],
            redirect_uri="https://chatgpt.com/connector_platform_oauth_redirect",
            client_secret=chatgpt_basic["client_secret"],
            auth_method="client_secret_basic",
        )
        self.assertTrue(tok_basic["access_token"].startswith("ba_oauth_"))

        # Claude client_secret_post client succeeds cleanly across wiped DB.
        tok_claude = self._complete_pkce_after_authorize(
            client2,
            client_id=claude["client_id"],
            redirect_uri="https://claude.ai/api/mcp/auth_callback",
            client_secret=claude["client_secret"],
            auth_method="client_secret_post",
        )
        self.assertTrue(tok_claude["access_token"].startswith("ba_oauth_"))

    def test_signed_dcr_security_controls_fail_closed_across_restart(self) -> None:
        self._configure_base_oauth_env(
            extra={
                "MCP_OAUTH_CLIENT_SIGNING_KEY": "explicit-signing-secret-xyz",
                "MCP_OAUTH_ALLOWED_REDIRECT_ORIGINS": "https://partner-mcp.example",
            }
        )
        redacted = sanitize_data(
            "key=explicit-signing-secret-xyz turso=turso-tok-123",
            configured_secrets(),
        )
        self.assertNotIn("explicit-signing-secret-xyz", redacted)

        client1 = TestClient(main.app, base_url="http://127.0.0.1:8000")
        reg = client1.post(
            "/oauth/register",
            json={
                "client_name": "Confidential Partner",
                "redirect_uris": ["https://chatgpt.com/connector_platform_oauth_redirect"],
                "token_endpoint_auth_method": "client_secret_post",
            },
        ).json()
        partner_reg = client1.post(
            "/oauth/register",
            json={
                "client_name": "Custom Origin Partner",
                "redirect_uris": ["https://partner-mcp.example/cb"],
                "token_endpoint_auth_method": "none",
            },
        ).json()

        self._wipe_container_sqlite()
        client2 = TestClient(main.app, base_url="http://127.0.0.1:8000")

        # 1. Unknown legacy ba_client_ IDs MUST remain rejected.
        legacy_res = client2.get(
            "/oauth/authorize",
            params={
                "response_type": "code",
                "client_id": "ba_client_wipedlegacy1234567890",
                "redirect_uri": "https://chatgpt.com/connector_platform_oauth_redirect",
                "code_challenge": _pkce_pair()[1],
                "code_challenge_method": "S256",
            },
        )
        self.assertEqual(legacy_res.status_code, 400)
        self.assertIn("Unknown client_id or unregistered redirect_uri", legacy_res.text)

        # 2. Tampered signature OR tampered payload bit-flip MUST fail closed.
        cid = reg["client_id"]
        tampered_sig = cid[:-1] + ("A" if cid[-1] != "A" else "B")
        tampered_body = cid[:7] + ("Z" if cid[7] != "Z" else "Y") + cid[8:]
        for bad_id in (tampered_sig, tampered_body):
            bad_res = client2.get(
                "/oauth/authorize",
                params={
                    "response_type": "code",
                    "client_id": bad_id,
                    "redirect_uri": "https://chatgpt.com/connector_platform_oauth_redirect",
                    "code_challenge": _pkce_pair()[1],
                    "code_challenge_method": "S256",
                },
            )
            self.assertEqual(bad_res.status_code, 400)

        # 3. Genuine signed client_id with unregistered redirect URI or different path MUST fail closed.
        for bad_uri in (
            "https://evil.example/cb",
            "https://chatgpt.com/other_path",
            "http://chatgpt.com/connector_platform_oauth_redirect",
        ):
            bad_redir = client2.get(
                "/oauth/authorize",
                params={
                    "response_type": "code",
                    "client_id": cid,
                    "redirect_uri": bad_uri,
                    "code_challenge": _pkce_pair()[1],
                    "code_challenge_method": "S256",
                },
            )
            self.assertEqual(bad_redir.status_code, 400)

        # 4. Confidential signed client with wrong or missing client_secret MUST fail with 401.
        verifier, challenge = _pkce_pair()
        auth_page = client2.get(
            "/oauth/authorize",
            params={
                "response_type": "code",
                "client_id": cid,
                "redirect_uri": "https://chatgpt.com/connector_platform_oauth_redirect",
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "state": "s1",
            },
        )
        self.assertEqual(auth_page.status_code, 200)
        csrf = _extract_csrf(auth_page.text)
        code = parse_qs(
            urlsplit(
                client2.post(
                    "/oauth/authorize",
                    data={"csrf_token": csrf, "action": "approve", "admin_password": os.environ["MCP_OAUTH_ADMIN_PASSWORD"]},
                    follow_redirects=False,
                ).headers["location"]
            ).query
        )["code"][0]
        wrong_sec = client2.post(
            "/oauth/token",
            data={
                "grant_type": "authorization_code",
                "client_id": cid,
                "client_secret": "ba_sec_wrongsecret000",
                "code": code,
                "redirect_uri": "https://chatgpt.com/connector_platform_oauth_redirect",
                "code_verifier": verifier,
            },
        )
        self.assertEqual(wrong_sec.status_code, 401)
        self.assertEqual(wrong_sec.json()["error"], "invalid_client")

        # 5. Shrinking MCP_OAUTH_ALLOWED_REDIRECT_ORIGINS revokes previously signed custom-origin clients immediately.
        os.environ["MCP_OAUTH_ALLOWED_REDIRECT_ORIGINS"] = ""
        revoked_origin_res = client2.get(
            "/oauth/authorize",
            params={
                "response_type": "code",
                "client_id": partner_reg["client_id"],
                "redirect_uri": "https://partner-mcp.example/cb",
                "code_challenge": _pkce_pair()[1],
                "code_challenge_method": "S256",
            },
        )
        self.assertEqual(revoked_origin_res.status_code, 400)

        # 6. Rotating MCP_OAUTH_CLIENT_SIGNING_KEY revokes old signed client_ids even if cached in DB.
        os.environ["MCP_OAUTH_CLIENT_SIGNING_KEY"] = "rotated-new-signing-secret"
        rotated_res = client2.get(
            "/oauth/authorize",
            params={
                "response_type": "code",
                "client_id": cid,
                "redirect_uri": "https://chatgpt.com/connector_platform_oauth_redirect",
                "code_challenge": _pkce_pair()[1],
                "code_challenge_method": "S256",
            },
        )
        self.assertEqual(rotated_res.status_code, 400)

    def test_turso_http_pipeline_durable_oauth_across_restarts_and_security(self) -> None:
        turso_token = "turso-secret-auth-token-999"
        self._configure_base_oauth_env(
            extra={
                "MCP_OAUTH_TURSO_URL": "libsql://oauth-durable.turso.io",
                "MCP_OAUTH_TURSO_AUTH_TOKEN": turso_token,
            }
        )
        self.assertIn(turso_token, configured_secrets())

        mock_transport = _HranaSqliteMockTransport(
            expected_url="https://oauth-durable.turso.io/v2/pipeline",
            expected_token=turso_token,
        )
        self.addCleanup(mock_transport.conn.close)
        observed_follow_redirects: list[bool] = []
        real_httpx_client = httpx.Client

        def _client_factory(*args, **kwargs):
            observed_follow_redirects.append(bool(kwargs.get("follow_redirects", True)))
            kwargs["transport"] = mock_transport
            return real_httpx_client(*args, **kwargs)

        def _fake_public_dns(host, port, *args, **kwargs):
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", int(port or 443)))]

        with (
            patch("agentic_oauth.socket.getaddrinfo", side_effect=_fake_public_dns),
            patch("agentic_oauth.httpx.Client", side_effect=_client_factory),
        ):
            client1 = TestClient(main.app, base_url="http://127.0.0.1:8000")
            reg = client1.post(
                "/oauth/register",
                json={
                    "client_name": "ChatGPT Durable",
                    "redirect_uris": ["https://chatgpt.com/connector_platform_oauth_redirect"],
                    "token_endpoint_auth_method": "none",
                    "grant_types": ["authorization_code", "refresh_token"],
                },
            ).json()
            verifier, challenge = _pkce_pair()
            auth_get = client1.get(
                "/oauth/authorize",
                params={
                    "response_type": "code",
                    "client_id": reg["client_id"],
                    "redirect_uri": "https://chatgpt.com/connector_platform_oauth_redirect",
                    "code_challenge": challenge,
                    "code_challenge_method": "S256",
                    "state": "turso-s1",
                    "scope": "mcp:read mcp:research offline_access",
                },
            )
            self.assertEqual(auth_get.status_code, 200)
            csrf = _extract_csrf(auth_get.text)

            # Restart container EVEN MID-CONSENT before operator approves!
            self._wipe_container_sqlite()
            client2 = TestClient(main.app, base_url="http://127.0.0.1:8000")
            auth_post = client2.post(
                "/oauth/authorize",
                data={
                    "csrf_token": csrf,
                    "action": "approve",
                    "admin_password": os.environ["MCP_OAUTH_ADMIN_PASSWORD"],
                },
                follow_redirects=False,
            )
            self.assertEqual(auth_post.status_code, 303, auth_post.text)
            code = parse_qs(urlsplit(auth_post.headers["location"]).query)["code"][0]

            # Restart container AGAIN between auth code issue and /oauth/token!
            self._wipe_container_sqlite()
            client3 = TestClient(main.app, base_url="http://127.0.0.1:8000")
            tok1 = client3.post(
                "/oauth/token",
                data={
                    "grant_type": "authorization_code",
                    "client_id": reg["client_id"],
                    "code": code,
                    "redirect_uri": "https://chatgpt.com/connector_platform_oauth_redirect",
                    "code_verifier": verifier,
                },
            ).json()
            self.assertTrue(tok1["access_token"].startswith("ba_oauth_"))

            # Restart container AGAIN -> Bearer token + MCP JSON-RPC + Refresh rotation work seamlessly!
            self._wipe_container_sqlite()
            client4 = TestClient(main.app, base_url="http://127.0.0.1:8000")
            tools = client4.get("/mcp/tools", headers={"Authorization": f"Bearer {tok1['access_token']}"})
            self.assertEqual(tools.status_code, 200)
            init_rpc = client4.post(
                "/mcp",
                headers={
                    "Authorization": f"Bearer {tok1['access_token']}",
                    "Accept": "application/json, text/event-stream",
                },
                json={
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2025-03-26",
                        "capabilities": {},
                        "clientInfo": {"name": "chatgpt-test", "version": "1.0"},
                    },
                },
            )
            self.assertEqual(init_rpc.status_code, 200, init_rpc.text)
            self.assertIn("browser-assistant-mcp", init_rpc.text)

            tok2 = client4.post(
                "/oauth/token",
                data={
                    "grant_type": "refresh_token",
                    "client_id": reg["client_id"],
                    "refresh_token": tok1["refresh_token"],
                },
            ).json()
            self.assertNotEqual(tok2["access_token"], tok1["access_token"])

            # Restart container AGAIN -> replay of old tok1 refresh token fails AND revokes family across Turso!
            self._wipe_container_sqlite()
            client5 = TestClient(main.app, base_url="http://127.0.0.1:8000")
            replay_res = client5.post(
                "/oauth/token",
                data={
                    "grant_type": "refresh_token",
                    "client_id": reg["client_id"],
                    "refresh_token": tok1["refresh_token"],
                },
            )
            self.assertEqual(replay_res.status_code, 400)
            self.assertEqual(replay_res.json()["error"], "invalid_grant")

            revoked_access = client5.get("/mcp/tools", headers={"Authorization": f"Bearer {tok2['access_token']}"})
            self.assertEqual(revoked_access.status_code, 401)

            # Verify local SQLite OAuth tables were NOT written when Turso is active,
            # and verify redirect following was strictly disabled on all Turso HTTP calls.
            self.assertFalse(self.db_path.exists())
            self.assertGreater(len(observed_follow_redirects), 0)
            self.assertTrue(all(v is False for v in observed_follow_redirects))

            # Explicit revocation + schema recovery on externally reset Turso DB.
            tok3 = self._complete_pkce_after_authorize(
                client5,
                client_id=reg["client_id"],
                redirect_uri="https://chatgpt.com/connector_platform_oauth_redirect",
            )
            rev_res = client5.post(
                "/oauth/revoke",
                data={"client_id": reg["client_id"], "token": tok3["access_token"]},
            )
            self.assertEqual(rev_res.status_code, 200)
            after_rev = client5.get("/mcp/tools", headers={"Authorization": f"Bearer {tok3['access_token']}"})
            self.assertEqual(after_rev.status_code, 401)

            # Simulate external Turso reset ("no such table") while cache is still warm -> auto-recreates schema cleanly.
            mock_transport.reset_db()
            after_reset_reg = client5.post(
                "/oauth/register",
                json={
                    "client_name": "ChatGPT Post-Reset",
                    "redirect_uris": ["https://chatgpt.com/connector_platform_oauth_redirect"],
                    "token_endpoint_auth_method": "none",
                },
            )
            self.assertEqual(after_reset_reg.status_code, 201, after_reset_reg.text)

    def test_turso_ssrf_and_partial_config_fail_closed(self) -> None:
        # Partial configuration must fail closed rather than falling back silently to ephemeral SQLite.
        self._configure_base_oauth_env(
            extra={"MCP_OAUTH_TURSO_URL": "https://oauth-durable.turso.io", "MCP_OAUTH_TURSO_AUTH_TOKEN": ""}
        )
        client = TestClient(main.app, base_url="http://127.0.0.1:8000")
        partial_reg = client.post(
            "/oauth/register",
            json={"client_name": "X", "redirect_uris": ["https://chatgpt.com/connector_platform_oauth_redirect"]},
        )
        self.assertEqual(partial_reg.status_code, 503)

        # SSRF URL rejections must fail closed cleanly before any outbound connection.
        bad_urls = (
            "http://oauth-durable.turso.io",
            "https://127.0.0.1:8080",
            "https://169.254.169.254",
            "https://user:pass@oauth-durable.turso.io",
            "https://oauth-durable.turso.io/unexpected/path",
        )
        for bad_url in bad_urls:
            os.environ["MCP_OAUTH_TURSO_URL"] = bad_url
            os.environ["MCP_OAUTH_TURSO_AUTH_TOKEN"] = "super-secret-turso-token"
            res = client.post(
                "/oauth/register",
                json={"client_name": "X", "redirect_uris": ["https://chatgpt.com/connector_platform_oauth_redirect"]},
            )
            self.assertEqual(res.status_code, 503, f"Expected 503 for {bad_url}, got {res.status_code}")
            self.assertNotIn("super-secret-turso-token", res.text)

        # DNS rebinding / private IP resolution must block before httpx.Client is opened.
        os.environ["MCP_OAUTH_TURSO_URL"] = "https://rebind-check.turso.io"
        os.environ["MCP_OAUTH_TURSO_AUTH_TOKEN"] = "super-secret-turso-token"
        with (
            patch(
                "agentic_oauth.socket.getaddrinfo",
                return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443))],
            ),
            patch("agentic_oauth.httpx.Client", side_effect=AssertionError("httpx.Client must not run on private DNS")),
        ):
            dns_res = client.post(
                "/oauth/register",
                json={"client_name": "X", "redirect_uris": ["https://chatgpt.com/connector_platform_oauth_redirect"]},
            )
            self.assertEqual(dns_res.status_code, 503)
            self.assertNotIn("super-secret-turso-token", dns_res.text)


if __name__ == "__main__":
    unittest.main()
