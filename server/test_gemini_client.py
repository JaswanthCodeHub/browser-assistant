"""Offline unit tests for the Google Gemini backup client."""

from __future__ import annotations

import os
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

import gemini_client


class GeminiClientTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        gemini_client.clear_cooldowns()
        gemini_client._key_index = 0

    def test_load_keys_deduplicates_and_skips_placeholders(self):
        env = {
            "GEMINI_API_KEY": "test-key-1",
            "GEMINI_API_KEY_2": "test-key-1",
            "GEMINI_API_KEY_3": "your_gemini_api_key_here",
            "GEMINI_API_KEY_4": "test-key-2",
        }
        with patch.dict(os.environ, env, clear=True):
            self.assertEqual(gemini_client.load_gemini_keys(), ["test-key-1", "test-key-2"])
            self.assertEqual(gemini_client.key_count(), 2)
            self.assertTrue(gemini_client.is_configured())

    def test_messages_to_gemini_payload_supports_system_history_and_image(self):
        payload = gemini_client.messages_to_gemini_payload([
            {"role": "system", "content": "Return JSON."},
            {"role": "user", "content": "First question"},
            {"role": "assistant", "content": "First answer"},
            {"role": "user", "content": [
                {"type": "text", "text": "Follow up"},
                {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,aGVsbG8="}},
            ]},
        ], temperature=0.1, max_output_tokens=1024, structured=True)
        self.assertEqual(payload["systemInstruction"]["parts"][0]["text"], "Return JSON.")
        self.assertEqual([c["role"] for c in payload["contents"]], ["user", "model", "user"])
        self.assertEqual(payload["contents"][2]["parts"][1]["inlineData"]["mimeType"], "image/jpeg")
        self.assertEqual(payload["contents"][2]["parts"][1]["inlineData"]["data"], "aGVsbG8=")
        self.assertEqual(payload["generationConfig"]["responseMimeType"], "application/json")

    async def test_try_gemini_rotates_on_429_and_succeeds_with_second_key(self):
        resp_429 = MagicMock(status_code=429)
        resp_200 = MagicMock(status_code=200)
        resp_200.json.return_value = {
            "candidates": [{"content": {"parts": [{"text": '{"answer":"ok","uncertain":false}'}]}}],
        }
        fake_client = MagicMock()
        fake_client.post = AsyncMock(side_effect=[resp_429, resp_200])
        fake_cm = MagicMock()
        fake_cm.__aenter__ = AsyncMock(return_value=fake_client)
        fake_cm.__aexit__ = AsyncMock(return_value=None)

        with patch.dict(os.environ, {
            "GEMINI_API_KEY": "secret-key-one",
            "GEMINI_API_KEY_2": "secret-key-two",
            "GEMINI_MODEL": "gemini-3-flash-preview",
        }, clear=True), patch.object(gemini_client.httpx, "AsyncClient", return_value=fake_cm):
            result = await gemini_client.try_gemini([{"role": "user", "content": "Hi"}])

        self.assertEqual(str(result), '{"answer":"ok","uncertain":false}')
        self.assertEqual(result.model, "gemini-3-flash-preview")
        self.assertEqual(fake_client.post.await_count, 2)
        first_headers = fake_client.post.await_args_list[0].kwargs["headers"]
        second_headers = fake_client.post.await_args_list[1].kwargs["headers"]
        self.assertEqual(first_headers["x-goog-api-key"], "secret-key-one")
        self.assertEqual(second_headers["x-goog-api-key"], "secret-key-two")

    async def test_try_gemini_falls_back_on_404_and_redacts_errors(self):
        resp_404 = MagicMock(status_code=404)
        resp_200 = MagicMock(status_code=200)
        resp_200.json.return_value = {
            "candidates": [{"content": {"parts": [{"text": '{"answer":"fallback","uncertain":false}'}]}}],
        }
        fake_client = MagicMock()
        fake_client.post = AsyncMock(side_effect=[resp_404, resp_200])
        fake_cm = MagicMock()
        fake_cm.__aenter__ = AsyncMock(return_value=fake_client)
        fake_cm.__aexit__ = AsyncMock(return_value=None)

        with patch.dict(os.environ, {
            "GEMINI_API_KEY": "secret-key-one",
            "GEMINI_MODEL": "deprecated-model",
            "GEMINI_FALLBACK_MODELS": "gemini-3-flash-preview",
        }, clear=True), patch.object(gemini_client.httpx, "AsyncClient", return_value=fake_cm):
            result = await gemini_client.try_gemini([{"role": "user", "content": "Hi"}])
        self.assertEqual(result.model, "gemini-3-flash-preview")

        # Also ensure errors never expose raw keys
        bad = MagicMock(status_code=401)
        fake_client.post = AsyncMock(return_value=bad)
        gemini_client.clear_cooldowns()
        with patch.dict(os.environ, {"GEMINI_API_KEY": "super-secret-gemini-value"}, clear=True), \
             patch.object(gemini_client.httpx, "AsyncClient", return_value=fake_cm):
            with self.assertRaises(RuntimeError) as ctx:
                await gemini_client.try_gemini([{"role": "user", "content": "Hi"}])
        self.assertNotIn("super-secret-gemini-value", str(ctx.exception))

    async def test_solve_falls_back_to_gemini_on_groq_429_cooldown(self):
        import base64, io, json
        from fastapi import HTTPException
        from PIL import Image
        import main

        cpp_json = json.dumps([{
            "type": "code",
            "language": "cpp",
            "title": "Sum",
            "code": "#include <iostream>\nusing namespace std;\nint main(){int a,b;cin>>a>>b;cout<<a+b;return 0;}",
            "approach": "Read and print sum",
            "time_complexity": "O(1)",
            "space_complexity": "O(1)",
        }])
        gemini_mock = AsyncMock(return_value=gemini_client.ProviderText(cpp_json, "gemini-3-flash-preview"))
        with patch.object(main, "try_groq", AsyncMock(side_effect=HTTPException(429, detail={"code": "groq_cooldown"}))), \
             patch.object(main, "ENABLE_OLLAMA_FALLBACK", False), \
             patch.object(main.gemini_client, "is_configured", return_value=True), \
             patch.object(main.gemini_client, "configured_model", return_value="gemini-3-flash-preview"), \
             patch.object(main.gemini_client, "try_gemini", gemini_mock):
            result = await main._solve_questions_impl(main.PageContent(
                text="Given two integers a and b, print a + b in C++.",
                url="https://assessment.topin.tech/coding/exam/1/2",
                practice_type="code",
                language="cpp",
                review_before_submit=False,
            ))
        self.assertEqual(result["provider"], "gemini (gemini-3-flash-preview)")
        self.assertEqual(result["language"], "cpp")
        gemini_mock.assert_awaited()

        # Also verify /solve-vision falls back to Gemini multimodal on budget exhaustion
        buf = io.BytesIO()
        Image.new("RGB", (8, 8), "white").save(buf, format="PNG")
        img_url = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()
        mcq_json = json.dumps([{"type": "mcq", "question": "Q", "reasoning": "Visual", "answer": "Option B: 42"}])
        gemini_vis_mock = AsyncMock(return_value=gemini_client.ProviderText(mcq_json, "gemini-3-flash-preview"))
        with patch.object(main, "_groq_clients", [MagicMock()]), \
             patch.object(main, "VISION_MODELS", ["fixture-vision"]), \
             patch.object(main, "_budgeted_groq_call", AsyncMock(side_effect=HTTPException(422, detail={"code": "provider_budget_exhausted"}))), \
             patch.object(main.gemini_client, "is_configured", return_value=True), \
             patch.object(main.gemini_client, "configured_model", return_value="gemini-3-flash-preview"), \
             patch.object(main.gemini_client, "try_gemini", gemini_vis_mock):
            vis_result = await main._solve_vision(main.VisionContent(
                image=img_url,
                text="What is the answer? A) 10 B) 42",
                url="https://example.test/q",
                practice_type="mcq",
                verify_answer=False,
            ))
        self.assertEqual(vis_result["provider"], "gemini-vision (gemini-3-flash-preview)")
        sent_msgs = gemini_vis_mock.await_args.args[0]
        self.assertTrue(any(isinstance(b, dict) and b.get("type") == "image_url" for b in sent_msgs[1]["content"]))


if __name__ == "__main__":
    unittest.main()
