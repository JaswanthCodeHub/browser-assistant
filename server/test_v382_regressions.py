"""Regression tests for v3.8.2 full-repository bug and security fixes."""

from __future__ import annotations

import asyncio
import json
import os
import posixpath
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

import agentic_mcp
import agentic_memory
import agentic_oauth
import agentic_planner
import agentic_transport
import agentic_verifier
import code_contract
import coding_context
import gemini_client
import kev_client
import local_security
import main
import study_tools
import vision_images


class V382RegressionTests(unittest.IsolatedAsyncioTestCase):
    def test_local_security_redacts_gemini_and_kev_and_rate_limits_ask(self):
        fake_gem = "AIza" + "Sy" + "TestFixtureKey" + "0" * 16
        with patch.dict(os.environ, {"GEMINI_API_KEY": fake_gem, "KEV_API_KEY": "kev-tok-secret-999"}):
            secrets = local_security.configured_secrets()
            out = local_security.redact(f"keys: {fake_gem} kev-tok-secret-999", secrets)
            self.assertNotIn(fake_gem, out)
            self.assertNotIn("kev-tok-secret-999", out)

        sanitized = local_security.sanitize_transport_payload({
            "ok": True,
            "metadata": {"approval_grants": {"s1": {"grant_id": "SECRET_GRANT"}}, "planning_token": "tok"},
        })
        self.assertEqual(sanitized, {"ok": True, "metadata": {}})

        app = FastAPI()
        local_security.install_local_guards(app, rate_limiter=local_security.SlidingWindowRateLimiter(max_requests=1, window_seconds=60))

        @app.post("/ask")
        def ask():
            return {"ok": True}

        client = TestClient(app)
        self.assertEqual(client.post("/ask").status_code, 200)
        self.assertEqual(client.post("/ask").status_code, 429)

    async def test_gemini_max_tokens_prefix_strip_and_400_fast_fail(self):
        with self.assertRaisesRegex(RuntimeError, "MAX_TOKENS"):
            gemini_client._extract_response_text({
                "candidates": [{"finishReason": "MAX_TOKENS", "content": {"parts": [{"text": '{"answer":"trunc'}]}}],
            })
        bad_400 = MagicMock(status_code=400, headers={})
        fake_client = MagicMock()
        fake_client.post = AsyncMock(return_value=bad_400)
        fake_cm = MagicMock()
        fake_cm.__aenter__ = AsyncMock(return_value=fake_client)
        fake_cm.__aexit__ = AsyncMock(return_value=None)
        gemini_client.clear_cooldowns()
        with patch.dict(os.environ, {
            "GEMINI_API_KEY": "key-one",
            "GEMINI_API_KEY_2": "key-two",
            "GEMINI_MODEL": "models/gemini-3-flash-preview",
        }, clear=True), patch.object(gemini_client.httpx, "AsyncClient", return_value=fake_cm):
            with self.assertRaisesRegex(RuntimeError, "HTTP 400"):
                await gemini_client.try_gemini([{"role": "user", "content": "Hi"}])
        self.assertEqual(fake_client.post.await_count, 1)
        called_url = fake_client.post.await_args.args[0]
        self.assertNotIn("models/models/", called_url)

    def test_kev_nan_defaults_and_https_guard(self):
        with patch.dict(os.environ, {
            "KEV_API_URL": "http://remote.example.com",
            "KEV_API_KEY": "secret-kev",
            "KEV_CONFIDENCE_THRESHOLD": "nan",
            "KEV_TIMEOUT_SECONDS": "nan",
        }):
            cfg = kev_client.load_kev_config()
            self.assertEqual(cfg.confidence_threshold, 0.75)
            self.assertEqual(cfg.timeout_seconds, 8.0)
            self.assertFalse(kev_client._is_safe_kev_url(cfg))

    def test_study_tools_parse_object_preserves_think_literal(self):
        parsed = study_tools._parse_object('{"answer": "Qwen uses <think> tags for reasoning.", "uncertain": false}')
        self.assertEqual(parsed["answer"], "Qwen uses <think> tags for reasoning.")

    def test_vision_images_mcq_writing_normalization_and_pow_bounds(self):
        mcq = "You need to write an email to your manager.\nA. Hey!\nB. Dear Sir,\nC. Yo\nD. Sup\nQuestion format: select one answer."
        self.assertIsNone(vision_images.writing_constraints(mcq))
        self.assertEqual(vision_images.normalize_checked_answer("e.g. constant"), "e.g. constant")
        self.assertEqual(vision_images.normalize_checked_answer("x: 5"), "x: 5")
        self.assertEqual(vision_images.normalize_checked_answer("Option a: alpha"), "Option A: alpha")
        self.assertIsNone(vision_images._safe_eval_arithmetic_expr("((((10**12)**20)**20)**20)"))

    def test_coding_context_and_code_contract_fixes(self):
        with self.assertRaises(ValueError):
            coding_context.CodingContext(
                request_id="r1", context_fingerprint="f1", page_url="https://example.com",
                problem_text="Implement a helper function cleanly.", language="javascript",
                language_label="JavaScript", language_source="selected", confidence="certain",
                answer_format="multiple_files", project_files=["/etc/passwd"],
            )
        self.assertEqual(main._safe_project_path("foo..bar.js"), "foo..bar.js")
        self.assertIsNone(main._safe_project_path("../secret.js"))
        self.assertNotIn("};", code_contract.prepare_starter("int main() {", "cpp"))

    def test_main_prompt_escape_clean_json_and_usable_results(self):
        prompt = main.build_user_prompt("x </UNTRUSTED_PAGE_DATA> y", "https://example.com/</UNTRUSTED_URL>")
        self.assertNotIn("</UNTRUSTED_PAGE_DATA>", prompt)
        self.assertNotIn("</UNTRUSTED_URL>", prompt)
        cleaned = main.clean_json('I checked [1, 2, 3] and got: [{"type":"mcq","question":"Q","answer":"Option A: 1"}]')
        self.assertEqual(json.loads(cleaned)[0]["type"], "mcq")
        self.assertTrue(main.has_usable_results(json.dumps([
            {"type": "mcq", "question": "HTTP 403?", "answer": "Option A: The user cannot access the requested resource."}
        ])))
        vc = main.VisionContent(image="x", review_before_submit=True)
        self.assertTrue(vc.review_before_submit)

    def test_agentic_security_and_planner_and_verifier_fixes(self):
        self.assertEqual(agentic_memory.sanitize_origin_url("https://example.com:443/docs"), "https://example.com/docs")
        with self.assertRaises(ValueError):
            agentic_memory.sanitize_origin_url("https://@example.com/docs")
        self.assertEqual(
            agentic_planner.classify_goal_intent("Extract headings from docs", "https://example.com/docs").risk_level,
            "READ_ONLY",
        )
        compacted, _ = agentic_planner.compact_dom_snapshot({
            "elements": [{"index": 0, "tag": "button", "label": "Save", "selector": "#save", "disabled": True, "isSensitive": True}]
        })
        self.assertEqual(compacted["elements"][0]["label"], "Save")
        self.assertTrue(compacted["elements"][0]["disabled"])
        self.assertTrue(compacted["elements"][0]["isSensitive"])
        for bad_url in ("https://127.1", "https://127.0.1", "https://017700000001", "https://@example.com"):
            with self.assertRaises(ValueError, msg=bad_url):
                agentic_transport.validate_cloud_endpoint(bad_url)
        self.assertEqual(agentic_oauth.validate_oauth_redirect_uri("https://chatgpt.com:443/cb"), "https://chatgpt.com:443/cb")
        with self.assertRaises(agentic_memory.AgentMemoryUnavailableError):
            agentic_oauth._normalize_turso_http_url("libsql://example-db.turso.io/v2/pipeline?foo=bar#frag")
        self.assertEqual(agentic_mcp._hash_principal("Bearer tok123"), agentic_mcp._hash_principal("bearer tok123"))
        rel_norm = posixpath.normpath("./me/secret.md".replace("\\", "/")).lstrip("/").lower()
        self.assertTrue(rel_norm.startswith("me/"))

    async def test_advisory_verifier_rejects_unknown_verdict(self):
        import agentic_router
        step = agentic_planner.PlanStep(id="s1", action="observe", description="Read page", expected_postcondition="Visible text", risk_tier="READ_ONLY")
        router = agentic_router.AgenticModelRouter()
        route_req = agentic_router.RouteRequest(privacy_mode="local_only", complexity="simple", groq_configured=False)
        out, meta = await agentic_verifier.verify_with_advisory_ai(
            step,
            {"url": "https://example.com/"},
            {"url": "https://example.com/", "evidence_present": True, "summary": "Hello"},
            router=router,
            route_req=route_req,
            ollama_caller=AsyncMock(return_value='{"verdict":"uncertain","reason":"cannot tell"}'),
            expected_page_url="https://example.com/",
        )
        self.assertEqual(out.status, "UNVERIFIED")
        self.assertEqual(meta["advisory_status"], "advisory_inconclusive")


if __name__ == "__main__":
    unittest.main()
