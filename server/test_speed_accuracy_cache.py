"""Offline tests for parallel verification, deterministic solvers, response cache, fast routing, and Ollama fail-fast probe."""

import asyncio
import json
import socket
import time
import unittest
from unittest.mock import AsyncMock, Mock, patch

from fastapi import HTTPException
from fastapi.testclient import TestClient

import main
import vision_images


class ParallelVerificationTests(unittest.IsolatedAsyncioTestCase):
    async def test_collect_image_evidence_runs_5_image_batches_in_parallel(self):
        blocks = [{"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,img{i}"}} for i in range(5)]
        positions = [1, 2, 3, 4, 5]
        entered = 0
        both_started = asyncio.Event()

        async def fake_complete(messages, _model):
            nonlocal entered
            entered += 1
            if entered >= 2:
                both_started.set()
            await asyncio.wait_for(both_started.wait(), timeout=0.5)
            prompt = messages[1]["content"][0]["text"]
            if "[1, 2, 3]" in prompt:
                return json.dumps({"images": [{"id": i, "text": f"evidence {i}"} for i in (1, 2, 3)]})
            return json.dumps({"images": [{"id": i, "text": f"evidence {i}"} for i in (4, 5)]})

        raw = await vision_images.collect_image_evidence(blocks, positions, "Q", "test-vision", fake_complete, batch_size=3)
        parsed = json.loads(raw)
        self.assertEqual([entry["id"] for entry in parsed["images"]], [1, 2, 3, 4, 5])

    async def test_solve_questions_parallelizes_primary_and_independent_check_within_budget(self):
        question = (
            "Which data structure uses LIFO?\n"
            "Question format: select one answer.\n"
            "A. Queue\nB. Stack\nC. Heap\nD. Graph"
        )
        entered = 0
        both_entered = asyncio.Event()

        async def concurrent_groq(messages, model=None, **_kwargs):
            nonlocal entered
            entered += 1
            if entered >= 2:
                both_entered.set()
            await asyncio.wait_for(both_entered.wait(), timeout=0.5)
            if model == "solver":
                return json.dumps([{"type": "mcq", "answer": "Option B: Stack"}])
            return json.dumps({"readable": True, "answers": [{"id": 1, "answer": "Option B: Stack"}]})

        token = main._groq_budget.set((0, 0))
        try:
            with patch.object(main, "try_groq", side_effect=concurrent_groq), \
                 patch.object(main, "TEXT_MODELS", ["solver", "checker"]), \
                 patch.object(main, "_groq_disabled_until", 0.0):
                res = await main.solve_questions(main.PageContent(
                    text=question, url="https://example.test/quiz",
                    practice_type="mcq", verify_answer=True, require_answer_agreement=True,
                ))
        finally:
            main._groq_budget.reset(token)
        self.assertTrue(res["answer_verified"])
        self.assertTrue(res["answer_agreement"])
        self.assertEqual(json.loads(res["results"])[0]["answer"], "Option B: Stack")


class DeterministicSolverTests(unittest.IsolatedAsyncioTestCase):
    async def test_arithmetic_mcq_and_free_response_short_circuit_without_llm(self):
        mcq = (
            "What is 17 * 24 + 5?\n"
            "Question format: select one answer.\n"
            "A. 408\nB. 413\nC. 415\nD. 420"
        )
        pct = (
            "Calculate 25% of 80\n"
            "Question format: select one answer.\n"
            "A. 15\nB. 20\nC. 25\nD. 30"
        )
        free = (
            "Evaluate (18 + 6) / 4\n"
            "Question format: Free response. Return only the exact value."
        )
        with patch.object(main, "try_groq", new_callable=AsyncMock) as groq, \
             patch.object(main, "try_ollama", new_callable=AsyncMock) as ollama:
            for text, expected in ((mcq, "Option B: 413"), (pct, "Option B: 20"), (free, "6")):
                res = await main.solve_questions(main.PageContent(
                    text=text, url="https://example.test", practice_type="mcq",
                    verify_answer=True, require_answer_agreement=True,
                ))
                self.assertTrue(res["answer_verified"])
                self.assertTrue(res["answer_agreement"])
                self.assertEqual(json.loads(res["results"])[0]["answer"], expected)
            groq.assert_not_awaited()
            ollama.assert_not_awaited()

    def test_arithmetic_solver_rejects_unsafe_or_oversized_expressions(self):
        for bad in (
            "Evaluate __import__('os').system('echo hi')\nQuestion format: Free response. Return only the exact value.",
            "Evaluate 9 ** 999999\nQuestion format: Free response. Return only the exact value.",
            "What is x + 5?\nQuestion format: Free response. Return only the exact value.",
        ):
            self.assertIsNone(vision_images.solve_arithmetic_question(bad))

    async def test_sentence_rearrangement_mcq_short_circuits_when_unique_option_matches(self):
        text = (
            "Rearrange the sentence fragments: available / or / are / either / teachers / the / the / principal\n"
            "Question format: select one answer.\n"
            "A. Either the principal or the teachers are available.\n"
            "B. Either principal or teachers are available.\n"
            "C. Either the principal or the teachers is available."
        )
        with patch.object(main, "try_groq", new_callable=AsyncMock) as groq:
            res = await main.solve_questions(main.PageContent(
                text=text, url="https://example.test", practice_type="mcq",
                verify_answer=True, require_answer_agreement=True,
            ))
        self.assertTrue(res["answer_verified"])
        self.assertEqual(json.loads(res["results"])[0]["answer"], "Option A: Either the principal or the teachers are available.")
        groq.assert_not_awaited()


class ResponseCacheTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        main.clear_response_cache()

    async def test_identical_solve_and_ask_payloads_use_short_ttl_cache(self):
        reply = json.dumps([{"type": "mcq", "answer": "Option A: 4"}])
        groq = AsyncMock(return_value=reply)
        with patch.object(main, "try_groq", groq), patch.object(main, "TEXT_MODELS", ["solver"]):
            req = main.PageContent(text="What is two plus two?\nA. 4\nB. 5", url="https://example.test", practice_type="mcq")
            r1 = await main.solve_questions(req)
            r2 = await main.solve_questions(req)
        self.assertEqual(r1["results"], r2["results"])
        self.assertEqual(groq.await_count, 1)

        ask_groq = AsyncMock(return_value='{"answer":"Paris","uncertain":false}')
        with patch.object(main, "try_groq", ask_groq), patch.object(main, "TEXT_MODELS", ["solver"]):
            with TestClient(main.app) as client:
                a1 = client.post("/ask", json={"question": "Capital of France?"})
                a2 = client.post("/ask", json={"question": "Capital of France?"})
        self.assertEqual(a1.status_code, 200)
        self.assertEqual(a2.status_code, 200)
        self.assertEqual(a1.json()["answer"], "Paris")
        self.assertEqual(ask_groq.await_count, 1)

    async def test_cache_expires_after_ttl_and_respects_max_entries(self):
        reply = json.dumps([{"type": "mcq", "answer": "Option A: 4"}])
        groq = AsyncMock(return_value=reply)
        now = [100.0]
        with patch.object(main, "try_groq", groq), \
             patch.object(main, "TEXT_MODELS", ["solver"]), \
             patch.object(main, "RESPONSE_CACHE_TTL_SECONDS", 5.0), \
             patch.object(main, "RESPONSE_CACHE_MAX_ENTRIES", 2), \
             patch.object(main.time, "monotonic", side_effect=lambda: now[0]):
            await main.solve_questions(main.PageContent(text="Q1?", url="https://example.test", practice_type="mcq"))
            await main.solve_questions(main.PageContent(text="Q2?", url="https://example.test", practice_type="mcq"))
            await main.solve_questions(main.PageContent(text="Q3?", url="https://example.test", practice_type="mcq"))
            # Q1 was evicted by LRU size bound 2
            await main.solve_questions(main.PageContent(text="Q1?", url="https://example.test", practice_type="mcq"))
            self.assertEqual(groq.await_count, 4)
            # Q1 is now cached while within TTL
            await main.solve_questions(main.PageContent(text="Q1?", url="https://example.test", practice_type="mcq"))
            self.assertEqual(groq.await_count, 4)
            # Advance past TTL -> cache miss
            now[0] += 10.0
            await main.solve_questions(main.PageContent(text="Q1?", url="https://example.test", practice_type="mcq"))
            self.assertEqual(groq.await_count, 5)


class FastModelRoutingTests(unittest.IsolatedAsyncioTestCase):
    async def test_fast_model_routes_non_strict_mcq_while_code_keeps_reasoning_model(self):
        mcq_reply = json.dumps([{"type": "mcq", "answer": "Option A: Yes"}])
        code_reply = json.dumps([{
            "type": "code", "title": "Sol", "language": "python",
            "approach": "Return 1", "time_complexity": "O(1)", "space_complexity": "O(1)",
            "code": "def f():\n    return 1\n",
        }])
        groq = AsyncMock(side_effect=[mcq_reply, code_reply])
        with patch.object(main, "try_groq", groq), \
             patch.object(main, "GROQ_FAST_MODEL", "llama-3.1-8b-instant"), \
             patch.object(main, "TEXT_MODELS", ["openai/gpt-oss-120b"]):
            r_mcq = await main.solve_questions(main.PageContent(
                text="Simple question?\nA. Yes\nB. No", url="https://example.test",
                practice_type="mcq", verify_answer=False,
            ))
            r_code = await main.solve_questions(main.PageContent(
                text="Write a Python function f returning 1", url="https://example.test",
                practice_type="code", language="python", review_before_submit=False,
            ))
        self.assertIn("llama-3.1-8b-instant", r_mcq["provider"])
        self.assertIn("openai/gpt-oss-120b", r_code["provider"])


class OllamaFailFastTests(unittest.IsolatedAsyncioTestCase):
    async def test_unreachable_ollama_fails_fast_without_180s_hang(self):
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.bind(("127.0.0.1", 0))
        unused_port = sock.getsockname()[1]
        sock.close()

        t0 = time.monotonic()
        with patch.object(main, "OLLAMA_HOST", f"http://127.0.0.1:{unused_port}"), \
             patch.object(main, "OLLAMA_CONNECT_TIMEOUT_SECONDS", 0.5), \
             patch.object(main, "OLLAMA_TIMEOUT_SECONDS", 180):
            with self.assertRaises(Exception) as caught:
                await main.try_ollama([{"role": "user", "content": "hi"}])
        elapsed = time.monotonic() - t0
        self.assertLess(elapsed, 3.0)
        self.assertIn("unreachable", str(caught.exception).lower())


if __name__ == "__main__":
    unittest.main()
