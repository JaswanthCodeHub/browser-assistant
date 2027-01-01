"""Regression tests for v3.8.5 Scan (Text) and Scan (Vision) edge-case fixes."""
from __future__ import annotations

import base64
import io
import json
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from PIL import Image

import gemini_client
import main


def _tiny_png_data_url(color: str = "white") -> str:
    buf = io.BytesIO()
    Image.new("RGB", (8, 8), color).save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()


class V385RegressionTests(unittest.IsolatedAsyncioTestCase):
    async def test_general_scan_mcq_does_not_report_verified_when_cross_check_skipped(self):
        img_url = _tiny_png_data_url()
        reply = json.dumps([{
            "type": "mcq",
            "question": "What is 2+2?",
            "reasoning": "Overview answer.",
            "answer": "Option B: 4",
        }])
        fake_completion = MagicMock(choices=[MagicMock(finish_reason="stop", message=MagicMock(content=reply))])

        with patch.object(main, "_groq_clients", [MagicMock()]), \
             patch.object(main, "VISION_MODELS", ["fixture-vision"]), \
             patch.object(main, "_budgeted_groq_call", AsyncMock(return_value=(fake_completion, 10000, 0.0))), \
             patch.object(main.gemini_client, "is_configured", return_value=False):
            result = await main._solve_vision(main.VisionContent(
                image=img_url,
                text="General page content about math.",
                url="https://example.test/page",
                practice_type="auto",
                verify_answer=False,
                allow_overview=True,
                general_scan=True,
            ))

        self.assertFalse(result["answer_verified"])
        self.assertFalse(result["answer_agreement"])
        self.assertFalse(result["selection_set_verified"])
        self.assertNotIn("[cross-checked]", result["provider"])

    async def test_solve_vision_gemini_only_works_without_groq_keys(self):
        img_url = _tiny_png_data_url()
        ocr_reply = 'Detected content: {"text": "Write a Python function to add two numbers."} Note: {extra braces}'
        code_reply = json.dumps([{
            "type": "code",
            "title": "Add",
            "language": "python",
            "code": "def add(a, b):\n    return a + b\n",
            "approach": "Return sum",
            "time_complexity": "O(1)",
            "space_complexity": "O(1)",
        }])
        review_reply = json.dumps({"verdict": "pass", "issues": []})
        fake_gemini = AsyncMock(side_effect=[
            gemini_client.ProviderText(ocr_reply, "gemini-3-flash-preview"),
            gemini_client.ProviderText(code_reply, "gemini-3-flash-preview"),
            gemini_client.ProviderText(review_reply, "gemini-3-flash-preview"),
        ])

        with patch.object(main, "_groq_clients", []), \
             patch.object(main.gemini_client, "is_configured", return_value=True), \
             patch.object(main.gemini_client, "configured_model", return_value="gemini-3-flash-preview"), \
             patch.object(main.gemini_client, "try_gemini", fake_gemini):
            result = await main._solve_vision(main.VisionContent(
                image=img_url,
                text="",
                url="https://example.test/code",
                practice_type="code",
            ))

        self.assertEqual(result["provider"], "gemini-vision (gemini-3-flash-preview)")
        self.assertEqual(result["language"], "python")
        self.assertTrue(result["code_reviewed"])
        self.assertIs(result.get("code_review_independent"), False)
        self.assertEqual(fake_gemini.await_count, 3)

    async def test_groq_ocr_handles_trailing_braces_in_response(self):
        img_url = _tiny_png_data_url()
        ocr_reply = 'Here is OCR:\n{"text": "Solve this in Python: print hi"}\nIgnored note: {not json}'
        code_reply = json.dumps([{
            "type": "code",
            "title": "Hi",
            "language": "python",
            "code": "print('hi')\n",
            "approach": "Print string",
            "time_complexity": "O(1)",
            "space_complexity": "O(1)",
        }])
        review_reply = json.dumps({"verdict": "pass", "issues": []})
        completions = [
            (MagicMock(choices=[MagicMock(finish_reason="stop", message=MagicMock(content=ocr_reply))]), 10000, 0.0),
            (MagicMock(choices=[MagicMock(finish_reason="stop", message=MagicMock(content=code_reply))]), 10000, 0.0),
            (MagicMock(choices=[MagicMock(finish_reason="stop", message=MagicMock(content=review_reply))]), 10000, 0.0),
        ]

        with patch.object(main, "_groq_clients", [MagicMock()]), \
             patch.object(main, "VISION_MODELS", ["fixture-vision"]), \
             patch.object(main, "_budgeted_groq_call", AsyncMock(side_effect=completions)), \
             patch.object(main.gemini_client, "is_configured", return_value=False):
            result = await main._solve_vision(main.VisionContent(
                image=img_url,
                text="",
                url="https://example.test/code",
                practice_type="code",
                verify_answer=True,
            ))

        self.assertEqual(result["language"], "python")
        self.assertTrue(result["code_reviewed"])

    async def test_solve_text_gemini_code_backup_marks_self_review_non_independent(self):
        code_reply = json.dumps([{
            "type": "code",
            "title": "Add",
            "language": "python",
            "code": "def add(a, b):\n    return a + b\n",
            "approach": "Return sum",
            "time_complexity": "O(1)",
            "space_complexity": "O(1)",
        }])
        review_reply = json.dumps({"verdict": "pass", "issues": []})
        fake_gemini = AsyncMock(side_effect=[
            gemini_client.ProviderText(code_reply, "gemini-3-flash-preview"),
            gemini_client.ProviderText(review_reply, "gemini-3-flash-preview"),
        ])

        with patch.object(main, "_groq_clients", [MagicMock()]), \
             patch.object(main, "TEXT_MODELS", ["fixture-text"]), \
             patch.object(main, "try_groq", AsyncMock(side_effect=RuntimeError("provider down"))), \
             patch.object(main.gemini_client, "is_configured", return_value=True), \
             patch.object(main.gemini_client, "configured_model", return_value="gemini-3-flash-preview"), \
             patch.object(main.gemini_client, "try_gemini", fake_gemini):
            result = await main._solve_questions_impl(main.PageContent(
                text="Write a Python function add(a, b) that returns their sum.",
                url="https://example.test/code",
                practice_type="code",
                language="python",
                review_before_submit=True,
            ))

        self.assertEqual(result["provider"], "gemini (gemini-3-flash-preview)")
        self.assertTrue(result["code_reviewed"])
        self.assertIs(result.get("code_review_independent"), False)


if __name__ == "__main__":
    unittest.main()
