"""Regression tests for v3.8.4 deep audit fixes."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

SERVER_DIR = Path(__file__).resolve().parent
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

import agentic_mcp
from agentic_memory import AgentMemoryStore, AgentMemoryUnavailableError
import agentic_oauth
from agentic_orchestrator import AgenticOrchestrator
from agentic_planner import _extract_json_object_text
import journal
import kev_client
import local_security
import omnimind_client


class V384BackendRegressionTests(unittest.TestCase):
    def test_local_security_handles_malformed_rate_limit_env(self):
        app = FastAPI()
        with patch.dict(
            os.environ,
            {"RATE_LIMIT_MAX_REQUESTS": "not-an-int", "RATE_LIMIT_WINDOW_SECONDS": "nan"},
            clear=False,
        ):
            local_security.install_local_guards(app)
        self.assertEqual(app.state.rate_limiter.max_requests, 120)
        self.assertEqual(app.state.rate_limiter.window_seconds, 60.0)

        app2 = FastAPI()
        with patch.dict(
            os.environ,
            {"RATE_LIMIT_MAX_REQUESTS": "-5", "RATE_LIMIT_WINDOW_SECONDS": "inf"},
            clear=False,
        ):
            local_security.install_local_guards(app2)
        self.assertEqual(app2.state.rate_limiter.max_requests, 120)
        self.assertEqual(app2.state.rate_limiter.window_seconds, 60.0)

    def test_journal_extracts_prose_wrapped_json_and_handles_non_string(self):
        app = FastAPI()
        section = " ".join(["word"] * 80)
        payload = json.dumps({key: section for key in journal.SECTIONS})
        responses = iter([
            12345,
            f"Sure, here is your reflective journal JSON:\n{payload}\nHope this helps!",
        ])

        async def fake_cloud(_messages, **_kwargs):
            return next(responses)

        with patch.object(journal, "load_syllabus", return_value={"ai": {"name": "AI", "modules": {"1": "Search"}}}):
            journal.register_journal(app, fake_cloud)
            client = TestClient(app)
            resp = client.post("/journal", json={"subject": "ai", "number": 1, "notes": "Practiced BFS"})
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(resp.json()["word_count"], 400)

    def test_kev_client_drops_non_finite_latency(self):
        async def fake_post(*_args, **_kwargs):
            return {
                "model": "kev-test",
                "latency_ms": float("nan"),
                "answers": {"mcq": {"type": "choice", "choice": "A", "confidence": 0.99}},
            }

        cfg = kev_client.KevConfig(api_url="https://kev.example.test", api_key="", model="kev-test", confidence_threshold=0.5)
        with patch.object(kev_client, "_post_systemone", side_effect=fake_post):
            res = asyncio.run(
                kev_client.classify_mcq(
                    question="Pick A",
                    context="ctx",
                    choices={"A": "One", "B": "Two"},
                    config=cfg,
                )
            )
        self.assertIsNotNone(res)
        self.assertIsNone(res.latency_ms)

    def test_omnimind_timeout_rejects_nan(self):
        with patch.dict(os.environ, {"OMNIMIND_TIMEOUT_SECONDS": "nan"}, clear=False):
            cfg = omnimind_client.load_omnimind_config()
        self.assertEqual(cfg.timeout_seconds, 10.0)

    def test_mcp_session_ttl_rejects_nan(self):
        with patch.dict(os.environ, {"MCP_SESSION_TTL_SECONDS": "nan"}, clear=False):
            self.assertEqual(agentic_mcp._mcp_session_ttl_seconds(), 1800.0)

    def test_mcp_audit_bounds_tool_name_length(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = AgentMemoryStore(Path(tmp) / "agent.db")
            audit = agentic_mcp.McpAuditStore(store)
            audit.record(tool_name="x" * 500, origin="", status="rejected", summary={"reason": "unknown_tool"})
            rows = audit.list_recent(1)
            self.assertEqual(len(rows[0]["tool_name"]), 80)

    def test_mcp_unknown_notification_returns_202_and_legacy_routes_sanitize(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = AgentMemoryStore(Path(tmp) / "agent.db")
            orch = AgenticOrchestrator(store=store)
            app = FastAPI()
            app.include_router(agentic_mcp.create_mcp_router(orchestrator_provider=lambda: orch))
            with patch.dict(
                os.environ,
                {"MCP_SERVER_ENABLED": "true", "MCP_API_TOKEN": "test-mcp-token-value-1234567890"},
                clear=False,
            ):
                client = TestClient(app)
                headers = {"Authorization": "Bearer test-mcp-token-value-1234567890"}
                init = client.post(
                    "/mcp",
                    headers=headers,
                    json={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}},
                )
                self.assertEqual(init.status_code, 200, init.text)
                sid = init.headers["Mcp-Session-Id"]
                init_ack = client.post(
                    "/mcp",
                    headers={**headers, "Mcp-Session-Id": sid, "MCP-Protocol-Version": "2025-11-25"},
                    json={"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}},
                )
                self.assertEqual(init_ack.status_code, 202)
                notif = client.post(
                    "/mcp",
                    headers={**headers, "Mcp-Session-Id": sid, "MCP-Protocol-Version": "2025-11-25"},
                    json={"jsonrpc": "2.0", "method": "notifications/unknown_event", "params": {}},
                )
                self.assertEqual(notif.status_code, 202)
                self.assertEqual(notif.text, "")

                with patch.object(agentic_mcp, "_safe_mcp_payload", wraps=agentic_mcp._safe_mcp_payload) as spy:
                    call_resp = client.post("/mcp/call", headers=headers, json={"name": "assistant_get_health", "arguments": {}})
                    rpc_resp = client.post("/mcp/rpc", headers=headers, json={"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "assistant_get_health", "arguments": {}}})
                self.assertEqual(call_resp.status_code, 200)
                self.assertEqual(rpc_resp.status_code, 200)
                self.assertGreaterEqual(spy.call_count, 2)

    def test_oauth_turso_error_redacts_body_and_signed_clients_skip_db_cap(self):
        backend = agentic_oauth._TursoOAuthBackend("https://example-db.turso.io", "fake-token")
        mock_resp = MagicMock(status_code=500, text="sensitive upstream stack trace detail")
        mock_client = MagicMock()
        mock_client.post.return_value = mock_resp
        with self.assertLogs("browser-assistant.oauth", level="WARNING"):
            with self.assertRaises(AgentMemoryUnavailableError) as ctx:
                backend._post_pipeline(mock_client, [{"type": "execute", "stmt": {"sql": "SELECT 1", "args": []}}])
        self.assertNotIn("sensitive upstream stack trace", str(ctx.exception))

        with tempfile.TemporaryDirectory() as tmp:
            store = AgentMemoryStore(Path(tmp) / "oauth.db")
            oauth = agentic_oauth.McpOAuthStore(store)
            oauth.initialize()
            with patch.dict(
                os.environ,
                {"MCP_OAUTH_ENABLED": "true", "MCP_SERVER_ENABLED": "true", "MCP_OAUTH_ADMIN_PASSWORD": "test-oauth-admin-pass-123456"},
                clear=False,
            ):
                for idx in range(3):
                    reg = oauth.register_client(
                        agentic_oauth.ClientRegistrationRequest(
                            client_name=f"Signed Client {idx}",
                            redirect_uris=["https://chatgpt.com/connector_platform_oauth_redirect"],
                            token_endpoint_auth_method="none",
                        )
                    )
                    self.assertTrue(reg["client_id"].startswith("ba_c1_"))
                    self.assertIsNotNone(oauth.get_client(reg["client_id"]))
                with store._connect() as conn:
                    count = conn.execute("SELECT COUNT(*) FROM mcp_oauth_clients").fetchone()[0]
                self.assertEqual(count, 0)

    def test_oauth_body_limit_and_revoke_content_type(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = AgentMemoryStore(Path(tmp) / "oauth.db")
            app = FastAPI()
            app.include_router(agentic_oauth.create_mcp_oauth_router(store))
            with patch.dict(
                os.environ,
                {"MCP_SERVER_ENABLED": "true", "MCP_OAUTH_ENABLED": "true", "MCP_OAUTH_ADMIN_PASSWORD": "test-oauth-admin-pass-123456"},
                clear=False,
            ):
                client = TestClient(app)
                oversized = client.post("/oauth/register", content=b"x" * (agentic_oauth._MAX_OAUTH_BODY_BYTES + 1), headers={"Content-Type": "application/json"})
                self.assertEqual(oversized.status_code, 413)
                bad_ct = client.post("/oauth/revoke", content=b"{}", headers={"Content-Type": "application/json"})
                self.assertEqual(bad_ct.status_code, 400)
                big_tok = client.post("/oauth/token", content=b"a=" + b"1" * agentic_oauth._MAX_OAUTH_BODY_BYTES, headers={"Content-Type": "application/x-www-form-urlencoded"})
                self.assertEqual(big_tok.status_code, 413)

    def test_orchestrator_clears_pending_recovery_on_cancel(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = AgentMemoryStore(Path(tmp) / "agent.db")
            orch = AgenticOrchestrator(store=store)
            task = store.create_task(
                goal="Summarize page",
                page_url="http://127.0.0.1:8000/",
                state="PAUSED",
                privacy_mode="local_only",
                plan={"goal": "Summarize page", "origin": "http://127.0.0.1:8000", "steps": []},
                metadata={"recovery_pending": True, "pending_recovery": {"category": "REQUIRES_REPLANNING"}},
            )
            cancelled = orch.cancel_task(task["id"])
            self.assertEqual(cancelled["state"], "CANCELLED")
            self.assertFalse(cancelled["metadata"]["recovery_pending"])
            self.assertIsNone(cancelled["metadata"]["pending_recovery"])

    def test_planner_extracts_prose_wrapped_json_object(self):
        raw = 'Here is the requested plan:\n{"goal":"Read","origin":"http://127.0.0.1:8000","steps":[]}\nDone.'
        self.assertEqual(json.loads(_extract_json_object_text(raw))["goal"], "Read")


if __name__ == "__main__":
    unittest.main()
