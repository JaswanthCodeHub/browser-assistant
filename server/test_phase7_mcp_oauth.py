import base64
import hashlib
import os
from pathlib import Path
import re
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from fastapi import FastAPI
from fastapi.testclient import TestClient

from agentic_mcp import (
    MCP_READ_ONLY_TOOL_NAMES,
    MCP_STANDARD_TOOLS,
    create_mcp_router,
    create_mcp_well_known_router,
)
from agentic_memory import AgentMemoryStore
from agentic_oauth import create_mcp_oauth_router, verify_oauth_access_token
from agentic_orchestrator import AgenticOrchestrator, create_agentic_router
from local_security import install_local_guards
import main


def _pkce_pair(verifier: str) -> tuple[str, str]:
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).rstrip(b"=").decode("ascii")
    return verifier, challenge


def _extract_csrf(html_text: str) -> str:
    match = re.search(r'name="csrf_token"\s+value="([^"]+)"', html_text)
    if not match:
        raise AssertionError("csrf_token hidden field missing from OAuth consent HTML")
    return match.group(1)


def _build_oauth_test_client(
    orch: AgenticOrchestrator,
    *,
    base_url: str = "http://127.0.0.1:8000",
) -> TestClient:
    app = FastAPI()
    install_local_guards(
        app,
        allow_extension_cors=True,
        scoped_token_prefixes={
            "/agent": ("AGENT_API_TOKEN", "AGENTIC_V3_ENABLED", "Agentic"),
            "/mcp": ("MCP_API_TOKEN", "MCP_SERVER_ENABLED", "MCP"),
        },
        mcp_token_verifier=lambda tok: verify_oauth_access_token(tok, orch.store),
    )

    @app.get("/health")
    def _health():
        return {"status": "ok"}

    app.include_router(
        create_agentic_router(
            orchestrator_provider=lambda: orch,
            groq_configured_provider=lambda: False,
        )
    )
    app.include_router(
        create_mcp_router(
            orchestrator_provider=lambda: orch,
            groq_configured_provider=lambda: False,
        )
    )
    app.include_router(create_mcp_well_known_router())
    app.include_router(create_mcp_oauth_router(lambda: orch.store))
    return TestClient(app, base_url=base_url)


def _complete_pkce_flow(
    client: TestClient,
    *,
    redirect_uri: str = "https://chatgpt.com/connector_platform_oauth_redirect",
    scope: str = "mcp:read mcp:research offline_access",
    admin_password: str = "oauth-admin-synth-pass-1",
    verifier: str = "verifier_synth_0123456789abcdefghijklmnopqrstuvwxyz_ABCDEF",
    auth_method: str = "none",
    headers: dict[str, str] | None = None,
    post_headers: dict[str, str] | None = None,
) -> tuple[dict, dict]:
    base_hdrs = headers or {}
    reg = client.post(
        "/oauth/register",
        headers=base_hdrs,
        json={
            "client_name": "Test MCP Connector <script>",
            "redirect_uris": [redirect_uri],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": auth_method,
            "scope": scope,
        },
    )
    assert reg.status_code == 201, reg.text
    client_info = reg.json()
    _ver, challenge = _pkce_pair(verifier)

    auth_get = client.get(
        "/oauth/authorize",
        headers=base_hdrs,
        params={
            "response_type": "code",
            "client_id": client_info["client_id"],
            "redirect_uri": redirect_uri,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            "state": "state-xyz-123",
            "scope": scope,
        },
        follow_redirects=False,
    )
    assert auth_get.status_code == 200, auth_get.text
    assert "<script>" not in auth_get.text
    assert auth_get.headers.get("X-Frame-Options") == "DENY"
    csp = auth_get.headers.get("Content-Security-Policy", "")
    redirect_orig = f"{urlsplit(redirect_uri).scheme}://{urlsplit(redirect_uri).netloc}"
    assert "default-src 'none'" in csp
    assert "frame-ancestors 'none'" in csp
    assert f"form-action 'self'" in csp and redirect_orig in csp
    assert "form-action *" not in csp and "evil.example" not in csp
    csrf = _extract_csrf(auth_get.text)

    auth_post = client.post(
        "/oauth/authorize",
        headers=post_headers or base_hdrs,
        data={
            "csrf_token": csrf,
            "action": "approve",
            "admin_password": admin_password,
        },
        follow_redirects=False,
    )
    assert auth_post.status_code == 303, auth_post.text
    location = auth_post.headers["location"]
    qs = parse_qs(urlsplit(location).query)
    code = qs["code"][0]
    assert qs["state"][0] == "state-xyz-123"

    token_form = {
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": redirect_uri,
        "client_id": client_info["client_id"],
        "code_verifier": verifier,
    }
    if client_info.get("client_secret"):
        token_form["client_secret"] = client_info["client_secret"]

    tok = client.post("/oauth/token", headers=base_hdrs, data=token_form)
    assert tok.status_code == 200, tok.text
    assert tok.headers.get("Cache-Control") == "no-store"
    return client_info, tok.json()


class Phase7McpOAuthAndReadOnlyTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tempdir.name) / "agent_memory.db"
        self.store = AgentMemoryStore(self.db_path)

    def tearDown(self):
        main._shared_agentic_orchestrator = None
        self.tempdir.cleanup()

    def test_oauth_disabled_by_default_and_fails_closed_without_password(self):
        orch = AgenticOrchestrator(store=self.store)
        with patch.dict(
            os.environ,
            {
                "MCP_SERVER_ENABLED": "true",
                "MCP_OAUTH_ENABLED": "false",
                "MCP_API_TOKEN": "mcp-static-synth",
                "MCP_OAUTH_ADMIN_PASSWORD": "",
            },
            clear=False,
        ):
            with _build_oauth_test_client(orch) as client:
                for path in (
                    "/.well-known/oauth-authorization-server",
                    "/.well-known/oauth-authorization-server/mcp",
                    "/.well-known/openid-configuration",
                    "/oauth/authorize",
                ):
                    self.assertEqual(client.get(path).status_code, 404, path)
                self.assertEqual(client.post("/oauth/register", json={}).status_code, 404)
                self.assertEqual(client.post("/oauth/token", data={}).status_code, 404)
                self.assertEqual(client.post("/oauth/revoke", data={}).status_code, 404)
                prm = client.get("/.well-known/oauth-protected-resource/mcp")
                self.assertEqual(prm.status_code, 200)
                self.assertEqual(prm.json()["authorization_servers"], [])

        # Enabled without operator password must fail closed (503) rather than auto-approving
        with patch.dict(
            os.environ,
            {
                "MCP_SERVER_ENABLED": "true",
                "MCP_OAUTH_ENABLED": "true",
                "MCP_OAUTH_ADMIN_PASSWORD": "",
                "MCP_API_TOKEN": "",
            },
            clear=False,
        ):
            with _build_oauth_test_client(orch) as client:
                self.assertEqual(client.get("/.well-known/oauth-authorization-server").status_code, 503)
                self.assertEqual(
                    client.post(
                        "/oauth/register",
                        json={"redirect_uris": ["https://chatgpt.com/connector_platform_oauth_redirect"]},
                    ).status_code,
                    503,
                )
                self.assertEqual(client.get("/mcp/tools").status_code, 503)

    def test_dcr_redirect_allowlist_pkce_s256_operator_password_and_replay_protection(self):
        orch = AgenticOrchestrator(store=self.store)
        env = {
            "MCP_SERVER_ENABLED": "true",
            "MCP_OAUTH_ENABLED": "true",
            "MCP_OAUTH_ADMIN_PASSWORD": "synth-op-secret-pass",
            "MCP_OAUTH_ALLOWED_REDIRECT_ORIGINS": "https://partner-mcp.example",
            "RATE_LIMIT_MAX_REQUESTS": "200",
        }
        with patch.dict(os.environ, env, clear=False):
            with _build_oauth_test_client(orch) as client:
                # Reject untrusted, plain-http non-loopback, fragment, and javascript redirect URIs
                for bad_uri in (
                    "https://evil.example/cb",
                    "http://chatgpt.com/cb",
                    "https://chatgpt.com/cb#fragment",
                    "https://user:pass@chatgpt.com/cb",
                    "javascript:alert(1)",
                ):
                    bad = client.post(
                        "/oauth/register",
                        json={"client_name": "Bad", "redirect_uris": [bad_uri]},
                    )
                    self.assertEqual(bad.status_code, 400, bad_uri)

                # Trusted HTTPS & loopback redirect URIs succeed
                reg = client.post(
                    "/oauth/register",
                    json={
                        "client_name": "Claude Custom",
                        "redirect_uris": [
                            "https://claude.ai/api/mcp/auth_callback",
                            "https://partner-mcp.example/callback",
                            "http://127.0.0.1:41999/callback",
                        ],
                        "token_endpoint_auth_method": "client_secret_post",
                    },
                )
                self.assertEqual(reg.status_code, 201, reg.text)
                cinfo = reg.json()
                self.assertTrue(cinfo.get("client_secret"))

                # Enforce S256 (reject plain)
                plain_resp = client.get(
                    "/oauth/authorize",
                    params={
                        "response_type": "code",
                        "client_id": cinfo["client_id"],
                        "redirect_uri": "https://claude.ai/api/mcp/auth_callback",
                        "code_challenge": "plain_challenge_string_not_allowed_for_oauth21_abcdef",
                        "code_challenge_method": "plain",
                        "state": "st1",
                    },
                    follow_redirects=False,
                )
                self.assertEqual(plain_resp.status_code, 302)
                self.assertIn("error=invalid_request", plain_resp.headers["location"])

                # Wrong password fails cleanly (401) and burns single-use CSRF token
                ver, chal = _pkce_pair("synth_pkce_verifier_0123456789abcdefghijklmnopqrstuvwxyz")
                auth_page = client.get(
                    "/oauth/authorize",
                    params={
                        "response_type": "code",
                        "client_id": cinfo["client_id"],
                        "redirect_uri": "https://claude.ai/api/mcp/auth_callback",
                        "code_challenge": chal,
                        "code_challenge_method": "S256",
                        "state": "st2",
                    },
                )
                self.assertEqual(auth_page.status_code, 200)
                auth_csp = auth_page.headers.get("Content-Security-Policy", "")
                self.assertIn("default-src 'none'", auth_csp)
                self.assertIn("frame-ancestors 'none'", auth_csp)
                self.assertIn("form-action 'self'", auth_csp)
                self.assertIn("https://claude.ai", auth_csp)
                self.assertNotIn("form-action *", auth_csp)
                csrf = _extract_csrf(auth_page.text)

                wrong_pw = client.post(
                    "/oauth/authorize",
                    data={"csrf_token": csrf, "action": "approve", "admin_password": "wrong-password"},
                    follow_redirects=False,
                )
                self.assertEqual(wrong_pw.status_code, 401)
                replay_csrf = client.post(
                    "/oauth/authorize",
                    data={"csrf_token": csrf, "action": "approve", "admin_password": "synth-op-secret-pass"},
                    follow_redirects=False,
                )
                self.assertEqual(replay_csrf.status_code, 400)

                # Expired CSRF authorization request fails cleanly (400 Authorization Expired)
                expired_auth = client.get(
                    "/oauth/authorize",
                    params={
                        "response_type": "code",
                        "client_id": cinfo["client_id"],
                        "redirect_uri": "https://claude.ai/api/mcp/auth_callback",
                        "code_challenge": chal,
                        "code_challenge_method": "S256",
                        "state": "st-exp",
                    },
                )
                exp_csrf = _extract_csrf(expired_auth.text)
                with self.store._connect(immediate=True) as conn:
                    conn.execute(
                        "UPDATE mcp_oauth_auth_requests SET expires_at = expires_at - 3600 WHERE csrf_token_hash = ?",
                        (hashlib.sha256(exp_csrf.encode("utf-8")).hexdigest(),),
                    )
                exp_post = client.post(
                    "/oauth/authorize",
                    data={"csrf_token": exp_csrf, "action": "approve", "admin_password": "synth-op-secret-pass"},
                    follow_redirects=False,
                )
                self.assertEqual(exp_post.status_code, 400)
                self.assertIn("Authorization Expired", exp_post.text)

                # Full code issuance + PKCE mismatch check + auth-code replay family revocation
                auth_page2 = client.get(
                    "/oauth/authorize",
                    params={
                        "response_type": "code",
                        "client_id": cinfo["client_id"],
                        "redirect_uri": "https://claude.ai/api/mcp/auth_callback",
                        "code_challenge": chal,
                        "code_challenge_method": "S256",
                        "state": "st3",
                    },
                )
                csrf2 = _extract_csrf(auth_page2.text)
                approved = client.post(
                    "/oauth/authorize",
                    data={"csrf_token": csrf2, "action": "approve", "admin_password": "synth-op-secret-pass"},
                    follow_redirects=False,
                )
                code = parse_qs(urlsplit(approved.headers["location"]).query)["code"][0]

                # Wrong PKCE verifier rejected
                bad_ver = client.post(
                    "/oauth/token",
                    data={
                        "grant_type": "authorization_code",
                        "code": code,
                        "redirect_uri": "https://claude.ai/api/mcp/auth_callback",
                        "client_id": cinfo["client_id"],
                        "client_secret": cinfo["client_secret"],
                        "code_verifier": "wrong_verifier_0123456789abcdefghijklmnopqrstuvwxyz",
                    },
                )
                self.assertEqual(bad_ver.status_code, 400)

                # Valid exchange succeeds (even after wrong-verifier attempt since code was not consumed yet)
                good_tok = client.post(
                    "/oauth/token",
                    data={
                        "grant_type": "authorization_code",
                        "code": code,
                        "redirect_uri": "https://claude.ai/api/mcp/auth_callback",
                        "client_id": cinfo["client_id"],
                        "client_secret": cinfo["client_secret"],
                        "code_verifier": ver,
                    },
                )
                self.assertEqual(good_tok.status_code, 200)
                access1 = good_tok.json()["access_token"]
                refresh1 = good_tok.json()["refresh_token"]

                # Replaying authorization code revokes issued tokens immediately
                replay_code = client.post(
                    "/oauth/token",
                    data={
                        "grant_type": "authorization_code",
                        "code": code,
                        "redirect_uri": "https://claude.ai/api/mcp/auth_callback",
                        "client_id": cinfo["client_id"],
                        "client_secret": cinfo["client_secret"],
                        "code_verifier": ver,
                    },
                )
                self.assertEqual(replay_code.status_code, 400)
                revoked_call = client.get("/mcp/tools", headers={"Authorization": f"Bearer {access1}"})
                self.assertEqual(revoked_call.status_code, 401)
                self.assertIn("Bearer", revoked_call.headers.get("WWW-Authenticate", ""))

                # Mint fresh pair via helper, test refresh rotation + refresh replay revocation + /oauth/revoke
                c2, tok2 = _complete_pkce_flow(
                    client,
                    redirect_uri="https://chatgpt.com/connector_platform_oauth_redirect",
                    admin_password="synth-op-secret-pass",
                    auth_method="none",
                )
                rot = client.post(
                    "/oauth/token",
                    data={
                        "grant_type": "refresh_token",
                        "client_id": c2["client_id"],
                        "refresh_token": tok2["refresh_token"],
                    },
                )
                self.assertEqual(rot.status_code, 200)
                access_rot = rot.json()["access_token"]
                refresh_rot = rot.json()["refresh_token"]
                self.assertEqual(
                    client.get("/mcp/tools", headers={"Authorization": f"Bearer {access_rot}"}).status_code,
                    200,
                )

                # Old refresh1 reuse revokes the entire token family (including access_rot & refresh_rot)
                reuse_old_ref = client.post(
                    "/oauth/token",
                    data={
                        "grant_type": "refresh_token",
                        "client_id": c2["client_id"],
                        "refresh_token": tok2["refresh_token"],
                    },
                )
                self.assertEqual(reuse_old_ref.status_code, 400)
                self.assertEqual(
                    client.get("/mcp/tools", headers={"Authorization": f"Bearer {access_rot}"}).status_code,
                    401,
                )
                self.assertEqual(
                    client.post(
                        "/oauth/token",
                        data={
                            "grant_type": "refresh_token",
                            "client_id": c2["client_id"],
                            "refresh_token": refresh_rot,
                        },
                    ).status_code,
                    400,
                )

                # Explicit RFC 7009 revocation
                _c3, tok3 = _complete_pkce_flow(client, admin_password="synth-op-secret-pass")
                rev = client.post(
                    "/oauth/revoke",
                    data={"client_id": _c3["client_id"], "token": tok3["access_token"]},
                )
                self.assertEqual(rev.status_code, 200)
                self.assertEqual(
                    client.get("/mcp/tools", headers={"Authorization": f"Bearer {tok3['access_token']}"}).status_code,
                    401,
                )

                # Verify confidential client_secret_basic DCR + HTTP Basic token exchange works cleanly
                reg_basic = client.post(
                    "/oauth/register",
                    json={
                        "client_name": "ChatGPT Basic DCR",
                        "redirect_uris": ["https://chatgpt.com/connector/oauth/cb-123"],
                        "token_endpoint_auth_method": "client_secret_basic",
                    },
                )
                self.assertEqual(reg_basic.status_code, 201, reg_basic.text)
                b_info = reg_basic.json()
                b_ver, b_chal = _pkce_pair("basic_auth_pkce_verifier_0123456789abcdefghijklmnopqrstuvwxyz")
                b_auth = client.get(
                    "/oauth/authorize",
                    params={
                        "response_type": "code",
                        "client_id": b_info["client_id"],
                        "redirect_uri": "https://chatgpt.com/connector/oauth/cb-123",
                        "code_challenge": b_chal,
                        "code_challenge_method": "S256",
                        "state": "st-basic",
                        "resource": "http://127.0.0.1:8000",
                    },
                )
                b_csrf = _extract_csrf(b_auth.text)
                b_red = client.post(
                    "/oauth/authorize",
                    data={"csrf_token": b_csrf, "action": "approve", "admin_password": "synth-op-secret-pass"},
                    follow_redirects=False,
                )
                b_code = parse_qs(urlsplit(b_red.headers["location"]).query)["code"][0]
                basic_hdr = base64.b64encode(f"{b_info['client_id']}:{b_info['client_secret']}".encode()).decode("ascii")
                b_tok = client.post(
                    "/oauth/token",
                    headers={"Authorization": f"Basic {basic_hdr}"},
                    data={
                        "grant_type": "authorization_code",
                        "code": b_code,
                        "redirect_uri": "https://chatgpt.com/connector/oauth/cb-123",
                        "code_verifier": b_ver,
                    },
                )
                self.assertEqual(b_tok.status_code, 200, b_tok.text)
                self.assertEqual(
                    client.get("/mcp/tools", headers={"Authorization": f"Bearer {b_tok.json()['access_token']}"}).status_code,
                    200,
                )

    def test_read_only_mode_filters_tools_blocks_mutations_and_searches_docs_safely(self):
        orch = AgenticOrchestrator(store=self.store)
        env = {
            "AGENTIC_V3_ENABLED": "true",
            "MCP_SERVER_ENABLED": "true",
            "MCP_READ_ONLY_TOOLS_ONLY": "true",
            "MCP_OAUTH_ENABLED": "true",
            "MCP_OAUTH_ADMIN_PASSWORD": "ro-synth-password",
            "MCP_API_TOKEN": "static-ro-mcp-token",
            "RATE_LIMIT_MAX_REQUESTS": "200",
        }
        with patch.dict(os.environ, env, clear=False):
            with _build_oauth_test_client(orch) as client:
                meta = client.get("/.well-known/oauth-authorization-server").json()
                self.assertEqual(meta["scopes_supported"], ["mcp:read", "mcp:research", "offline_access"])

                # Attempting to register/authorize mcp:plan in read-only mode fails with invalid_scope
                cinfo, tok = _complete_pkce_flow(
                    client,
                    scope="mcp:read mcp:research offline_access",
                    admin_password="ro-synth-password",
                )
                reg_plan = client.post(
                    "/oauth/register",
                    json={
                        "client_name": "Write Request",
                        "redirect_uris": ["https://claude.ai/api/mcp/auth_callback"],
                        "scope": "mcp:plan",
                    },
                )
                self.assertEqual(reg_plan.status_code, 400)

                auth_h = {"Authorization": f"Bearer {tok['access_token']}", "Accept": "application/json, text/event-stream"}
                init = client.post(
                    "/mcp",
                    headers=auth_h,
                    json={
                        "jsonrpc": "2.0",
                        "id": "init-ro",
                        "method": "initialize",
                        "params": {"protocolVersion": "2025-11-25", "capabilities": {"tools": {}}, "clientInfo": {"name": "claude", "version": "1.0"}},
                    },
                )
                self.assertEqual(init.status_code, 200)
                self.assertEqual(init.json()["result"]["serverInfo"]["version"], main.app.version)
                sid = init.headers["Mcp-Session-Id"]
                sess_h = {**auth_h, "Mcp-Session-Id": sid, "MCP-Protocol-Version": "2025-11-25"}
                self.assertEqual(client.post("/mcp", headers=sess_h, json={"jsonrpc": "2.0", "method": "notifications/initialized"}).status_code, 202)

                listed = client.post("/mcp", headers=sess_h, json={"jsonrpc": "2.0", "id": "list-ro", "method": "tools/list"}).json()
                names = {t["name"] for t in listed["result"]["tools"]}
                self.assertEqual(names, set(MCP_READ_ONLY_TOOL_NAMES))

                # Safe read-only documentation research succeeds and never reads arbitrary files
                docs_res = client.post(
                    "/mcp",
                    headers=sess_h,
                    json={
                        "jsonrpc": "2.0",
                        "id": "doc-1",
                        "method": "tools/call",
                        "params": {"name": "assistant_search_documentation", "arguments": {"query": "MCP", "limit": 3}},
                    },
                ).json()
                self.assertFalse(docs_res["result"]["isError"])
                sc = docs_res["result"]["structuredContent"]
                self.assertGreater(sc["searched_files"], 0)
                self.assertGreater(len(sc["matches"]), 0)
                for m in sc["matches"]:
                    self.assertTrue(m["document"].endswith(".md"))

                # Traversal filter searches nothing outside allowlist
                trav = client.post(
                    "/mcp",
                    headers=sess_h,
                    json={
                        "jsonrpc": "2.0",
                        "id": "doc-trav",
                        "method": "tools/call",
                        "params": {"name": "assistant_search_documentation", "arguments": {"query": "GROQ_API_KEY", "doc_name": "../.env"}},
                    },
                ).json()
                self.assertEqual(trav["result"]["structuredContent"]["searched_files"], 0)

                # Mutating tool calls blocked even via direct /mcp/call using static MCP_API_TOKEN
                blocked = client.post(
                    "/mcp/call",
                    headers={"Authorization": "Bearer static-ro-mcp-token"},
                    json={"name": "assistant_propose_plan", "arguments": {"goal": "Summarize page", "url": "https://example.com"}},
                )
                self.assertEqual(blocked.status_code, 403)
                self.assertEqual(blocked.json()["detail"]["code"], "read_only_mcp_mode")

    def test_oauth_scopes_cross_client_ownership_isolation_and_hosted_main_app(self):
        # 1. Cross-client OAuth isolation + scope enforcement + persistence across refresh
        orch = AgenticOrchestrator(store=self.store)
        with patch.dict(
            os.environ,
            {
                "AGENTIC_V3_ENABLED": "true",
                "MCP_SERVER_ENABLED": "true",
                "MCP_READ_ONLY_TOOLS_ONLY": "false",
                "MCP_OAUTH_ENABLED": "true",
                "MCP_OAUTH_ADMIN_PASSWORD": "full-scope-password",
                "RATE_LIMIT_MAX_REQUESTS": "200",
            },
            clear=False,
        ):
            with _build_oauth_test_client(orch) as client:
                _c_ro, tok_ro = _complete_pkce_flow(
                    client,
                    scope="mcp:read",
                    admin_password="full-scope-password",
                )
                # Read-only OAuth scope cannot plan tasks even when full server mode is active
                denied_plan = client.post(
                    "/mcp/call",
                    headers={"Authorization": f"Bearer {tok_ro['access_token']}"},
                    json={"name": "assistant_propose_plan", "arguments": {"goal": "Summarize page", "url": "https://example.com"}},
                )
                self.assertEqual(denied_plan.status_code, 403)
                self.assertEqual(denied_plan.json()["detail"]["code"], "insufficient_scope")

                # Client A creates a task with mcp:read mcp:plan mcp:task
                c_a, tok_a = _complete_pkce_flow(
                    client,
                    redirect_uri="https://chatgpt.com/connector_platform_oauth_redirect",
                    scope="mcp:read mcp:plan mcp:task offline_access",
                    admin_password="full-scope-password",
                )
                c_b, tok_b = _complete_pkce_flow(
                    client,
                    redirect_uri="https://claude.ai/api/mcp/auth_callback",
                    scope="mcp:read mcp:plan mcp:task offline_access",
                    admin_password="full-scope-password",
                )
                created = client.post(
                    "/mcp/call",
                    headers={"Authorization": f"Bearer {tok_a['access_token']}"},
                    json={"name": "assistant_propose_plan", "arguments": {"goal": "Summarize documentation", "url": "https://example.com/docs"}},
                )
                self.assertEqual(created.status_code, 200, created.text)
                tid = created.json()["result"]["id"]

                # Client B cannot read or cancel Client A's task
                b_read = client.post(
                    "/mcp/call",
                    headers={"Authorization": f"Bearer {tok_b['access_token']}"},
                    json={"name": "assistant_get_task_status", "arguments": {"task_id": tid}},
                )
                self.assertEqual(b_read.status_code, 403)
                self.assertEqual(b_read.json()["detail"]["code"], "task_ownership_mismatch")

                # Client A refreshes token and STILL owns the task across token rotation
                rot_a = client.post(
                    "/oauth/token",
                    data={
                        "grant_type": "refresh_token",
                        "client_id": c_a["client_id"],
                        "refresh_token": tok_a["refresh_token"],
                    },
                )
                self.assertEqual(rot_a.status_code, 200)
                a_read = client.post(
                    "/mcp/call",
                    headers={"Authorization": f"Bearer {rot_a.json()['access_token']}"},
                    json={"name": "assistant_get_task_status", "arguments": {"task_id": tid}},
                )
                self.assertEqual(a_read.status_code, 200)

        # 2. Simulated Render hosted configuration (OAuth-only, read-only, static SERVER_API_TOKEN set, no MCP_API_TOKEN)
        render_host = "browser-assistant.onrender.com"
        render_store = AgentMemoryStore(Path(self.tempdir.name) / "hosted_render.db")
        render_orch = AgenticOrchestrator(store=render_store)
        hosted_env = {
            "RENDER": "true",
            "RENDER_EXTERNAL_HOSTNAME": render_host,
            "SERVER_API_TOKEN": "srv-render-synth-token",
            "AGENT_API_TOKEN": "agt-render-synth-token",
            "MCP_API_TOKEN": "",
            "AGENTIC_V3_ENABLED": "false",
            "CLOUD_BROWSER_ENABLED": "false",
            "OMNIMIND_ENABLED": "false",
            "MCP_SERVER_ENABLED": "true",
            "MCP_READ_ONLY_TOOLS_ONLY": "true",
            "MCP_OAUTH_ENABLED": "true",
            "MCP_OAUTH_ADMIN_PASSWORD": "render-oauth-synth-password",
            "RATE_LIMIT_MAX_REQUESTS": "200",
        }
        with patch.dict(os.environ, hosted_env, clear=False):
            with _build_oauth_test_client(render_orch, base_url=f"https://{render_host}") as rclient:
                base_hdrs = {"Host": render_host, "X-Forwarded-Proto": "https"}
                # Unauthenticated /mcp returns 401 + RFC 9728 WWW-Authenticate (not 503!)
                unauth = rclient.post(
                    "/mcp",
                    headers=base_hdrs,
                    json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
                )
                self.assertEqual(unauth.status_code, 401)
                self.assertIn(
                    f'resource_metadata="https://{render_host}/.well-known/oauth-protected-resource/mcp"',
                    unauth.headers.get("WWW-Authenticate", ""),
                )
                # Wrong-scope SERVER_API_TOKEN rejected on /mcp
                wrong_scope = rclient.get("/mcp/tools", headers={**base_hdrs, "Authorization": "Bearer srv-render-synth-token"})
                self.assertEqual(wrong_scope.status_code, 401)

                # Metadata discovery works without SERVER_API_TOKEN
                prm = rclient.get("/.well-known/oauth-protected-resource/mcp", headers=base_hdrs)
                self.assertEqual(prm.status_code, 200)
                self.assertEqual(prm.json()["authorization_servers"], [f"https://{render_host}"])
                self.assertTrue(prm.json()["read_only_mode"])

                asm = rclient.get("/.well-known/oauth-authorization-server", headers=base_hdrs)
                self.assertEqual(asm.status_code, 200)
                self.assertEqual(asm.json()["issuer"], f"https://{render_host}")

                # Cross-site POST to /oauth/authorize rejected with 403
                evil_post = rclient.post(
                    "/oauth/authorize",
                    headers={**base_hdrs, "Origin": "https://evil.example"},
                    data={"csrf_token": "x", "action": "approve", "admin_password": "x"},
                )
                self.assertEqual(evil_post.status_code, 403)

                # Full PKCE flow with same-origin browser POST Header succeeds on HTTPS Render domain
                _rc, rtok = _complete_pkce_flow(
                    rclient,
                    redirect_uri="https://chatgpt.com/connector_platform_oauth_redirect",
                    scope="mcp:read mcp:research offline_access",
                    admin_password="render-oauth-synth-password",
                    headers=base_hdrs,
                    post_headers={**base_hdrs, "Origin": f"https://{render_host}"},
                )
                tools_resp = rclient.get(
                    "/mcp/tools",
                    headers={**base_hdrs, "Authorization": f"Bearer {rtok['access_token']}"},
                )
                self.assertEqual(tools_resp.status_code, 200)
                self.assertEqual({t["name"] for t in tools_resp.json()["tools"]}, set(MCP_READ_ONLY_TOOL_NAMES))

                # Legacy /health still requires SERVER_API_TOKEN and stays intact
                self.assertEqual(rclient.get("/health", headers=base_hdrs).status_code, 401)
                self.assertEqual(
                    rclient.get("/health", headers={**base_hdrs, "Authorization": "Bearer srv-render-synth-token"}).status_code,
                    200,
                )

        # 3. Verify real main.app wiring end-to-end with dynamic AGENT_MEMORY_DB_PATH
        main._shared_agentic_orchestrator = None
        main_env = {
            "MCP_SERVER_ENABLED": "true",
            "MCP_READ_ONLY_TOOLS_ONLY": "true",
            "MCP_OAUTH_ENABLED": "true",
            "MCP_OAUTH_ADMIN_PASSWORD": "main-app-synth-password",
            "MCP_API_TOKEN": "",
            "AGENTIC_V3_ENABLED": "false",
            "AGENT_MEMORY_DB_PATH": str(Path(self.tempdir.name) / "main_wire.db"),
            "RATE_LIMIT_MAX_REQUESTS": "200",
        }
        with patch.dict(os.environ, main_env, clear=False):
            with TestClient(main.app, base_url="http://127.0.0.1:8000") as mclient:
                self.assertEqual(mclient.get("/mcp/tools").status_code, 401)
                _mc, mtok = _complete_pkce_flow(
                    mclient,
                    redirect_uri="https://claude.ai/api/mcp/auth_callback",
                    scope="mcp:read mcp:research offline_access",
                    admin_password="main-app-synth-password",
                )
                mtools = mclient.get("/mcp/tools", headers={"Authorization": f"Bearer {mtok['access_token']}"})
                self.assertEqual(mtools.status_code, 200)
                self.assertEqual({t["name"] for t in mtools.json()["tools"]}, set(MCP_READ_ONLY_TOOL_NAMES))


if __name__ == "__main__":
    unittest.main()
