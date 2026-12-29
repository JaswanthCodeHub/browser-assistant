"""Finite, versioned accuracy and latency benchmark suite for Browser Assistant."""

import asyncio
import json
import os
import time
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import httpx
from fastapi import HTTPException
from fastapi.testclient import TestClient

import kev_client
import main


BENCHMARK_VERSION = "1.0.0"

_TINY_PNG_B64 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk"
    "+A8AAQUBAScY42YAAAAASUVORK5CYII="
)


def _mock_groq_response(payload):
    content = payload if isinstance(payload, str) else json.dumps(payload)
    return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=content))])


def _summarize_benchmark(records: list[dict]) -> dict:
    total = len(records)
    correct = sum(1 for r in records if r["status"] == "correct")
    abstained = sum(1 for r in records if r["status"] == "abstained")
    incorrect = sum(1 for r in records if r["status"] == "incorrect")
    max_ms = max((r["elapsed_ms"] for r in records), default=0.0)
    total_ms = sum(r["elapsed_ms"] for r in records)
    return {
        "benchmark_version": BENCHMARK_VERSION,
        "total": total,
        "correct": correct,
        "abstained": abstained,
        "incorrect": incorrect,
        "max_case_ms": round(max_ms, 2),
        "total_ms": round(total_ms, 2),
    }


class BenchmarkSuiteTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        main.clear_response_cache()

    async def test_finite_versioned_accuracy_and_latency_benchmark(self):
        records: list[dict] = []
        suite_start = time.perf_counter()

        async def record_case(case_id: str, category: str, max_ms: float, runner):
            t0 = time.perf_counter()
            status = await runner()
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            self.assertLess(elapsed_ms, max_ms, f"{case_id} exceeded latency cap {max_ms}ms ({elapsed_ms:.1f}ms)")
            records.append({
                "id": case_id,
                "category": category,
                "status": status,
                "elapsed_ms": elapsed_ms,
            })

        # 1. Text QA (/ask) - grounded + insufficient evidence abstention
        async def run_text_qa_grounded():
            client = TestClient(main.app)
            ask_json = json.dumps({
                "answer": "Binary search runs in O(log n) worst-case time on sorted arrays.",
                "uncertain": False,
            })
            with patch.object(main, "try_groq", AsyncMock(return_value=ask_json)):
                resp = client.post("/ask", json={
                    "question": "What is the time complexity of binary search?",
                })
            return "correct" if (resp.status_code == 200 and "O(log n)" in resp.json()["answer"] and not resp.json()["uncertain"]) else "incorrect"

        async def run_text_qa_insufficient():
            client = TestClient(main.app)
            ask_json = json.dumps({
                "answer": "Not enough visible information to confirm the release year.",
                "uncertain": True,
            })
            with patch.object(main, "try_groq", AsyncMock(return_value=ask_json)):
                resp = client.post("/ask", json={
                    "question": "What year was the hidden internal tool deployed?",
                })
            return "abstained" if (resp.status_code == 200 and resp.json()["uncertain"]) else "incorrect"

        await record_case("qa-grounded", "text_qa", 500.0, run_text_qa_grounded)
        await record_case("qa-insufficient-evidence", "ambiguous", 500.0, run_text_qa_insufficient)

        # 2. MCQ: verified single-select, multi-select, and opt-in Kev fast router
        async def run_mcq_single_verified():
            q = (
                "Which HTTP status code indicates a resource was created?\n"
                "Question format: select one answer.\n"
                "A. 200\nB. 201\nC. 204\nD. 404"
            )
            async def fake_groq(_msgs, model=None, **_kw):
                if model == "solver":
                    return json.dumps([{"type": "mcq", "answer": "Option B: 201"}])
                return json.dumps({"readable": True, "answers": [{"id": 1, "answer": "Option B: 201"}]})
            with patch.object(main, "try_groq", side_effect=fake_groq), \
                 patch.object(main, "TEXT_MODELS", ["solver", "checker"]):
                res = await main.solve_questions(main.PageContent(
                    text=q, url="https://example.test/bench-mcq-1",
                    practice_type="mcq", verify_answer=True, require_answer_agreement=True,
                ))
            ans = json.loads(res["results"])[0]["answer"]
            return "correct" if (res["answer_verified"] and ans == "Option B: 201") else "incorrect"

        async def run_mcq_multi_select():
            q = (
                "Which of the following are prime numbers?\n"
                "Question format: Select all that apply.\n"
                "A. 2\nB. 4\nC. 5\nD. 9"
            )
            async def fake_groq(_msgs, model=None, **_kw):
                if model == "solver":
                    return json.dumps([{"type": "mcq", "answer": "Option A: 2; Option C: 5"}])
                return json.dumps({
                    "readable": True,
                    "options": [
                        {"letter": "A", "correct": True},
                        {"letter": "B", "correct": False},
                        {"letter": "C", "correct": True},
                        {"letter": "D", "correct": False},
                    ],
                })
            with patch.object(main, "try_groq", side_effect=fake_groq), \
                 patch.object(main, "TEXT_MODELS", ["solver", "checker"]):
                res = await main.solve_questions(main.PageContent(
                    text=q, url="https://example.test/bench-mcq-multi",
                    practice_type="mcq", verify_answer=True, require_answer_agreement=True,
                ))
            ans = json.loads(res["results"])[0]["answer"]
            return "correct" if ("Option A: 2" in ans and "Option C: 5" in ans) else "incorrect"

        async def run_mcq_kev_router():
            q = (
                "Which command stages changes in git?\n"
                "Question format: select one answer.\n"
                "A. git add\nB. git reset\nC. git rm\nD. git clean"
            )
            def handler(_request):
                return httpx.Response(200, json={
                    "model": "kev-latest",
                    "answers": {
                        "mcq": {
                            "type": "choice",
                            "choice": "A",
                            "probabilities": {"A": 0.94, "B": 0.02, "C": 0.02, "D": 0.02},
                        }
                    },
                    "latency_ms": 9.2,
                })
            transport = httpx.MockTransport(handler)
            real_async_client = httpx.AsyncClient
            with patch.dict(os.environ, {
                "KEV_API_URL": "http://127.0.0.1:8080",
                "KEV_MODEL": "kev-latest",
                "KEV_CONFIDENCE_THRESHOLD": "0.75",
            }, clear=False), \
                 patch.object(kev_client.httpx, "AsyncClient", side_effect=lambda **kw: real_async_client(**{**kw, "transport": transport})), \
                 patch.object(main, "try_groq", AsyncMock(return_value="[]")) as groq:
                res = await main.solve_questions(main.PageContent(
                    text=q, url="https://example.test/bench-kev-mcq",
                    practice_type="mcq", verify_answer=False,
                ))
            groq.assert_not_awaited()
            ans = json.loads(res["results"])[0]["answer"]
            return "correct" if ("kev" in res["provider"].lower() and ans == "Option A: git add") else "incorrect"

        await record_case("mcq-single-verified", "mcq", 500.0, run_mcq_single_verified)
        await record_case("mcq-multi-select", "mcq", 500.0, run_mcq_multi_select)
        await record_case("mcq-kev-fast-router", "mcq", 500.0, run_mcq_kev_router)

        # 3. Deterministic Shuffled Event Ordering (0 LLM calls)
        ordering_cases = [
            (
                "order-merge",
                "Rearrange the steps to merge two sorted linked lists:\n"
                "Reorder ALL items.\n"
                "1. Return the merged list starting from the next of the dummy node\n"
                "2. Initialize pointers for the first and second list\n"
                "3. Append remaining nodes of either list to the merged list\n"
                "4. Create a dummy node to serve as the head of the merged list\n"
                "5. Compare elements of both lists and link the smaller node to the merged list\n"
                "6. Traverse both lists simultaneously",
                lambda ans: ans == [2, 4, 6, 5, 3, 1],
            ),
            (
                "order-stack-empty",
                "Arrange the steps in the correct order for the stack empty() operation:\n"
                "Reorder ALL items.\n"
                "1. Return false otherwise\n"
                "2. Check if top == -1\n"
                "3. Return true if top == -1",
                lambda ans: ans == [2, 3, 1],
            ),
            (
                "order-nge",
                "Arrange the steps of the optimal stack-based approach to find the NGE in the correct order:\n"
                "Reorder ALL items.\n"
                "1. Push the current element onto the stack\n"
                "2. Initialize a result array with -1 values\n"
                "3. Return the result array ans\n"
                "4. Loop through each element from the end of the array to the beginning\n"
                "5. If the stack is not empty, set the top of the stack as the next greater element\n"
                "6. Use a while loop to remove elements from the stack that are less than or equal to the current element",
                lambda ans: ans == [2, 4, 6, 5, 1, 3],
            ),
        ]
        for cid, text, checker in ordering_cases:
            async def run_order(prompt=text, fn=checker):
                with patch.object(main, "try_groq", AsyncMock(return_value="[]")) as groq:
                    res = await main.solve_questions(main.PageContent(
                        text=prompt, url=f"https://example.test/{cid}",
                        practice_type="mcq", verify_answer=True, require_answer_agreement=True,
                    ))
                groq.assert_not_awaited()
                ans = json.loads(res["results"])[0]["answer"]
                return "correct" if fn(ans) else "incorrect"
            await record_case(cid, "ordering", 250.0, run_order)

        # 4. Charts, Matrices, Arithmetic & Deterministic Short-Circuits
        async def run_matrix_inverse():
            q = (
                "For A = [[2, 1], [1, 1]], what is A^{-1}?\n"
                "Question format: Select one answer.\n"
                "A. [[1, -1], [-1, 2]]\nB. [[2, -1], [-1, 1]]\nC. [[1, 1], [1, 2]]\nD. [[-1, 1], [1, -2]]"
            )
            with patch.object(main, "try_groq", AsyncMock(return_value="[]")) as groq:
                res = await main.solve_questions(main.PageContent(
                    text=q, url="https://example.test/bench-matrix-inv",
                    practice_type="mcq", verify_answer=True, require_answer_agreement=True,
                ))
            groq.assert_not_awaited()
            ans = json.loads(res["results"])[0]["answer"]
            return "correct" if ans == "Option A: [[1, -1], [-1, 2]]" else "incorrect"

        async def run_matrix_rref_pivots():
            q = (
                "How many pivot positions does the following RREF matrix have? [[1, 0, 2], [0, 1, -1], [0, 0, 0]]\n"
                "Question format: Select one answer.\n"
                "A. 1\nB. 2\nC. 3\nD. 0"
            )
            with patch.object(main, "try_groq", AsyncMock(return_value="[]")) as groq:
                res = await main.solve_questions(main.PageContent(
                    text=q, url="https://example.test/bench-matrix-rref",
                    practice_type="mcq", verify_answer=True, require_answer_agreement=True,
                ))
            groq.assert_not_awaited()
            ans = json.loads(res["results"])[0]["answer"]
            return "correct" if ans == "Option B: 2" else "incorrect"

        async def run_relu_parallel():
            q = (
                "An MLP has ReLU between two matrix multiplications. Why does tensor parallelism still work?\n"
                "Question format: Select one answer.\n"
                "A. ReLU merges shards globally\n"
                "B. ReLU operates elementwise, so each shard can apply it independently.\n"
                "C. ReLU removes the weights\n"
                "D. ReLU forces sequential execution"
            )
            with patch.object(main, "try_groq", AsyncMock(return_value="[]")) as groq:
                res = await main.solve_questions(main.PageContent(
                    text=q, url="https://example.test/bench-relu",
                    practice_type="mcq", verify_answer=True, require_answer_agreement=True,
                ))
            groq.assert_not_awaited()
            ans = json.loads(res["results"])[0]["answer"]
            return "correct" if ans.startswith("Option B:") else "incorrect"

        async def run_row_parallel():
            q = (
                "In row parallelism, why must the input also be split, not just the weights?\n"
                "Question format: Select one answer.\n"
                "A. To duplicate memory across devices\n"
                "B. So that the input shape matches the corresponding weight shard.\n"
                "C. To avoid activation functions\n"
                "D. To skip communication"
            )
            with patch.object(main, "try_groq", AsyncMock(return_value="[]")) as groq:
                res = await main.solve_questions(main.PageContent(
                    text=q, url="https://example.test/bench-row-par",
                    practice_type="mcq", verify_answer=True, require_answer_agreement=True,
                ))
            groq.assert_not_awaited()
            ans = json.loads(res["results"])[0]["answer"]
            return "correct" if ans.startswith("Option B:") else "incorrect"

        async def run_arithmetic_det():
            q = (
                "What is (15 * 200) / 100 + 12?\n"
                "Question format: select one answer.\n"
                "A. 30\nB. 42\nC. 45\nD. 52"
            )
            with patch.object(main, "try_groq", AsyncMock(return_value="[]")) as groq:
                res = await main.solve_questions(main.PageContent(
                    text=q, url="https://example.test/bench-arith",
                    practice_type="mcq", verify_answer=True, require_answer_agreement=True,
                ))
            groq.assert_not_awaited()
            ans = json.loads(res["results"])[0]["answer"]
            return "correct" if ans == "Option B: 42" else "incorrect"

        async def run_chart_relative_pct():
            ans = [{"type": "mcq", "question": "By what percent are boys (600) more than girls (480)?", "answer": "Option C: 25%"}]
            verdict = {"readable": True, "answers": [{"id": 1, "answer": "Option C: 25%"}]}
            create = Mock(side_effect=[_mock_groq_response(ans), _mock_groq_response(verdict)])
            client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
            with patch.object(main, "_groq_clients", [client]), \
                 patch.object(main, "VISION_MODELS", ["test-vision"]), \
                 patch.object(main, "compress_image_base64", return_value=_TINY_PNG_B64):
                res = await main.solve_vision(main.VisionContent(
                    image=_TINY_PNG_B64, url="https://example.test/bench-chart", practice_type="mcq",
                ))
            return "correct" if (res["answer_verified"] and json.loads(res["results"])[0]["answer"] == "Option C: 25%") else "incorrect"

        await record_case("matrix-inverse-2x2", "matrices", 250.0, run_matrix_inverse)
        await record_case("matrix-rref-pivots", "matrices", 250.0, run_matrix_rref_pivots)
        await record_case("relu-parallel", "matrices", 250.0, run_relu_parallel)
        await record_case("row-parallel", "matrices", 250.0, run_row_parallel)
        await record_case("arithmetic-pct", "matrices", 250.0, run_arithmetic_det)
        await record_case("chart-relative-pct", "charts", 500.0, run_chart_relative_pct)

        # 5. 1 / 3 / 5-image vision (5-image runs evidence batches in parallel)
        async def run_vision_1_image():
            ans = [{"type": "mcq", "question": "What node is root?", "answer": "Option A: 10"}]
            verdict = {"readable": True, "answers": [{"id": 1, "answer": "Option A: 10"}]}
            create = Mock(side_effect=[_mock_groq_response(ans), _mock_groq_response(verdict)])
            client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
            with patch.object(main, "_groq_clients", [client]), \
                 patch.object(main, "VISION_MODELS", ["test-vision"]), \
                 patch.object(main, "compress_image_base64", return_value=_TINY_PNG_B64):
                res = await main.solve_vision(main.VisionContent(
                    image=_TINY_PNG_B64, url="https://example.test/bench-vis-1", practice_type="mcq",
                ))
            return "correct" if json.loads(res["results"])[0]["answer"] == "Option A: 10" else "incorrect"

        async def run_vision_3_images():
            ans = [{"type": "mcq", "question": "What is the combined total?", "answer": "Option D: 90"}]
            verdict = {"readable": True, "answers": [{"id": 1, "answer": "Option D: 90"}]}
            create = Mock(side_effect=[_mock_groq_response(ans), _mock_groq_response(verdict)])
            client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
            imgs = [f"img{i}-{_TINY_PNG_B64}" for i in range(3)]
            with patch.object(main, "_groq_clients", [client]), \
                 patch.object(main, "VISION_MODELS", ["test-vision"]), \
                 patch.object(main, "compress_image_base64", side_effect=lambda x, **_: x):
                res = await main.solve_vision(main.VisionContent(
                    image=imgs[0], images=imgs[1:], url="https://example.test/bench-vis-3", practice_type="mcq",
                ))
            return "correct" if json.loads(res["results"])[0]["answer"] == "Option D: 90" else "incorrect"

        async def run_vision_5_images_parallel():
            ans = [{"type": "mcq", "question": "Which step appears on image 5?", "answer": "Option B: Commit"}]
            verdict = {"readable": True, "answers": [{"id": 1, "answer": "Option B: Commit"}]}
            def fake_create(**kw):
                messages = kw["messages"]
                content = messages[1]["content"]
                text_block = content[0]["text"] if isinstance(content, list) else str(content)
                if "[1, 2, 3]" in text_block:
                    time.sleep(0.03)
                    return _mock_groq_response({"images": [{"id": i, "text": f"part {i}"} for i in (1, 2, 3)]})
                if "[4, 5]" in text_block:
                    time.sleep(0.03)
                    return _mock_groq_response({"images": [{"id": i, "text": f"part {i}"} for i in (4, 5)]})
                if '"readable"' in str(messages[0].get("content", "")).lower():
                    return _mock_groq_response(verdict)
                return _mock_groq_response(ans)
            client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=fake_create)))
            imgs = [f"img{i}-{_TINY_PNG_B64}" for i in range(5)]
            with patch.object(main, "_groq_clients", [client]), \
                 patch.object(main, "VISION_MODELS", ["test-vision"]), \
                 patch.object(main, "compress_image_base64", side_effect=lambda x, **_: x):
                res = await main.solve_vision(main.VisionContent(
                    image=imgs[0], images=imgs[1:], url="https://example.test/bench-vis-5",
                    practice_type="mcq",
                ))
            return "correct" if json.loads(res["results"])[0]["answer"] == "Option B: Commit" else "incorrect"

        await record_case("vision-1-image", "vision", 500.0, run_vision_1_image)
        await record_case("vision-3-images", "vision", 500.0, run_vision_3_images)
        await record_case("vision-5-images-parallel", "vision", 500.0, run_vision_5_images_parallel)

        # 6. Coding (Python & C++)
        async def run_code_python():
            sol = [{
                "type": "code", "title": "Two Sum", "language": "python",
                "approach": "Hash map lookup in one pass.", "time_complexity": "O(n)", "space_complexity": "O(n)",
                "code": "def two_sum(nums, target):\n    seen = {}\n    for i, x in enumerate(nums):\n        if target - x in seen:\n            return [seen[target - x], i]\n        seen[x] = i\n    return []\n",
            }]
            with patch.object(main, "try_groq", AsyncMock(return_value=json.dumps(sol))), \
                 patch.object(main, "TEXT_MODELS", ["openai/gpt-oss-120b"]):
                res = await main.solve_questions(main.PageContent(
                    text="Write a Python function two_sum(nums, target).",
                    url="https://example.test/bench-code-py",
                    practice_type="code", language="python", review_before_submit=False,
                ))
            item = json.loads(res["results"])[0]
            return "correct" if (item["language"] == "python" and "def two_sum" in item["code"]) else "incorrect"

        async def run_code_cpp():
            sol = [{
                "type": "code", "title": "Reverse String", "language": "cpp",
                "approach": "Two-pointer swap.", "time_complexity": "O(n)", "space_complexity": "O(1)",
                "code": "#include <iostream>\n#include <string>\n#include <algorithm>\nusing namespace std;\nint main() { string s; cin >> s; reverse(s.begin(), s.end()); cout << s; return 0; }\n",
            }]
            with patch.object(main, "try_groq", AsyncMock(return_value=json.dumps(sol))), \
                 patch.object(main, "TEXT_MODELS", ["openai/gpt-oss-120b"]):
                res = await main.solve_questions(main.PageContent(
                    text="Write a C++ program to reverse a string.",
                    url="https://example.test/bench-code-cpp",
                    practice_type="code", language="cpp", review_before_submit=False,
                ))
            item = json.loads(res["results"])[0]
            return "correct" if (item["language"] == "cpp" and "#include <iostream>" in item["code"]) else "incorrect"

        await record_case("code-python", "coding", 500.0, run_code_python)
        await record_case("code-cpp", "coding", 500.0, run_code_cpp)

        # 7. Ambiguous / disagreeing strict cases -> must fail closed / abstain
        async def run_strict_disagreement_abstains():
            q = (
                "Which algorithm runs faster on all inputs?\n"
                "Question format: select one answer.\n"
                "A. Merge Sort\nB. Quick Sort"
            )
            async def fake_groq(_msgs, model=None, **_kw):
                if model == "solver":
                    return json.dumps([{"type": "mcq", "answer": "Option A: Merge Sort"}])
                return json.dumps({"readable": True, "answers": [{"id": 1, "answer": "Option B: Quick Sort"}]})
            with patch.object(main, "try_groq", side_effect=fake_groq), \
                 patch.object(main, "TEXT_MODELS", ["solver", "checker"]):
                try:
                    await main.solve_questions(main.PageContent(
                        text=q, url="https://example.test/bench-ambiguous",
                        practice_type="mcq", verify_answer=True, require_answer_agreement=True,
                    ))
                    return "incorrect"
                except HTTPException as exc:
                    return "abstained" if exc.status_code == 422 else "incorrect"

        await record_case("ambiguous-strict-disagreement", "ambiguous", 500.0, run_strict_disagreement_abstains)

        summary = _summarize_benchmark(records)
        total_wall_ms = (time.perf_counter() - suite_start) * 1000.0
        self.assertEqual(summary["benchmark_version"], BENCHMARK_VERSION)
        self.assertGreaterEqual(summary["total"], 15)
        self.assertEqual(summary["incorrect"], 0, f"Unexpected incorrect benchmark cases: {records}")
        self.assertEqual(summary["correct"] + summary["abstained"], summary["total"])
        self.assertLess(total_wall_ms, 5000.0)


if __name__ == "__main__":
    unittest.main()
