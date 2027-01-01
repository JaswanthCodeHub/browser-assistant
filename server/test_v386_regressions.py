"""Regression tests for v3.8.6 resilience, parsing, concurrency, and vision key safety."""
from __future__ import annotations

import asyncio
import base64
import io
import json
import os
import re
import threading
import time
import unittest
from unittest.mock import MagicMock, patch

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from PIL import Image

import main
import study_tools


def _tiny_png_data_url(color: tuple[int, int, int]) -> str:
    buf = io.BytesIO()
    Image.new("RGB", (8, 8), color).save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()


class V386RegressionTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        study_tools.clear_ask_cache()

    def tearDown(self):
        study_tools.clear_ask_cache()

    def test_parse_object_handles_trailing_braces_and_prefers_answer(self):
        raw = 'Note {not json} {"meta": 1} Result: {"answer": "4", "uncertain": false} Trailing {extra}'
        self.assertEqual(study_tools._parse_object(raw), {"answer": "4", "uncertain": False})

        raw_fenced = '```json\n{"answer": "42", "uncertain": false}\n```'
        self.assertEqual(study_tools._parse_object(raw_fenced), {"answer": "42", "uncertain": False})

        raw_generic = 'Summary: {"status": "ok"} {ignored}'
        self.assertEqual(study_tools._parse_object(raw_generic), {"status": "ok"})

    def test_safe_env_helpers_reject_malformed_non_finite_and_out_of_range(self):
        with patch.dict(os.environ, {
            "BA_TEST_INT": "bad",
            "BA_TEST_INT_LOW": "-5",
            "BA_TEST_INT_HIGH": "999",
            "BA_TEST_FLOAT_NAN": "nan",
            "BA_TEST_FLOAT_INF": "inf",
            "BA_TEST_FLOAT_LOW": "0.001",
            "BA_TEST_FLOAT_HIGH": "50",
        }, clear=False):
            self.assertEqual(main._safe_env_int("BA_TEST_INT", 7, min_value=1), 7)
            self.assertEqual(main._safe_env_int("BA_TEST_INT_LOW", 7, min_value=1), 1)
            self.assertEqual(main._safe_env_int("BA_TEST_INT_HIGH", 7, min_value=1, max_value=32), 32)
            self.assertEqual(main._safe_env_float("BA_TEST_FLOAT_NAN", 1.5, min_value=0.1, max_value=15.0), 1.5)
            self.assertEqual(main._safe_env_float("BA_TEST_FLOAT_INF", 1.5, min_value=0.1, max_value=15.0), 1.5)
            self.assertEqual(main._safe_env_float("BA_TEST_FLOAT_LOW", 1.5, min_value=0.1, max_value=15.0), 0.1)
            self.assertEqual(main._safe_env_float("BA_TEST_FLOAT_HIGH", 1.5, min_value=0.1, max_value=15.0), 15.0)

    def test_cache_enabled_rejects_nan_ttl(self):
        with patch.object(main, "RESPONSE_CACHE_TTL_SECONDS", float("nan")):
            self.assertFalse(main._cache_enabled())

    def test_ask_handles_nan_and_malformed_cache_settings(self):
        async def fake_groq(_messages, **_options):
            return study_tools.ProviderText('{"answer": "ok", "uncertain": false}', "fake-model")

        app = FastAPI()
        app.include_router(study_tools.create_study_router(
            fake_groq,
            "fake-model",
            cache_ttl_fn=lambda: float("nan"),
            cache_max_entries_fn=lambda: "not-a-number",  # type: ignore[return-value]
        ))
        client = TestClient(app)
        resp = client.post("/ask", json={"question": "What is 2+2?"})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()["answer"], "ok")

    async def test_ask_concurrency_limit_returns_429_server_busy(self):
        started = asyncio.Event()
        release = asyncio.Event()

        async def slow_groq(_messages, **_options):
            started.set()
            await release.wait()
            return study_tools.ProviderText('{"answer": "done", "uncertain": false}', "fake-model")

        router = study_tools.create_study_router(
            slow_groq,
            "fake-model",
            cache_ttl_fn=lambda: 0.0,
            concurrency_limit_fn=lambda: 1,
            concurrency_wait_seconds_fn=lambda: 0.05,
        )
        route = next(r for r in router.routes if getattr(r, "path", None) == "/ask")
        endpoint = route.endpoint

        first = asyncio.create_task(endpoint(study_tools.AskRequest(question="First question")))
        await started.wait()
        try:
            with self.assertRaises(HTTPException) as ctx:
                await endpoint(study_tools.AskRequest(question="Second question"))
            self.assertEqual(ctx.exception.status_code, 429)
            self.assertEqual(ctx.exception.headers.get("Retry-After"), "2")
            self.assertEqual(ctx.exception.detail["code"], "server_busy")
        finally:
            release.set()
            await first

    async def test_complete_vision_skips_inflight_key_after_cooldown_sleep(self):
        colors = [(255, 0, 0), (0, 255, 0), (0, 0, 255), (255, 255, 0)]
        images = [_tiny_png_data_url(c) for c in colors]
        fake_client = MagicMock(_ba_managed_key="managed-0")
        lock = threading.Lock()
        in_flight = 0
        max_in_flight = 0
        loop = asyncio.get_running_loop()

        def fake_call_groq(_client, **kwargs):
            nonlocal in_flight, max_in_flight
            with lock:
                in_flight += 1
                max_in_flight = max(max_in_flight, in_flight)
            try:
                time.sleep(0.08)
                text = json.dumps(kwargs.get("messages", []))
                id_match = re.search(r"Use exactly these image ids in order: (\[[0-9, ]+\])\.", text)
                if id_match:
                    ids = json.loads(id_match.group(1))
                    reply = json.dumps({"images": [{"id": i, "text": f"chart {i} value {i}"} for i in ids]})
                else:
                    reply = json.dumps([{
                        "type": "mcq",
                        "question": "Pick option",
                        "reasoning": "From image evidence.",
                        "answer": "Option A: 1",
                    }])
                return MagicMock(choices=[MagicMock(finish_reason="stop", message=MagicMock(content=reply))]), 10000, 0.0
            finally:
                with lock:
                    in_flight -= 1

        old_cooldowns = dict(main._vision_key_cooldowns)
        main._vision_key_cooldowns[("fixture-vision", 0)] = loop.time() + 0.08
        try:
            with patch.object(main, "_groq_clients", [fake_client]), \
                 patch.object(main, "VISION_MODELS", ["fixture-vision"]), \
                 patch.object(main, "_call_groq_with_headers", side_effect=fake_call_groq), \
                 patch.object(main.gemini_client, "is_configured", return_value=False):
                result = await main._solve_vision(main.VisionContent(
                    image=images[0],
                    images=images[1:],
                    text="Compare the four charts.",
                    url="https://example.test/charts",
                    practice_type="auto",
                    verify_answer=False,
                    allow_overview=True,
                    general_scan=True,
                ))
        finally:
            main._vision_key_cooldowns.clear()
            main._vision_key_cooldowns.update(old_cooldowns)

        self.assertEqual(max_in_flight, 1)
        self.assertIn("results", result)


if __name__ == "__main__":
    unittest.main()
