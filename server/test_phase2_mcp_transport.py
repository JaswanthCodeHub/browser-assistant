import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from fastapi import HTTPException

from agentic_mcp import (
    MCP_TOOLS,
    McpAuditStore,
    execute_mcp_tool,
)
from agentic_memory import AgentMemoryStore
from agentic_orchestrator import AgenticOrchestrator, ApproveTaskRequest, StepObservationRequest
from agentic_planner import PlanStep
from agentic_transport import (
    CloudBrowserTransport,
    CloudTransportDisabledError,
    LocalExtensionTransport,
    active_browser_transport,
    is_prohibited_ip,
    resolve_safe_endpoint_ips,
    sanitize_transport_payload,
    validate_cloud_endpoint,
)
import main


class Phase2DMcpAndTransportTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.store = AgentMemoryStore(Path(self.tempdir.name) / "agent_memory.db")
        self.orch = AgenticOrchestrator(store=self.store)
        self.audit = McpAuditStore(self.store)

    def tearDown(self):
        self.tempdir.cleanup()

    def test_mcp_router_is_disabled_by_default_and_requires_bearer_token(self):
        paths = set(main.app.openapi()["paths"].keys())
        self.assertIn("/mcp/tools", paths)
        self.assertIn("/mcp/call", paths)
        self.assertIn("/mcp/rpc", paths)
        self.assertIn("/mcp/audit", paths)

        class DummyReq:
            def __init__(self, auth=""):
                self.headers = {"authorization": auth}

        mcp_router = next(
            r for r in main.app.routes
            if any(getattr(sr, "path", "") == "/mcp/tools" for sr in getattr(getattr(r, "original_router", None), "routes", ()))
        ).original_router
        dep = mcp_router.dependencies[0].dependency

        with patch.dict(os.environ, {"MCP_SERVER_ENABLED": "false"}, clear=False):
            with self.assertRaises(HTTPException) as off_exc:
                dep(DummyReq())
            self.assertEqual(off_exc.exception.status_code, 404)

        with patch.dict(os.environ, {"MCP_SERVER_ENABLED": "true", "MCP_API_TOKEN": ""}, clear=False):
            with self.assertRaises(HTTPException) as unconf_exc:
                dep(DummyReq("Bearer something"))
            self.assertEqual(unconf_exc.exception.status_code, 503)

        with patch.dict(os.environ, {"MCP_SERVER_ENABLED": "true", "MCP_API_TOKEN": "mcp-secret-token"}, clear=False):
            with self.assertRaises(HTTPException) as bad_auth:
                dep(DummyReq("Bearer wrong"))
            self.assertEqual(bad_auth.exception.status_code, 401)
            dep(DummyReq("Bearer mcp-secret-token"))

    def test_mcp_tools_enforce_schemas_approval_gate_and_sanitized_audit_logs(self):
        self.assertEqual({t["name"] for t in MCP_TOOLS}, {
            "assistant_get_status",
            "assistant_inspect_page_summary",
            "assistant_propose_plan",
            "assistant_run_approved_step",
        })

        with patch.dict(
            os.environ,
            {"AGENTIC_V3_ENABLED": "true", "MCP_SERVER_ENABLED": "true", "MCP_API_TOKEN": "mcp-secret-xyz"},
            clear=False,
        ):
            status = execute_mcp_tool(
                "assistant_get_status",
                {},
                orchestrator=self.orch,
                audit=self.audit,
            )
            self.assertTrue(status["mcp_enabled"])
            self.assertEqual(status["transport"]["transport_kind"], "local_extension")

            summary = execute_mcp_tool(
                "assistant_inspect_page_summary",
                {
                    "url": "http://127.0.0.1:8000/practice?token=secret99",
                    "dom_snapshot": {"title": "Practice", "cookie": "SESSION=abc", "elements": [{"tag": "button"}]},
                },
                orchestrator=self.orch,
                audit=self.audit,
            )
            self.assertEqual(summary["page_url"], "http://127.0.0.1:8000/practice")
            self.assertEqual(summary["element_count"], 1)

            task = execute_mcp_tool(
                "assistant_propose_plan",
                {
                    "goal": "Inspect form fields on local fixture",
                    "url": "http://127.0.0.1:8000/practice",
                    "privacy_mode": "local_only",
                    "dom_snapshot": {"elements": [{"tag": "input", "id": "q1"}]},
                },
                orchestrator=self.orch,
                audit=self.audit,
            )
            self.assertEqual(task["state"], "AWAITING_APPROVAL")

            # Missing interactive user approval must fail closed with 403
            with self.assertRaises(HTTPException) as denied:
                execute_mcp_tool(
                    "assistant_run_approved_step",
                    {
                        "task_id": task["id"],
                        "step_id": "s1",
                        "origin": "http://127.0.0.1:8000",
                        "trusted_user_approval": False,
                        "after_snapshot": {"evidence_present": True},
                    },
                    orchestrator=self.orch,
                    audit=self.audit,
                )
            self.assertEqual(denied.exception.status_code, 403)

            # Caller-asserted trusted_user_approval=True CANNOT bypass browser UI approval
            with self.assertRaises(HTTPException) as self_approve:
                execute_mcp_tool(
                    "assistant_run_approved_step",
                    {
                        "task_id": task["id"],
                        "step_id": "s1",
                        "origin": "http://127.0.0.1:8000",
                        "trusted_user_approval": True,
                        "after_snapshot": {"evidence_present": True},
                    },
                    orchestrator=self.orch,
                    audit=self.audit,
                )
            self.assertEqual(self_approve.exception.status_code, 403)
            self.assertEqual(self_approve.exception.detail["code"], "browser_approval_required")

            # After genuine interactive extension UI approval, MCP still rejects forged snapshots
            approved = self.orch.approve_task(
                task["id"],
                ApproveTaskRequest(
                    origin="http://127.0.0.1:8000",
                    page_url="http://127.0.0.1:8000/practice",
                    approved_step_ids=["s1"],
                    trusted_user_gesture=True,
                ),
                actor_scope="extension_ui",
            )
            grant_id = approved["metadata"]["approval_grants"]["s1"]["grant_id"]

            with self.assertRaises(HTTPException) as forged_ev:
                execute_mcp_tool(
                    "assistant_run_approved_step",
                    {
                        "task_id": task["id"],
                        "step_id": "s1",
                        "origin": "http://127.0.0.1:8000",
                        "trusted_user_approval": True,
                        "after_snapshot": {"evidence_present": True},
                    },
                    orchestrator=self.orch,
                    audit=self.audit,
                )
            self.assertEqual(forged_ev.exception.status_code, 403)
            self.assertEqual(forged_ev.exception.detail["code"], "untrusted_execution_evidence")

            # Dispatched via MCP without forged snapshots leaves task awaiting trusted extension step report
            step_res = execute_mcp_tool(
                "assistant_run_approved_step",
                {
                    "task_id": task["id"],
                    "step_id": "s1",
                    "origin": "http://127.0.0.1:8000",
                    "page_url": "http://127.0.0.1:8000/practice",
                    "trusted_user_approval": True,
                },
                orchestrator=self.orch,
                audit=self.audit,
            )
            self.assertEqual(step_res["status"], "AWAITING_EXTENSION_EXECUTION")
            self.assertEqual(step_res["verification"]["status"], "PENDING")
            self.assertEqual(step_res["task"]["current_step_index"], 0)

            # Extension completes the step cleanly with its single-use UI grant_id
            obs_res = self.orch.record_step_observation(
                task["id"],
                StepObservationRequest(
                    step_id="s1",
                    origin="http://127.0.0.1:8000",
                    page_url="http://127.0.0.1:8000/practice",
                    grant_id=grant_id,
                    before_snapshot={"url": "http://127.0.0.1:8000/practice", "digest": "10:hi:"},
                    after_snapshot={"url": "http://127.0.0.1:8000/practice", "evidence_present": True},
                ),
                require_grant_id=True,
                execution_source="extension_api",
            )
            self.assertEqual(obs_res["verification"]["status"], "VERIFIED")

            # Unknown tools fail closed
            with self.assertRaises(HTTPException) as unknown:
                execute_mcp_tool("shell_exec", {}, orchestrator=self.orch, audit=self.audit)
            self.assertEqual(unknown.exception.status_code, 404)

            audits = self.audit.list_recent(limit=20)
            self.assertGreaterEqual(len(audits), 5)
            serialized_audits = repr(audits)
            self.assertNotIn("mcp-secret-xyz", serialized_audits)
            self.assertNotIn("SESSION=abc", serialized_audits)

    def test_browser_transport_isolates_local_session_and_keeps_cloud_disabled_by_default(self):
        with patch.dict(os.environ, {"CLOUD_BROWSER_ENABLED": "false", "CLOUD_BROWSER_ENDPOINT": ""}, clear=False):
            default_transport = active_browser_transport()
            self.assertIsInstance(default_transport, LocalExtensionTransport)
            self.assertTrue(default_transport.supports_local_session)
            self.assertFalse(default_transport.shares_local_cookies)

            cloud = CloudBrowserTransport()
            self.assertFalse(cloud.capabilities()["enabled"])
            with self.assertRaises(CloudTransportDisabledError):
                cloud.inspect_page_summary(page_url="https://example.test/page")

        # Even when enabled with HTTPS endpoint, cloud transport strips cookies/tokens/passwords
        with patch.dict(
            os.environ,
            {
                "CLOUD_BROWSER_ENABLED": "true",
                "CLOUD_BROWSER_ENDPOINT": "https://remote-runner.example.test/",
                "CLOUD_BROWSER_API_TOKEN": "cloud-secret",
            },
            clear=False,
        ):
            cloud = CloudBrowserTransport()
            self.assertFalse(cloud.supports_local_session)
            self.assertFalse(cloud.shares_local_cookies)
            summary = cloud.inspect_page_summary(
                page_url="https://example.test/page?session=abc",
                dom_snapshot={
                    "title": "Demo",
                    "cookie": "sid=topsecret",
                    "authorization": "Bearer xyz",
                    "nested": {"password": "pw", "safe": "ok"},
                },
            )
            self.assertTrue(summary["ephemeral_profile"])
            self.assertFalse(summary["cookies_forwarded"])
            self.assertNotIn("cookie", summary["snapshot"])
            self.assertNotIn("authorization", summary["snapshot"])
            self.assertEqual(summary["snapshot"]["nested"], {"safe": "ok"})

            step = PlanStep(
                id="s1",
                action="observe",
                description="Read title",
                risk_tier="READ_ONLY",
                expected_postcondition="Title read",
            )
            prepared = cloud.prepare_approved_step(
                task_id="t1",
                step=step,
                origin="https://example.test",
                trusted_user_approval=True,
            )
            self.assertTrue(prepared["ephemeral_profile"])
            self.assertFalse(prepared["execution_supported"])
            self.assertEqual(sanitize_transport_payload({"token": "x", "a": 1}), {"a": 1})

    def test_cloud_browser_ssrf_dns_rebinding_and_redirect_protections(self):
        for bad_endpoint in (
            "http://remote-runner.example.com/",
            "https://user:pass@remote-runner.example.com/",
            "https://remote-runner.example.com/?token=leak",
            "https://remote-runner.example.com/#frag",
            "https://127.0.0.1:9443/run",
            "https://localhost:9443/run",
            "https://169.254.169.254/latest",
            "https://10.0.0.5/internal",
            "https://172.16.0.9/internal",
            "https://192.168.1.10/router",
            "https://100.64.0.1/cgnat",
            "https://2130706433/int-loopback",
            "https://0x7f000001/hex-loopback",
            "https://[::1]/v6-loopback",
            "https://[::ffff:127.0.0.1]/v4-mapped",
            "https://[64:ff9b::169.254.169.254]/nat64-meta",
            "https://[fe80::1%eth0]/zone",
            "https://metadata.google.internal/",
            "https://printer.local/",
            "https://internalservice/",
        ):
            with self.subTest(bad_endpoint=bad_endpoint):
                with self.assertRaises(ValueError):
                    validate_cloud_endpoint(bad_endpoint)
                with self.assertRaises(ValueError):
                    CloudBrowserTransport(enabled=True, endpoint=bad_endpoint)

        self.assertTrue(is_prohibited_ip("100.64.5.1"))
        self.assertTrue(is_prohibited_ip("::ffff:192.168.1.1"))
        self.assertFalse(is_prohibited_ip("93.184.216.34"))

        # Synthetic resolver blocks private/rebinding answers without network calls
        def mixed_dns(*_args, **_kwargs):
            return [
                (2, 1, 6, "", ("93.184.216.34", 443)),
                (2, 1, 6, "", ("127.0.0.1", 443)),
            ]

        with self.assertRaises(ValueError):
            resolve_safe_endpoint_ips("https://runner.example.com", resolver=mixed_dns)

        # Synthetic public DNS pinned, then DNS rebinds to different IP -> blocked
        calls = {"n": 0}

        def rebinding_dns(*_args, **_kwargs):
            calls["n"] += 1
            ip = "93.184.216.35" if calls["n"] == 2 else "93.184.216.34"
            return [(2, 1, 6, "", (ip, 443))]

        with patch.dict(os.environ, {"CLOUD_BROWSER_API_TOKEN": "cloud-tok"}, clear=False):
            cloud = CloudBrowserTransport(
                enabled=True,
                endpoint="https://runner.example.com/api",
                resolver=rebinding_dns,
            )
            pinned = cloud.validate_destination_network()
            self.assertEqual(pinned, frozenset({"93.184.216.34"}))
            with self.assertRaisesRegex(ValueError, "rebinding"):
                cloud.validate_destination_network(expected_ips=pinned)

            # Redirects denied
            with self.assertRaises(ValueError):
                cloud.validate_outbound_redirect(status_code=302, location="https://169.254.169.254/")

            # Outbound execution still fails closed because no remote runner is implemented
            with self.assertRaises(CloudTransportDisabledError):
                cloud.execute_remote_request()
