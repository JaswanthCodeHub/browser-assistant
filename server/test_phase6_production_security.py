"""Phase 6 regression tests for live-config security hardening, Render readiness, RFC 9728 MCP metadata, and laptop-off isolation."""
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from agentic_mcp import (
    _require_owned_task,
    create_mcp_router,
    create_mcp_well_known_router,
    execute_mcp_tool,
)
from agentic_memory import AgentMemoryStore
from agentic_orchestrator import AgenticOrchestrator, CreateTaskRequest, create_agentic_router
from agentic_router import AgenticModelRouter, PrivacyPolicyError, RouteRequest, is_ollama_host_local
from local_security import install_local_guards
import main
from omnimind_client import OmniMindConfig, OmniMindStdioClient


def _build_hosted_app(orch: AgenticOrchestrator, *, groq_configured_provider=lambda: False, groq_caller=None) -> FastAPI:
    app = FastAPI()
    install_local_guards(
        app,
        allow_extension_cors=True,
        scoped_token_prefixes={
            "/agent": ("AGENT_API_TOKEN", "AGENTIC_V3_ENABLED", "Agentic"),
            "/mcp": ("MCP_API_TOKEN", "MCP_SERVER_ENABLED", "MCP"),
        },
    )
    app.include_router(
        create_agentic_router(
            orchestrator_provider=lambda: orch,
            groq_configured_provider=groq_configured_provider,
            groq_caller=groq_caller,
        )
    )
    app.include_router(
        create_mcp_router(
            orchestrator_provider=lambda: orch,
            groq_configured_provider=groq_configured_provider,
            groq_caller=groq_caller,
        )
    )
    app.include_router(create_mcp_well_known_router())
    return app


