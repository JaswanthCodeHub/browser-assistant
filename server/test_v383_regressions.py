"""Regression tests for v3.8.3 scan (text/vision), export, and backup fixes."""

from __future__ import annotations

import base64
import io
import json
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from fastapi import HTTPException
from PIL import Image

import gemini_client
import main


def _tiny_png_data_url(color: str = "white") -> str:
    buf = io.BytesIO()
    Image.new("RGB", (8, 8), color).save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()


class V383RegressionTests(unittest.IsolatedAsyncioTestCase):
    def test_extract_js_exports_uses_last_assignment(self):
        overwritten_obj = (
            "module.exports = { oldFn };\n"
            "module.exports = { newFn, secondFn };\n"
            "exports.extraFn = () => {};\n"
        )
        kind, names = main._extract_js_exports(overwritten_obj)
        self.assertEqual(kind, "object")
        self.assertEqual(names, {"newFn", "secondFn", "extraFn"})

        overwritten_default = (
            "module.exports = { oldFn };\n"
            "module.exports = router;\n"
        )
        kind2, names2 = main._extract_js_exports(overwritten_default)
        self.assertEqual(kind2, "default")
        self.assertEqual(names2, set())

    async def test_solve_vision_gemini_ocr_fallback_preserves_full_prompt(self):
        img_url = _tiny_png_data_url()
        captured_messages = []

        async def fake_gemini(messages, **_kwargs):
            captured_messages.append(messages)
            return gemini_client.ProviderText(
                json.dumps([{
                    "type": "mcq",
                    "question": "Which statement is true?",
                    "reasoning": "Checked chart and embedded labels.",
                    "answer": "Option B: Option A: value two",
                }]),
                "gemini-3-flash-preview",
            )

        with patch.object(main, "_groq_clients", [MagicMock()]), \
             patch.object(main, "VISION_MODELS", ["fixture-vision"]), \
             patch.object(main, "_budgeted_groq_call", AsyncMock(side_effect=HTTPException(429, detail={"code": "groq_cooldown"}))), \
             patch.object(main.gemini_client, "is_configured", return_value=True), \
             patch.object(main.gemini_client, "configured_model", return_value="gemini-3-flash-preview"), \
             patch.object(main.gemini_client, "try_gemini", fake_gemini):
            result = await main._solve_vision(main.VisionContent(
                image=img_url,
                images=[_tiny_png_data_url("black"), _tiny_png_data_url("red"), _tiny_png_data_url("blue")],
                text="Which statement is true?\nA. Option B: value one\nB. Option A: value two\nQuestion format: select one answer.",
                url="https://example.test/q",
                practice_type="mcq",
                verify_answer=False,
            ))

        self.assertEqual(result["provider"], "gemini-vision (gemini-3-flash-preview)")
        self.assertTrue(captured_messages)
        system_text = captured_messages[0][0]["content"]
        self.assertIn("SHUFFLED EMBEDDED OPTION LABELS", system_text)
        self.assertIn("FORMAT STRICTNESS", system_text)
        user_blocks = captured_messages[0][1]["content"]
        self.assertEqual(sum(1 for b in user_blocks if isinstance(b, dict) and b.get("type") == "image_url"), 4)

    async def test_solve_vision_gemini_code_backup_runs_review_even_when_verify_false(self):
        img_url = _tiny_png_data_url()
        code_json = json.dumps([{
            "type": "code",
            "title": "Sum",
            "language": "cpp",
            "code": "#include <iostream>\nusing namespace std;\nint main(){int a,b;cin>>a>>b;cout<<a+b;return 0;}",
            "approach": "Read and print sum",
            "time_complexity": "O(1)",
            "space_complexity": "O(1)",
        }])
        review_json = json.dumps({"verdict": "pass", "issues": []})
        fake_gemini = AsyncMock(side_effect=[
            gemini_client.ProviderText(code_json, "gemini-3-flash-preview"),
            gemini_client.ProviderText(review_json, "gemini-3-flash-preview"),
        ])

        with patch.object(main, "_groq_clients", [MagicMock()]), \
             patch.object(main, "VISION_MODELS", ["fixture-vision"]), \
             patch.object(main, "_budgeted_groq_call", AsyncMock(side_effect=HTTPException(429, detail={"code": "groq_cooldown"}))), \
             patch.object(main.gemini_client, "is_configured", return_value=True), \
             patch.object(main.gemini_client, "configured_model", return_value="gemini-3-flash-preview"), \
             patch.object(main.gemini_client, "try_gemini", fake_gemini):
            result = await main._solve_vision(main.VisionContent(
                image=img_url,
                text="Read two integers and print their sum.",
                url="https://example.test/code",
                practice_type="code",
                language="cpp",
                verify_answer=False,
                review_before_submit=False,
            ))

        self.assertTrue(result["code_reviewed"])
        self.assertEqual(fake_gemini.await_count, 2)


if __name__ == "__main__":
    unittest.main()
