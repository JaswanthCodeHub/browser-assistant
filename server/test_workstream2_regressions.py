"""Regression tests for Workstream 2 backend speed, accuracy, parsing, and telemetry fixes."""

import asyncio
import base64
from io import BytesIO
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from PIL import Image

import journal as journal_module
import main
import vision_images
from vision_images import collect_image_evidence, displayed_single_choices


def _png_data_url() -> str:
    buf = BytesIO()
    Image.new("RGB", (12, 12), "white").save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


class Workstream2RegressionTests(unittest.IsolatedAsyncioTestCase):
    async def test_solve_generation_passes_reasoning_effort_without_json_object_wrapper(self):
        create = Mock(return_value=SimpleNamespace(
            choices=[SimpleNamespace(finish_reason="stop", message=SimpleNamespace(content='[{"type":"mcq","answer":"Option A: 42"}]'))],
            usage=SimpleNamespace(prompt_tokens=20, completion_tokens=15),
        ))
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        with patch.object(main, "_groq_clients", [client]), patch.object(main, "_groq_key_cooldowns", {}), \
             patch.object(main, "_groq_disabled_until", 0.0), patch.object(main, "TEXT_MODELS", ["openai/gpt-oss-120b"]):
            res = await main.solve_questions(main.PageContent(text="What is 6*7?\nA. 42\nB. 43", practice_type="mcq"))
        self.assertIn("Option A: 42", res["results"])
        kwargs = create.call_args.kwargs
        self.assertEqual(kwargs["reasoning_effort"], main.GROQ_REASONING_EFFORT)
        self.assertNotIn("response_format", kwargs)

    async def test_try_groq_uses_retry_after_header_for_rate_limit_cooldown(self):
        class RateLimited(Exception):
            status_code = 429
            response = SimpleNamespace(headers={"retry-after": "42"})

        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=Mock(side_effect=RateLimited("429")))))
        cooldowns = {}
        with patch.object(main, "_groq_clients", [client]), patch.object(main, "_groq_key_cooldowns", cooldowns), \
             patch.object(main, "_groq_disabled_until", 0.0):
            with self.assertRaises(HTTPException) as caught:
                await main.try_groq([{"role": "user", "content": "hi"}], model="openai/gpt-oss-120b")
        self.assertEqual(caught.exception.status_code, 429)
        self.assertGreaterEqual(int(caught.exception.headers["Retry-After"]), 40)

    async def test_vision_verification_enables_json_object_and_reasoning_effort_for_any_model(self):
        solve = SimpleNamespace(choices=[SimpleNamespace(finish_reason="stop", message=SimpleNamespace(content='[{"type":"mcq","answer":"Option A: 4"}]'))])
        verify = SimpleNamespace(choices=[SimpleNamespace(finish_reason="stop", message=SimpleNamespace(content='{"readable":true,"answers":[{"id":1,"answer":"Option A: 4"}]}'))])
        create = Mock(side_effect=[solve, verify])
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        with patch.object(main, "_groq_clients", [client]), patch.object(main, "VISION_MODELS", ["qwen/qwen3.8-27b"]), \
             patch.object(main, "_vision_key_cooldowns", {}), patch.object(main, "compress_image_base64", return_value="img"):
            result = await main.solve_vision(main.VisionContent(
                image="img", text="What?\nA. 4\nB. 5", practice_type="mcq", verify_answer=True,
            ))
        self.assertTrue(result["answer_verified"])
        self.assertEqual(create.call_args_list[0].kwargs["reasoning_effort"], main.GROQ_REASONING_EFFORT)
        self.assertNotIn("response_format", create.call_args_list[0].kwargs)
        self.assertEqual(create.call_args_list[1].kwargs["response_format"], {"type": "json_object"})
        self.assertEqual(create.call_args_list[1].kwargs["reasoning_effort"], main.GROQ_REASONING_EFFORT)

    async def test_collect_image_evidence_runs_batches_concurrently_in_order(self):
        active = 0
        max_active = 0

        async def fake_complete(messages, model):
            nonlocal active, max_active
            active += 1
            max_active = max(max_active, active)
            await asyncio.sleep(0.02)
            active -= 1
            prompt = messages[1]["content"][0]["text"]
            ids = json.loads(prompt.split("in order: ", 1)[1].split(". ", 1)[0])
            return json.dumps({"images": [{"id": idx, "text": f"image-{idx}"} for idx in ids]})

        blocks = [{"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{i}"}} for i in range(5)]
        out = json.loads(await collect_image_evidence(blocks, [1, 2, 3, 4, 5], "Q", "m", fake_complete))
        self.assertEqual(max_active, 2)
        self.assertEqual([item["id"] for item in out["images"]], [1, 2, 3, 4, 5])

    async def test_vision_code_scan_without_verify_or_text_uses_vision_reviewer_with_screenshot(self):
        code_reply = json.dumps([{
            "type": "code", "title": "Solution", "language": "python",
            "approach": "Print result.", "time_complexity": "O(1)", "space_complexity": "O(1)",
            "code": "print(1)",
        }])
        review_reply = json.dumps({"verdict": "pass", "issues": []})
        create = Mock(side_effect=[
            SimpleNamespace(choices=[SimpleNamespace(finish_reason="stop", message=SimpleNamespace(content=code_reply))]),
            SimpleNamespace(choices=[SimpleNamespace(finish_reason="stop", message=SimpleNamespace(content=review_reply))]),
        ])
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        with patch.object(main, "_groq_clients", [client]), patch.object(main, "VISION_MODELS", ["qwen/qwen3.8-27b"]), \
             patch.object(main, "_vision_key_cooldowns", {}), \
             patch.object(main, "try_independent_code_review", AsyncMock()) as text_reviewer:
            res = await main.solve_vision(main.VisionContent(
                image=_png_data_url(), practice_type="code", language="python", verify_answer=False, text="",
            ))
        self.assertEqual(res["language"], "python")
        text_reviewer.assert_not_awaited()
        self.assertEqual(create.call_count, 2)
        review_content = create.call_args_list[1].kwargs["messages"][1]["content"]
        self.assertTrue(any(isinstance(b, dict) and b.get("type") == "image_url" for b in review_content))

    async def test_solve_never_silently_self_confirms_when_alternate_verifier_fails(self):
        primary = json.dumps([{"type": "mcq", "answer": "Option A: Yes"}])

        async def groq_side_effect(messages, model=None, **kwargs):
            if model == "openai/gpt-oss-120b":
                return primary
            raise RuntimeError("verifier down")

        groq_mock = AsyncMock(side_effect=groq_side_effect)
        with patch.object(main, "try_groq", groq_mock), \
             patch.object(main, "TEXT_MODELS", ["openai/gpt-oss-120b", "qwen/qwen3.8-27b"]), \
             patch.object(main, "_groq_disabled_until", 0.0):
            with self.assertRaises(HTTPException) as caught:
                await main.solve_questions(main.PageContent(
                    text="Is 1 < 2?\nQuestion format: select one answer.\nA. Yes\nB. No",
                    practice_type="mcq",
                    verify_answer=True,
                    require_answer_agreement=False,
                ))
        self.assertEqual(caught.exception.status_code, 422)
        self.assertEqual(caught.exception.detail["code"], "answer_unconfirmed")
        self.assertEqual([c.kwargs["model"] for c in groq_mock.await_args_list], ["openai/gpt-oss-120b", "qwen/qwen3.8-27b"])

    async def test_auto_mode_preserves_trailing_options_beyond_text_limit(self):
        filler = "context " * 4000  # > 24000 chars
        text = "What is the answer?\n" + filler + "\nQuestion format: select one answer.\nA. Alpha\nB. TAIL_OPTION_MARKER"
        groq_mock = AsyncMock(return_value=json.dumps([{"type": "mcq", "answer": "Option B: TAIL_OPTION_MARKER"}]))
        with patch.object(main, "try_groq", groq_mock), patch.object(main, "TEXT_MODELS", ["openai/gpt-oss-120b"]):
            await main.solve_questions(main.PageContent(text=text, practice_type="auto"))
        sent = groq_mock.await_args.args[0][1]["content"]
        self.assertIn("What is the answer?", sent)
        self.assertIn("TAIL_OPTION_MARKER", sent)

    def test_clean_json_handles_deeply_nested_objects_and_final_think_option(self):
        nested = 'Here is the result:\n{"files":{"html":"<div></div>","css":"","javascript":"function f(){if(a){return 1;}}","meta":{"nested":{"ok":true}}}}\nDone.'
        parsed = json.loads(main.clean_json(nested))
        self.assertTrue(parsed[0]["files"]["meta"]["nested"]["ok"])

        think_only = "<think>Initially Option A: wrong looked plausible, then Option B: also wrong. Therefore the answer is Option C: 42.</think>"
        extracted = json.loads(main.clean_json(think_only))
        self.assertEqual(extracted[0]["answer"], "Option C: 42")

    def test_displayed_single_choices_and_non_python_string_ellipsis(self):
        choices = displayed_single_choices("Which number is prime?\nA. 4\nB. 7\nC. 9")
        self.assertEqual(choices, {"A": "4", "B": "7", "C": "9"})
        self.assertEqual(displayed_single_choices("Pick all:\nSelect ALL correct options.\nA. 1\nB. 2"), {})

        cpp_ok = json.dumps([{"type": "code", "language": "cpp", "approach": "Print status.",
                             "time_complexity": "O(1)", "space_complexity": "O(1)",
                             "code": '#include <iostream>\nint main() { std::cout << "Loading..."; return 0; }'}])
        validated = main.validate_code_results(cpp_ok, "cpp", require_code=True)
        self.assertIn("Loading...", validated)

        cpp_placeholder = json.dumps([{"type": "code", "language": "cpp", "approach": "Stub.",
                                       "time_complexity": "O(1)", "space_complexity": "O(1)",
                                       "code": "#include <iostream>\nint main() { ... return 0; }"}])
        with self.assertRaisesRegex(ValueError, "ellipsis"):
            main.validate_code_results(cpp_placeholder, "cpp", require_code=True)

    async def test_journal_trims_complete_syllabus_and_fails_closed_without_filler(self):
        captured = []

        async def bad_word_count(messages, **_kwargs):
            captured.append(json.loads(messages[1]["content"]))
            return json.dumps({k: "too short" for k in journal_module.SECTIONS})

        app = FastAPI()
        journal_module.register_journal(app, bad_word_count, None)
        endpoint = next(r.endpoint for r in app.routes if r.path == "/journal")
        with self.assertRaises(HTTPException) as caught:
            await endpoint(journal_module.JournalRequest(subject="Backend Development", number=1))
        self.assertEqual(caught.exception.status_code, 502)
        self.assertEqual(len(captured[0]["complete_syllabus"]), 10)
        self.assertTrue(all(len(v) <= 120 for v in captured[0]["complete_syllabus"].values()))

    async def test_telemetry_recorded_and_kev_disabled_by_default(self):
        with patch.dict(os.environ, {"KEV_API_URL": ""}, clear=False):
            self.assertFalse(main.kev_client.is_enabled())
            self.assertIsNone(await main.try_kev_mcq("What is 2+2?\nA. 3\nB. 4", "mcq"))
        self.assertEqual(sum(1 for r in main.app.routes if getattr(r, "path", None) == "/practice"), 1)
        self.assertEqual(sum(1 for r in main.app.routes if getattr(r, "path", None) == "/extension-release"), 1)

        with tempfile.TemporaryDirectory() as folder:
            db_path = Path(folder) / "history.db"
            create = Mock(return_value=SimpleNamespace(
                choices=[SimpleNamespace(finish_reason="stop", message=SimpleNamespace(content='{"answer":"4","uncertain":false}'))],
                usage=SimpleNamespace(prompt_tokens=11, completion_tokens=7),
            ))
            client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)), close=Mock())
            with patch.object(main, "HISTORY_DB_PATH", db_path), \
                 patch.object(main, "_groq_clients", [client]), \
                 patch.object(main, "_groq_key_cooldowns", {}), \
                 patch.object(main, "_groq_disabled_until", 0.0), \
                 patch.object(main, "TEXT_MODELS", ["openai/gpt-oss-120b"]):
                with TestClient(main.app) as http_client:
                    resp = http_client.post("/ask", json={"question": "2+2?"})
                    self.assertEqual(resp.status_code, 200)
                con = sqlite3.connect(db_path)
                cols = {row[1] for row in con.execute("PRAGMA table_info(scan_history)")}
                self.assertTrue({"latency_ms", "model", "prompt_tokens", "completion_tokens", "status_code", "error_code"}.issubset(cols))
                rows = con.execute("SELECT endpoint, latency_ms, model, prompt_tokens, completion_tokens, status_code, error_code FROM request_telemetry").fetchall()
                con.close()
                self.assertEqual(len(rows), 1)
                self.assertEqual(rows[0][0], "/ask")
                self.assertGreaterEqual(rows[0][1], 0)
                self.assertEqual(rows[0][2], "openai/gpt-oss-120b")
                self.assertEqual((rows[0][3], rows[0][4], rows[0][5], rows[0][6]), (11, 7, 200, None))

    async def test_429_tpm_message_rotates_keys_instead_of_raising_413(self):
        class RateLimitTpmError(Exception):
            status_code = 429

        def fail_tpm(**_kwargs):
            raise RateLimitTpmError("Error code: 429 - Rate limit reached for model on tokens per minute (TPM): Limit 8000, Used 5000, Requested 4500. Please try again in 2s.")

        ok_resp = SimpleNamespace(
            choices=[SimpleNamespace(finish_reason="stop", message=SimpleNamespace(content='[{"type":"mcq","answer":"Option B: 4"}]'))],
            usage=SimpleNamespace(prompt_tokens=10, completion_tokens=5),
        )
        c1 = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=Mock(side_effect=fail_tpm))))
        c2 = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=Mock(return_value=ok_resp))))
        with patch.object(main, "_groq_clients", [c1, c2]), \
             patch.object(main, "_groq_key_cooldowns", {}), \
             patch.object(main, "_groq_key_index", 0), \
             patch.object(main, "_groq_disabled_until", 0.0):
            out = await main.try_groq([{"role": "user", "content": "2+2?"}], model="openai/gpt-oss-120b")
        self.assertIn("Option B: 4", out)

    async def test_strict_text_verification_uses_third_model_tie_breaker(self):
        q = ("What is 2 + 2?\nQuestion format: select one answer.\nA. 3\nB. 4\nC. 5\nD. 6")
        primary = json.dumps([{"type": "mcq", "answer": "Option B: 4"}])
        wrong_verdict = json.dumps({"readable": True, "answers": [{"id": 1, "answer": "Option A: 3"}]})
        tie_verdict = json.dumps({"readable": True, "answers": [{"id": 1, "answer": "Option B: 4"}]})
        checker = AsyncMock(return_value=wrong_verdict)
        tie = AsyncMock(return_value=tie_verdict)
        confirmed = await vision_images.cross_check_text_answers([], primary, checker, question_text=q, require_agreement=True, tie_breaker=tie)
        self.assertEqual(confirmed, primary)
        tie.assert_awaited_once()

        tie_fail = AsyncMock(return_value=json.dumps({"readable": True, "answers": [{"id": 1, "answer": "Option C: 5"}]}))
        with self.assertRaises(vision_images.VisionUnconfirmedError):
            await vision_images.cross_check_text_answers([], primary, checker, question_text=q, require_agreement=True, tie_breaker=tie_fail)

    async def test_try_groq_omits_json_response_format_when_messages_lack_json(self):
        captured = {}

        def ok_create(**kwargs):
            captured.update(kwargs)
            return SimpleNamespace(
                choices=[SimpleNamespace(finish_reason="stop", message=SimpleNamespace(content="Plain explanation"))],
                usage=SimpleNamespace(prompt_tokens=8, completion_tokens=4),
            )

        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=ok_create)))
        with patch.object(main, "_groq_clients", [client]), \
             patch.object(main, "_groq_key_cooldowns", {}), \
             patch.object(main, "_groq_key_index", 0), \
             patch.object(main, "_groq_disabled_until", 0.0):
            out = await main.try_groq(
                [{"role": "user", "content": "Explain binary search briefly."}],
                model="qwen/qwen3.8-27b",
                structured=True,
            )
        self.assertEqual(out, "Plain explanation")
        self.assertNotIn("response_format", captured)

        captured.clear()
        with patch.object(main, "_groq_clients", [client]), \
             patch.object(main, "_groq_key_cooldowns", {}), \
             patch.object(main, "_groq_key_index", 0), \
             patch.object(main, "_groq_disabled_until", 0.0):
            await main.try_groq(
                [{"role": "user", "content": "Return JSON: {\"ok\": true}"}],
                model="openai/gpt-oss-120b",
                structured=True,
            )
        self.assertEqual(captured.get("response_format"), {"type": "json_object"})

    def test_bind_displayed_choice_matches_collapsed_multiline_code_option(self):
        choices = {
            "A": "for i in range(2):\n    print(i)",
            "B": "for i in range(1, 3):\n    print(i)",
        }
        self.assertEqual(
            vision_images.bind_displayed_choice(
                "Option B: for i in range(1, 3): print(i)",
                choices,
                matrix_math=False,
            ),
            "B",
        )
        self.assertIsNone(
            vision_images.bind_displayed_choice(
                "Option A: for i in range(1, 3): print(i)",
                choices,
                matrix_math=False,
            )
        )

    def test_bind_displayed_choice_matches_katex_math_operators(self):
        choices = {
            "A": "T_n = a + (n - 1)d",
            "B": r"T_n = a \times r^{n-1}",
            "C": "T_n = 1 / [a + (n - 1)d]",
            "D": "T_n = a / r^n",
        }
        self.assertEqual(
            vision_images.bind_displayed_choice("Option B: T_n = a * r^(n-1)", choices, matrix_math=False),
            "B",
        )

    async def test_tie_breaker_accepts_two_of_three_agreement_on_second_choice(self):
        q = ("What is 2 + 2?\nQuestion format: select one answer.\nA. 3\nB. 4\nC. 5\nD. 6")
        primary = json.dumps([{"type": "mcq", "answer": "Option A: 3"}])
        second_verdict = json.dumps({"readable": True, "answers": [{"id": 1, "answer": "Option B: 4"}]})
        checker = AsyncMock(return_value=second_verdict)
        tie = AsyncMock(return_value=second_verdict)
        confirmed = await vision_images.cross_check_text_answers(
            [], primary, checker, question_text=q, require_agreement=True, tie_breaker=tie
        )
        self.assertEqual(json.loads(confirmed)[0]["answer"], "Option B: 4")

    async def test_nonstrict_solve_does_not_call_disputed_choice_verified(self):
        q = ("What will this code print?\nimport numpy as np\nu = np.array([9, 2, 6])\nprint(int(u[-1]) + u[0])\n"
             "Question format: select one answer.\nA. 15\nB. 11\nC. 8\nD. Error")

        async def groq_mock(_messages, model=None, **_kwargs):
            if model == "openai/gpt-oss-120b":
                return json.dumps([{"type": "mcq", "question": "What will this code print?", "reasoning": "6+9=15", "answer": "Option A: 15"}])
            if model == "openai/gpt-oss-20b":
                return json.dumps({"readable": True, "answers": [{"id": 1, "answer": "Option B: 11"}]})
            return json.dumps({"readable": True, "answers": [{"id": 1, "answer": "Option C: 8"}]})

        with patch.object(main, "try_groq", groq_mock), \
             patch.object(main, "try_kev_mcq", new=AsyncMock(return_value=None)), \
             patch.object(main, "TEXT_MODELS", ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"]), \
             patch.object(main, "FAST_SCAN_MODE", True), \
             patch.object(main, "_groq_clients", [object()]), \
             patch.object(main, "_groq_disabled_until", 0.0):
            client = TestClient(main.app)
            resp = client.post("/solve", json={
                "text": q,
                "url": "https://learning.ccbp.in/default-question/practice/test",
                "practice_type": "mcq",
                "verify_answer": True,
                "require_answer_agreement": False,
            })
        self.assertEqual(resp.status_code, 422)
        body = resp.json()
        self.assertEqual(body["detail"]["code"], "answer_unconfirmed")


if __name__ == "__main__":
    unittest.main()