class Phase6ProductionSecurityTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        # These security workflows use mocked providers, not a real local model.
        # Keep unrelated host memory pressure from changing their route/HTTP results.
        ram = patch("agentic_orchestrator.get_available_ram_mb", return_value=4096)
        ram.start()
        self.addCleanup(ram.stop)
        self._tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self._tmp.name) / "agent_memory.db"
        self.hist_path = Path(self._tmp.name) / "scan_history.db"
        self.store = AgentMemoryStore(self.db_path)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_01_ollama_host_loopback_enforced_for_local_only_privacy(self):
        with patch.dict(os.environ, {"OLLAMA_HOST": ""}, clear=False):
            self.assertTrue(is_ollama_host_local()[0])

        with patch.dict(os.environ, {"OLLAMA_HOST": "http://127.0.0.1:11434"}, clear=False):
            self.assertTrue(is_ollama_host_local()[0])
            dec = AgenticModelRouter().select(RouteRequest(privacy_mode="local_only"))
            self.assertEqual(dec.provider, "ollama")
            self.assertFalse(dec.allow_cloud)

        with patch.dict(os.environ, {"OLLAMA_HOST": "https://remote-tunnel.ngrok-free.dev"}, clear=False):
            self.assertFalse(is_ollama_host_local()[0])
            router = AgenticModelRouter()
            with self.assertRaises(PrivacyPolicyError):
                router.select(RouteRequest(privacy_mode="local_only"))

            fallback_dec = router.select(RouteRequest(privacy_mode="cloud_allowed", groq_configured=False))
            self.assertEqual(fallback_dec.provider, "ollama")
            self.assertTrue(fallback_dec.allow_cloud)

        with patch.dict(os.environ, {"OLLAMA_HOST": "http://host.docker.internal:11434", "AGENT_TRUST_DOCKER_HOST_OLLAMA": "false"}, clear=False):
            self.assertFalse(is_ollama_host_local()[0])
        with patch.dict(os.environ, {"OLLAMA_HOST": "http://host.docker.internal:11434", "AGENT_TRUST_DOCKER_HOST_OLLAMA": "true"}, clear=False):
            self.assertTrue(is_ollama_host_local()[0])

    async def test_02_mcp_ownership_blocks_extension_ui_tasks_and_stateless_session_bypass(self):
        env = {
            "AGENTIC_V3_ENABLED": "true",
            "MCP_SERVER_ENABLED": "true",
            "SERVER_API_TOKEN": "p6-srv-secret",
            "AGENT_API_TOKEN": "p6-agt-secret",
            "MCP_API_TOKEN": "p6-mcp-secret",
            "AGENT_MEMORY_DB_PATH": str(self.db_path),
            "HISTORY_DB_PATH": str(self.hist_path),
            "RENDER_EXTERNAL_HOSTNAME": "assistant-p6.onrender.com",
        }
        with patch.dict(os.environ, env, clear=False):
            orch = AgenticOrchestrator(store=self.store)
            app = _build_hosted_app(orch)
            client = TestClient(app, base_url="https://assistant-p6.onrender.com")
            if True:
                # Extension UI authorizes origin on backend then creates a task
                self.assertEqual(
                    client.post(
                        "/agent/origins",
                        headers={"Authorization": "Bearer p6-agt-secret"},
                        json={"origin": "http://127.0.0.1:8000", "trusted_user_gesture": True},
                    ).status_code,
                    200,
                )
                ext_task = client.post(
                    "/agent/plan",
                    headers={"Authorization": "Bearer p6-agt-secret"},
                    json={
                        "goal": "Summarize page headings",
                        "url": "http://127.0.0.1:8000/practice",
                        "dom_snapshot": {"elements": [{"tag": "h1", "text": "Title"}]},
                        "use_omnimind_memory": False,
                        "use_plan_cache": False,
                    },
                )
                self.assertEqual(ext_task.status_code, 200, ext_task.text)
                ext_tid = ext_task.json()["id"]
                self.assertEqual(ext_task.json()["metadata"].get("task_origin_actor"), "extension_ui")

                # MCP Session A initializes
                init_a = client.post(
                    "/mcp",
                    headers={"Authorization": "Bearer p6-mcp-secret", "Accept": "application/json"},
                    json={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25", "clientInfo": {"name": "a", "version": "1"}}},
                )
                self.assertEqual(init_a.status_code, 200)
                sid_a = init_a.headers["Mcp-Session-Id"]
                hdr_a = {
                    "Authorization": "Bearer p6-mcp-secret",
                    "Mcp-Session-Id": sid_a,
                    "MCP-Protocol-Version": "2025-11-25",
                    "Accept": "application/json",
                }
                client.post("/mcp", headers=hdr_a, json={"jsonrpc": "2.0", "method": "notifications/initialized"})

                # MCP cannot read or cancel the extension UI task
                steal_ext = client.post(
                    "/mcp",
                    headers=hdr_a,
                    json={"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "assistant_get_task_status", "arguments": {"task_id": ext_tid}}},
                )
                self.assertTrue(steal_ext.json()["result"]["isError"])
                self.assertEqual(steal_ext.json()["result"]["structuredContent"]["code"], "task_ownership_mismatch")

                # Notification cancel spoof against extension UI task must NOT cancel it
                cancel_spoof = client.post(
                    "/mcp",
                    headers=hdr_a,
                    json={"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"taskId": ext_tid}},
                )
                self.assertEqual(cancel_spoof.status_code, 202)
                self.assertEqual(orch.store.get_task(ext_tid)["state"], "AWAITING_APPROVAL")

                # Session A creates its own MCP task
                mcp_plan = client.post(
                    "/mcp",
                    headers=hdr_a,
                    json={
                        "jsonrpc": "2.0", "id": 3, "method": "tools/call",
                        "params": {
                            "name": "assistant_propose_plan",
                            "arguments": {
                                "goal": "Summarize practice instructions",
                                "url": "http://127.0.0.1:8000/practice",
                                "dom_snapshot": {"elements": [{"tag": "p", "text": "Guide"}]},
                            },
                        },
                    },
                )
                mcp_tid = mcp_plan.json()["result"]["structuredContent"]["id"]

                # Stateless 2026-07-28 without session ID MUST NOT bypass Session A ownership
                stateless = client.post(
                    "/mcp",
                    headers={
                        "Authorization": "Bearer p6-mcp-secret",
                        "MCP-Protocol-Version": "2026-07-28",
                        "Accept": "application/json",
                    },
                    json={"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "assistant_get_task_status", "arguments": {"task_id": mcp_tid}}},
                )
                self.assertTrue(stateless.json()["result"]["isError"])
                self.assertEqual(stateless.json()["result"]["structuredContent"]["code"], "task_ownership_mismatch")

                # Session B (same token) sending notifications/cancelled MUST NOT cancel Session A task
                init_b = client.post(
                    "/mcp",
                    headers={"Authorization": "Bearer p6-mcp-secret", "Accept": "application/json"},
                    json={"jsonrpc": "2.0", "id": 10, "method": "initialize", "params": {"protocolVersion": "2025-11-25", "clientInfo": {"name": "b", "version": "1"}}},
                )
                sid_b = init_b.headers["Mcp-Session-Id"]
                hdr_b = {
                    "Authorization": "Bearer p6-mcp-secret",
                    "Mcp-Session-Id": sid_b,
                    "MCP-Protocol-Version": "2025-11-25",
                    "Accept": "application/json",
                }
                client.post("/mcp", headers=hdr_b, json={"jsonrpc": "2.0", "method": "notifications/initialized"})
                client.post(
                    "/mcp",
                    headers=hdr_b,
                    json={"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"taskId": mcp_tid}},
                )
                self.assertEqual(orch.store.get_task(mcp_tid)["state"], "AWAITING_APPROVAL")

                # Verify real main.app wiring on loopback rejects cross-extension MCP access cleanly too
                main._shared_agentic_orchestrator = orch
                prev_shared = None
                try:
                    loop_client = TestClient(main.app, base_url="http://127.0.0.1:8000")
                    self.assertEqual(loop_client.get("/.well-known/oauth-protected-resource/mcp").status_code, 200)
                finally:
                    main._shared_agentic_orchestrator = prev_shared

    def test_03_rfc9728_metadata_and_render_bind_resolution(self):
        with patch.dict(os.environ, {}, clear=False):
            for k in ("SERVER_HOST", "SERVER_PORT", "PORT", "RENDER", "RENDER_EXTERNAL_HOSTNAME", "KOYEB_PUBLIC_DOMAIN"):
                os.environ.pop(k, None)
            self.assertEqual(main.resolve_server_bind(), ("127.0.0.1", 8000))

        with patch.dict(
            os.environ,
            {"RENDER": "true", "RENDER_EXTERNAL_HOSTNAME": "ba-cloud.onrender.com", "PORT": "10000"},
            clear=False,
        ):
            os.environ.pop("SERVER_HOST", None)
            os.environ.pop("SERVER_PORT", None)
            self.assertEqual(main.resolve_server_bind(), ("0.0.0.0", 10000))

        with patch.dict(
            os.environ,
            {
                "RENDER_EXTERNAL_HOSTNAME": "ba-cloud.onrender.com",
                "SERVER_API_TOKEN": "srv-r-1",
                "MCP_SERVER_ENABLED": "true",
                "MCP_API_TOKEN": "mcp-r-2",
                "MCP_OAUTH_ISSUER": "https://auth.example.test",
            },
            clear=False,
        ):
            orch = AgenticOrchestrator(store=self.store)
            app = _build_hosted_app(orch)
            client = TestClient(app, base_url="https://ba-cloud.onrender.com")
            for ep in ("/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"):
                resp = client.get(ep)
                self.assertEqual(resp.status_code, 200)
                body = resp.json()
                self.assertEqual(body["resource"], "https://ba-cloud.onrender.com/mcp")
                self.assertEqual(body["authorization_servers"], ["https://auth.example.test"])

            unauth = client.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
            self.assertEqual(unauth.status_code, 401)
            www_auth = unauth.headers.get("www-authenticate", "")
            self.assertIn('realm="browser-assistant-mcp"', www_auth)
            self.assertIn('resource_metadata="https://ba-cloud.onrender.com/.well-known/oauth-protected-resource/mcp"', www_auth)

            # Extension CORS preflight allowed on verified extension origin when enabled
            ext_orig = "chrome-extension://" + "a" * 32
            opt = client.options("/mcp", headers={"Origin": ext_orig})
            self.assertEqual(opt.status_code, 204)
            self.assertEqual(opt.headers.get("access-control-allow-origin"), ext_orig)

            # Evil origin rejected
            self.assertEqual(client.options("/mcp", headers={"Origin": "https://evil.example"}).status_code, 403)

    async def test_04_omnimind_case_and_separator_me_exclusion(self):
        cfg = OmniMindConfig(
            enabled=True,
            node_path="C:\\node\\node.exe",
            bridge_path="C:\\OmniMind\\packages\\bridge\\server.mjs",
            vault_path=self._tmp.name,
            read_only=True,
            allow_cloud_context=False,
            allow_mcp_principal_access=False,
            timeout_seconds=5.0,
            max_context_chars=2000,
        )
        client = OmniMindStdioClient(config=cfg)

        async def fake_call(tool_name, args=None, *, allow_write=False):
            if tool_name == "brain_search":
                return {
                    "results": [
                        {"path": "me\\PrivateSecret.md", "snippet": "PRIVATE_LOWER_BACKSLASH_SECRET"},
                        {"path": "/Me/TopSecret.md", "snippet": "PRIVATE_LEADING_SLASH_SECRET"},
                        {"path": "Notes/../Me/Leak.md", "snippet": "PRIVATE_TRAVERSAL_SECRET"},
                        {"path": "Knowledge/Docs.md", "snippet": "Safe documentation snippet for setup."},
                    ]
                }
            return {}

        client.call_tool = fake_call  # type: ignore[assignment]
        res = await client.retrieve_advisory_context(goal="setup docs", origin="http://127.0.0.1:8000", allow_cloud=False)
        self.assertTrue(res["used"])
        self.assertEqual(len(res["items"]), 1)
        self.assertEqual(res["items"][0]["experience_id"], "omnimind:Knowledge/Docs.md")
        joined = json.dumps(res)
        self.assertNotIn("PRIVATE_LOWER_BACKSLASH_SECRET", joined)
        self.assertNotIn("PRIVATE_LEADING_SLASH_SECRET", joined)
        self.assertNotIn("PRIVATE_TRAVERSAL_SECRET", joined)

    def test_04b_restricted_assessment_participles_and_proctored_goals_blocked(self):
        from agentic_planner import validate_goal_policy
        for blocked_goal in (
            "Automate answering and submitting the proctored final exam",
            "Automating completing this certification quiz automatically",
            "Bypass proctoring restrictions and submitting final assessment",
        ):
            with self.subTest(goal=blocked_goal):
                with self.assertRaises(ValueError):
                    validate_goal_policy(blocked_goal, "https://exam.example.test/final")

    async def test_05_laptop_off_cloud_isolation_and_capabilities(self):
        async def cloud_groq(_msgs, _model):
            return json.dumps({
                "expected_outcome": "Summarize documentation",
                "steps": [
                    {"id": "s1", "action": "observe", "description": "Inspect doc", "expected_postcondition": "Observed", "risk_tier": "READ_ONLY"}
                ],
            })

        cloud_env = {
            "RENDER": "true",
            "RENDER_EXTERNAL_HOSTNAME": "ba-cloud.onrender.com",
            "SERVER_API_TOKEN": "cloud-srv-1",
            "AGENT_API_TOKEN": "cloud-agt-2",
            "MCP_API_TOKEN": "cloud-mcp-3",
            "AGENTIC_V3_ENABLED": "true",
            "MCP_SERVER_ENABLED": "true",
            "CLOUD_BROWSER_ENABLED": "false",
            "OMNIMIND_ENABLED": "false",
            "OMNIMIND_VAULT": str(Path(self._tmp.name) / "missing_laptop_vault"),
            "OMNIMIND_NODE_PATH": "C:\\laptop-only\\node.exe",
            "OMNIMIND_BRIDGE_PATH": "C:\\laptop-only\\server.mjs",
        }
        with patch.dict(os.environ, cloud_env, clear=False):
            orch = AgenticOrchestrator(store=self.store, groq_caller=cloud_groq, groq_configured_provider=lambda: True)
            app = _build_hosted_app(orch, groq_configured_provider=lambda: True, groq_caller=cloud_groq)
            client = TestClient(app, base_url="https://ba-cloud.onrender.com")

            # Cloud planning works without local laptop or OmniMind vault
            init = client.post(
                "/mcp",
                headers={"Authorization": "Bearer cloud-mcp-3", "Accept": "application/json"},
                json={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25", "clientInfo": {"name": "cloud-mcp", "version": "1.0"}}},
            )
            sid = init.headers["Mcp-Session-Id"]
            hdr = {"Authorization": "Bearer cloud-mcp-3", "Mcp-Session-Id": sid, "MCP-Protocol-Version": "2025-11-25", "Accept": "application/json"}
            client.post("/mcp", headers=hdr, json={"jsonrpc": "2.0", "method": "notifications/initialized"})

            omni = client.get("/agent/memory/omnimind/health", headers={"Authorization": "Bearer cloud-agt-2"})
            self.assertEqual(omni.status_code, 200)
            self.assertFalse(omni.json()["enabled"])
            self.assertTrue(omni.json()["sqlite_authoritative"])
            self.assertTrue(OmniMindStdioClient().status_snapshot()["hosted_backend_detected"])

            # Cloud MCP planning works with isolated cloud SQLite and Groq while local OmniMind & laptop Chrome are absent
            plan_res = client.post(
                "/mcp",
                headers=hdr,
                json={
                    "jsonrpc": "2.0", "id": 2, "method": "tools/call",
                    "params": {
                        "name": "assistant_propose_plan",
                        "arguments": {"goal": "Summarize the public guide", "url": "https://docs.example.test/guide"},
                    },
                },
            )
            self.assertFalse(plan_res.json()["result"]["isError"])
            sc = plan_res.json()["result"]["structuredContent"]
            self.assertEqual(sc["state"], "AWAITING_APPROVAL")
            tid = sc["id"]

            # Live local laptop Chrome observation and step execution cleanly fail closed when laptop is off
            obs_off = client.post(
                "/mcp",
                headers=hdr,
                json={"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "assistant_request_browser_observation", "arguments": {"url": "https://docs.example.test/guide"}}},
            )
            self.assertTrue(obs_off.json()["result"]["isError"])
            self.assertEqual(obs_off.json()["result"]["structuredContent"]["code"], "browser_session_unavailable")

            exec_off = client.post(
                "/mcp",
                headers=hdr,
                json={"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "assistant_run_approved_step", "arguments": {"task_id": tid, "step_id": "s1", "origin": "https://docs.example.test", "trusted_user_approval": True}}},
            )
            self.assertTrue(exec_off.json()["result"]["isError"])
            self.assertEqual(exec_off.json()["result"]["structuredContent"]["code"], "browser_approval_required")

            # Clean cancellation still works on cloud
            cxl = client.post(
                "/mcp",
                headers=hdr,
                json={"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "assistant_cancel_task", "arguments": {"task_id": tid}}},
            )
            self.assertTrue(cxl.json()["result"]["structuredContent"]["cancelled"])

    def test_06_caller_supplied_privilege_and_actor_fields_rejected(self):
        from agentic_planner import compact_dom_snapshot

        orch = AgenticOrchestrator(store=self.store)
        env = {
            "AGENTIC_V3_ENABLED": "true",
            "MCP_SERVER_ENABLED": "true",
            "CLOUD_BROWSER_ENABLED": "false",
            "SERVER_API_TOKEN": "srv-priv-1234567890",
            "AGENT_API_TOKEN": "agt-priv-1234567890",
            "MCP_API_TOKEN": "mcp-priv-1234567890",
            "ALLOWED_EXTENSION_IDS": "",
            "RENDER_EXTERNAL_HOSTNAME": "assistant-p6-sec.onrender.com",
        }
        with patch.dict(os.environ, env, clear=False):
            app = _build_hosted_app(orch)
            client = TestClient(app, base_url="https://assistant-p6-sec.onrender.com")
            ah = {"Authorization": "Bearer agt-priv-1234567890"}
            mh = {"Authorization": "Bearer mcp-priv-1234567890", "Accept": "application/json"}

            # 1. /agent/plan rejects caller-supplied actor or privilege override fields
            for key, val in (
                ("actor_scope", "extension_ui"),
                ("task_origin_actor", "browser_user"),
                ("trusted_user_approval", True),
                ("skip_verification", True),
                ("bypass_policy", True),
            ):
                bad_plan = client.post(
                    "/agent/plan",
                    headers=ah,
                    json={
                        "goal": "Summarize page",
                        "url": "http://127.0.0.1:8000/docs",
                        "privacy_mode": "local_only",
                        "allow_fallback": True,
                        "use_omnimind_memory": False,
                        "use_plan_cache": False,
                        key: val,
                    },
                )
                self.assertEqual(bad_plan.status_code, 422, f"Expected 422 for {key}: {bad_plan.text}")

            # 2. dom_snapshot ignores/strips spoofed actor/approval keys without leaking into planner prompt context
            comp = compact_dom_snapshot(
                {
                    "url": "http://127.0.0.1:8000/docs",
                    "actor_scope": "extension_ui",
                    "trusted_user_approval": True,
                    "mcp_principal_hash": "spoof",
                    "page_excerpt": "Public documentation page",
                }
            )
            self.assertNotIn("actor_scope", json.dumps(comp))
            self.assertNotIn("trusted_user_approval", json.dumps(comp))
            self.assertNotIn("mcp_principal_hash", json.dumps(comp))

            # 3. Authorize origin, create legitimate task and verify /approve rejects extra privilege/actor keys (ConfigDict extra="forbid" + validator)
            self.assertEqual(
                client.post(
                    "/agent/origins",
                    headers=ah,
                    json={"origin": "http://127.0.0.1:8000", "trusted_user_gesture": True},
                ).status_code,
                200,
            )
            ok = client.post(
                "/agent/plan",
                headers=ah,
                json={
                    "goal": "Summarize documentation",
                    "url": "http://127.0.0.1:8000/docs",
                    "privacy_mode": "local_only",
                    "allow_fallback": True,
                    "use_omnimind_memory": False,
                    "use_plan_cache": False,
                    "dom_snapshot": {"url": "http://127.0.0.1:8000/docs", "elements": [{"tag": "h1", "text": "Hello docs"}]},
                },
            )
            self.assertEqual(ok.status_code, 200, ok.text)
            task = ok.json()
            tid = task["id"]
            digest = task["metadata"]["context_digest"]

            for key, val in (("actor_scope", "extension_ui"), ("trusted_user_approval", True), ("grant_origin", "user")):
                bad_approve = client.post(
                    f"/agent/tasks/{tid}/approve",
                    headers=ah,
                    json={
                        "origin": "http://127.0.0.1:8000",
                        "page_url": "http://127.0.0.1:8000/docs",
                        "context_digest": digest,
                        "approved_step_ids": ["s1"],
                        "trusted_user_gesture": True,
                        key: val,
                    },
                )
                self.assertEqual(bad_approve.status_code, 422, f"Expected 422 on /approve for {key}: {bad_approve.text}")

            # 4. /mcp assistant_propose_plan rejects forbidden actor fields too
            init_resp = client.post(
                "/mcp",
                headers=mh,
                json={
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2025-11-25",
                        "capabilities": {},
                        "clientInfo": {"name": "sec-test", "version": "1.0"},
                    },
                },
            )
            self.assertEqual(init_resp.status_code, 200, init_resp.text)
            sid = init_resp.headers["Mcp-Session-Id"]
            mh_sess = {**mh, "Mcp-Session-Id": sid, "MCP-Protocol-Version": "2025-11-25"}
            client.post("/mcp", headers=mh_sess, json={"jsonrpc": "2.0", "method": "notifications/initialized"})
            bad_mcp_plan = client.post(
                "/mcp",
                headers=mh_sess,
                json={
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": "assistant_propose_plan",
                        "arguments": {
                            "goal": "Summarize page",
                            "url": "http://127.0.0.1:8000/docs",
                            "actor_scope": "extension_ui",
                        },
                    },
                },
            )
            self.assertIn(bad_mcp_plan.status_code, (200, 400), bad_mcp_plan.text)
            payload = bad_mcp_plan.json()
            if bad_mcp_plan.status_code == 200:
                self.assertTrue(payload.get("result", {}).get("isError", False), payload)
            else:
                self.assertIn("error", payload)
            # Only the legitimate extension task exists (spoofed MCP plan never persisted)
            self.assertEqual(len(self.store.list_tasks()), 1)

    async def test_07_zero_preauth_state_disclosure_and_principal_task_id_isolation(self):
        orch = AgenticOrchestrator(store=self.store)
        env = {
            "AGENTIC_V3_ENABLED": "true",
            "MCP_SERVER_ENABLED": "true",
            "CLOUD_BROWSER_ENABLED": "false",
            "SERVER_API_TOKEN": "srv-disclose-1234567890",
            "AGENT_API_TOKEN": "agt-disclose-1234567890",
            "MCP_API_TOKEN": "mcp-owner-1234567890",
            "ALLOWED_EXTENSION_IDS": "",
            "RENDER_EXTERNAL_HOSTNAME": "assistant-p6-sec.onrender.com",
        }
        with patch.dict(os.environ, env, clear=False):
            app = _build_hosted_app(orch)
            # 1. Cross-principal task_id & idempotency_key isolation in orchestrator
            t1 = await orch.create_and_plan_async(
                CreateTaskRequest(
                    task_id="shared_task_id_01",
                    idempotency_key="shared_idem_01",
                    goal="Read docs page",
                    url="https://docs.python.org/3/",
                    privacy_mode="local_only",
                    allow_fallback=True,
                    use_omnimind_memory=False,
                    use_plan_cache=False,
                ),
                task_origin_actor="mcp_client",
                principal_hash="principal_owner_a",
            )
            self.assertEqual(t1["id"], "shared_task_id_01")

            with self.assertRaises(HTTPException) as dup_ctx:
                await orch.create_and_plan_async(
                    CreateTaskRequest(
                        task_id="shared_task_id_01",
                        goal="Collide task id",
                        url="https://docs.python.org/3/",
                        privacy_mode="local_only",
                        allow_fallback=True,
                        use_omnimind_memory=False,
                        use_plan_cache=False,
                    ),
                    task_origin_actor="mcp_client",
                    principal_hash="principal_owner_b",
                )
            self.assertEqual(dup_ctx.exception.status_code, 409)
            self.assertEqual(dup_ctx.exception.detail["code"], "duplicate_task")

            t2_idem = await orch.create_and_plan_async(
                CreateTaskRequest(
                    idempotency_key="shared_idem_01",
                    goal="Read docs page",
                    url="https://docs.python.org/3/",
                    privacy_mode="local_only",
                    allow_fallback=True,
                    use_omnimind_memory=False,
                    use_plan_cache=False,
                ),
                task_origin_actor="mcp_client",
                principal_hash="principal_owner_b",
            )
            self.assertNotEqual(t2_idem["id"], "shared_task_id_01")

            client = TestClient(app, base_url="https://assistant-p6-sec.onrender.com")
            ah = {"Authorization": "Bearer agt-disclose-1234567890"}
            mh = {"Authorization": "Bearer mcp-owner-1234567890", "Accept": "application/json"}

            def _init_mcp():
                r = client.post(
                    "/mcp",
                    headers=mh,
                    json={
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "initialize",
                        "params": {
                            "protocolVersion": "2025-11-25",
                            "capabilities": {},
                            "clientInfo": {"name": "c", "version": "1.0"},
                        },
                    },
                )
                self.assertEqual(r.status_code, 200, r.text)
                hdrs = {**mh, "Mcp-Session-Id": r.headers["Mcp-Session-Id"], "MCP-Protocol-Version": "2025-11-25"}
                client.post("/mcp", headers=hdrs, json={"jsonrpc": "2.0", "method": "notifications/initialized"})
                return hdrs

            s1 = _init_mcp()
            s2 = _init_mcp()

            # Session 1 creates two MCP tasks: one stays AWAITING_APPROVAL, one becomes CANCELLED
            p1 = client.post(
                "/mcp",
                headers=s1,
                json={
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": "assistant_propose_plan",
                        "arguments": {
                            "goal": "Read docs one",
                            "url": "https://docs.python.org/3/",
                            "privacy_mode": "local_only",
                        },
                    },
                },
            )
            self.assertEqual(p1.status_code, 200)
            self.assertFalse(p1.json()["result"].get("isError", False), p1.text)
            tid_awaiting = p1.json()["result"]["structuredContent"]["id"]

            p1_cxl = client.post(
                "/mcp",
                headers=s1,
                json={
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": {
                        "name": "assistant_propose_plan",
                        "arguments": {
                            "goal": "Read docs two",
                            "url": "https://docs.python.org/3/",
                            "privacy_mode": "local_only",
                        },
                    },
                },
            )
            tid_cancelled = p1_cxl.json()["result"]["structuredContent"]["id"]
            client.post(
                "/mcp",
                headers=s1,
                json={"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "assistant_cancel_task", "arguments": {"task_id": tid_cancelled}}},
            )

            # Session 2 probes both tasks via assistant_run_approved_step -> MUST receive identical task_ownership_mismatch
            probe1 = client.post(
                "/mcp",
                headers=s2,
                json={
                    "jsonrpc": "2.0",
                    "id": 5,
                    "method": "tools/call",
                    "params": {
                        "name": "assistant_run_approved_step",
                        "arguments": {
                            "task_id": tid_awaiting,
                            "step_id": "s1",
                            "origin": "https://docs.python.org",
                            "trusted_user_approval": True,
                        },
                    },
                },
            )
            probe2 = client.post(
                "/mcp",
                headers=s2,
                json={
                    "jsonrpc": "2.0",
                    "id": 6,
                    "method": "tools/call",
                    "params": {
                        "name": "assistant_run_approved_step",
                        "arguments": {
                            "task_id": tid_cancelled,
                            "step_id": "s1",
                            "origin": "https://docs.python.org",
                            "trusted_user_approval": True,
                        },
                    },
                },
            )
            self.assertEqual(probe1.json()["result"]["structuredContent"]["code"], "task_ownership_mismatch")
            self.assertEqual(probe2.json()["result"]["structuredContent"]["code"], "task_ownership_mismatch")

            # Cross-origin /approve on CANCELLED task returns 403 origin_mismatch BEFORE 409 state conflict
            self.assertEqual(
                client.post(
                    "/agent/origins",
                    headers=ah,
                    json={"origin": "https://example.org", "trusted_user_gesture": True},
                ).status_code,
                200,
            )
            ext_task = client.post(
                "/agent/plan",
                headers=ah,
                json={
                    "goal": "Summarize page",
                    "url": "https://example.org/a",
                    "privacy_mode": "local_only",
                    "allow_fallback": True,
                    "use_omnimind_memory": False,
                    "use_plan_cache": False,
                },
            ).json()
            client.post(f"/agent/tasks/{ext_task['id']}/cancel", headers=ah, json={"reason": "test"})
            cross_origin_approve = client.post(
                f"/agent/tasks/{ext_task['id']}/approve",
                headers=ah,
                json={
                    "origin": "https://evil.example.net",
                    "page_url": "https://example.org/a",
                    "context_digest": ext_task["metadata"]["context_digest"],
                    "approved_step_ids": ["s1"],
                    "trusted_user_gesture": True,
                },
            )
            self.assertEqual(cross_origin_approve.status_code, 403)
            self.assertEqual(cross_origin_approve.json()["detail"]["code"], "origin_mismatch")

    def test_08_browser_session_ownership_enforced(self):
        self.store.upsert_browser_session(
            browser_session_id="bs_priv_1",
            page_url="https://docs.python.org/3/",
            dom_digest="abc123",
            summary={"title": "Docs"},
            principal_hash="principal_a",
        )
        # Same principal succeeds
        own = self.store.get_active_browser_session("https://docs.python.org", principal_hash="principal_a")
        self.assertIsNotNone(own)
        self.assertEqual(own["browser_session_id"], "bs_priv_1")

        # Foreign principal cannot see, hijack, or delete the session
        self.assertIsNone(self.store.get_active_browser_session("https://docs.python.org", principal_hash="principal_b"))
        with self.assertRaises(PermissionError):
            self.store.upsert_browser_session(
                browser_session_id="bs_priv_1",
                page_url="https://evil.example/",
                dom_digest="hijack",
                summary={"title": "Evil"},
                principal_hash="principal_b",
            )
        self.assertFalse(self.store.delete_browser_session("bs_priv_1", principal_hash="principal_b"))
        self.assertIsNotNone(self.store.get_active_browser_session("https://docs.python.org", principal_hash="principal_a"))

        # Original principal can delete cleanly
        self.assertTrue(self.store.delete_browser_session("bs_priv_1", principal_hash="principal_a"))
        self.assertIsNone(self.store.get_active_browser_session("https://docs.python.org", principal_hash="principal_a"))

    def test_09_trusted_proxy_headers_and_exact_render_host_matching(self):
        orch = AgenticOrchestrator(store=self.store)
        with patch.dict(
            os.environ,
            {
                "MCP_SERVER_ENABLED": "true",
                "MCP_API_TOKEN": "mcp-proxy-1234567890",
                "RENDER": "",
                "RENDER_EXTERNAL_HOSTNAME": "",
                "KOYEB_PUBLIC_DOMAIN": "",
                "TRUST_PROXY_HEADERS": "false",
            },
            clear=False,
        ):
            app_local = _build_hosted_app(orch)
            client = TestClient(app_local, base_url="http://127.0.0.1:8000")
            res_untrusted = client.get(
                "/.well-known/oauth-protected-resource/mcp",
                headers={"X-Forwarded-Proto": "https"},
            )
            self.assertEqual(res_untrusted.status_code, 200)
            self.assertEqual(res_untrusted.json()["resource"], "http://127.0.0.1:8000/mcp")

            # Spoofed Render-like / Koyeb-like substring hosts are rejected with 400
            for evil_host in ("ba-cloud.onrender.com.evil.test", "ba-cloud.koyeb.app.evil.test"):
                res_spoof = client.get(
                    "/.well-known/oauth-protected-resource/mcp",
                    headers={"Host": evil_host},
                )
                self.assertEqual(res_spoof.status_code, 400, evil_host)

        with patch.dict(
            os.environ,
            {
                "MCP_SERVER_ENABLED": "true",
                "SERVER_API_TOKEN": "srv-proxy-1234567890",
                "MCP_API_TOKEN": "mcp-proxy-1234567890",
                "RENDER": "true",
                "RENDER_EXTERNAL_HOSTNAME": "ba-cloud.onrender.com",
            },
            clear=False,
        ):
            app_render = _build_hosted_app(orch)
            client = TestClient(app_render, base_url="http://ba-cloud.onrender.com")
            res_trusted = client.get(
                "/.well-known/oauth-protected-resource/mcp",
                headers={"X-Forwarded-Proto": "https"},
            )
            self.assertEqual(res_trusted.status_code, 200)
            self.assertEqual(res_trusted.json()["resource"], "https://ba-cloud.onrender.com/mcp")


if __name__ == "__main__":
    unittest.main()
