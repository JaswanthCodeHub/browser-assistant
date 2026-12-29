import asyncio
import json
import sys
import time
import types
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import main


class FakeBadRequestError(Exception):
    def __init__(self, status_code, message, body=None):
        super().__init__(message)
        self.status_code = status_code
        self.body = body


class FakeClient:
    def __init__(self, name):
        self.name = name
        self._ba_managed_key = True


def make_completion(content, finish_reason='stop', completion_tokens=50):
    choice = types.SimpleNamespace(
        finish_reason=finish_reason,
        message=types.SimpleNamespace(content=content),
    )
    usage = types.SimpleNamespace(completion_tokens=completion_tokens, prompt_tokens=20)
    return types.SimpleNamespace(choices=[choice], usage=usage)


class BackendAndErrorHandlingTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.orig_clients = list(main._groq_clients)
        self.orig_cooldowns = dict(main._groq_key_cooldowns)
        self.orig_disabled = main._groq_disabled_until
        self.orig_index = main._groq_key_index
        main._groq_cooldowns_reset = None
        main._groq_key_cooldowns.clear()
        main._groq_disabled_until = 0.0
        main._groq_key_index = 0

    def tearDown(self):
        main._groq_clients[:] = self.orig_clients
        main._groq_key_cooldowns.clear()
        main._groq_key_cooldowns.update(self.orig_cooldowns)
        main._groq_disabled_until = self.orig_disabled
        main._groq_key_index = self.orig_index

    async def test_output_parse_failed_retries_with_low_effort_and_unstructured(self):
        c1 = FakeClient('k1')
        main._groq_clients[:] = [c1]
        seen_kwargs = []

        def fake_call(client, **kwargs):
            seen_kwargs.append(dict(kwargs))
            if len(seen_kwargs) == 1:
                raise FakeBadRequestError(
                    400,
                    "Error code: 400 - output_parse_failed",
                    body={"error": {"code": "output_parse_failed", "message": "Parsing failed."}},
                )
            return make_completion('[{"type":"code","language":"cpp","title":"Ok","code":"int main(){return 0;}","approach":"a","time_complexity":"O(1)","space_complexity":"O(1)"}]'), 5000, 1.0

        with patch.object(main, '_call_groq_with_headers', side_effect=fake_call):
            raw = await main.try_groq([{"role": "user", "content": "hi"}], model="openai/gpt-oss-20b", structured=True)
        self.assertIn('"type":"code"', raw)
        self.assertEqual(len(seen_kwargs), 2)
        self.assertEqual(seen_kwargs[1].get('reasoning_effort'), 'low')
        self.assertNotIn('response_format', seen_kwargs[1])

    async def test_429_with_4010_or_402_request_id_does_not_get_auth_cooldown(self):
        c1, c2 = FakeClient('k1'), FakeClient('k2')
        main._groq_clients[:] = [c1, c2]

        def fake_call(client, **kwargs):
            if client is c1:
                raise FakeBadRequestError(
                    429,
                    "Error code: 429 - Requested 4010 tokens, request req_402abc. Please try again in 2s.",
                    body={"error": {"code": "rate_limit_exceeded"}},
                )
            return make_completion("ok"), 5000, 1.0

        with patch.object(main, '_call_groq_with_headers', side_effect=fake_call):
            out = await main.try_groq([{"role": "user", "content": "hi"}], model="openai/gpt-oss-120b")
        self.assertEqual(out, "ok")
        remaining = main._groq_key_cooldowns[id(c1)] - time.monotonic()
        self.assertLess(remaining, 10.0)

    async def test_401_gets_hour_cooldown_and_402_gets_10m_cooldown(self):
        c1, c2, c3 = FakeClient('k1'), FakeClient('k2'), FakeClient('k3')
        main._groq_clients[:] = [c1, c2, c3]

        def fake_call(client, **kwargs):
            if client is c1:
                raise FakeBadRequestError(401, "Error code: 401 - invalid_api_key", body={"error": {"code": "invalid_api_key"}})
            if client is c2:
                raise FakeBadRequestError(402, "Error code: 402 - Payment required", body={"error": {"code": "payment_required"}})
            return make_completion("healthy"), 5000, 1.0

        with patch.object(main, '_call_groq_with_headers', side_effect=fake_call):
            out = await main.try_groq([{"role": "user", "content": "hi"}], model="openai/gpt-oss-120b")
        self.assertEqual(out, "healthy")
        c1_rem = main._groq_key_cooldowns[id(c1)] - time.monotonic()
        c2_rem = main._groq_key_cooldowns[id(c2)] - time.monotonic()
        self.assertGreater(c1_rem, 3500.0)
        self.assertGreater(c2_rem, 500.0)
        self.assertLess(c2_rem, 700.0)

    async def test_trailing_whitespace_only_diff_non_pattern_accepts_on_final_attempt(self):
        samples = [('6 10\n10 20 30 40 50 60', '30 40 50 60 10 20 ')]
        outputs_mismatch = [{'id': 1, 'output': '30 40 50 60 10 20'}]
        self.assertTrue(main._is_trailing_whitespace_only_diff(samples, outputs_mismatch))
        self.assertFalse(main._is_trailing_whitespace_only_diff([('2', '* * ')], [{'id': 1, 'output': '* *'}]))
        self.assertFalse(main._is_trailing_whitespace_only_diff(samples, [{'id': 1, 'output': '10 20 30 40 50 60'}]))
        self.assertFalse(main._is_trailing_whitespace_only_diff(samples, [{'id': 1, 'output': '30 40\n50 60'}]))

        code_payload = json.dumps([{
            "type": "code",
            "title": "Rotate",
            "language": "cpp",
            "approach": "Modulo shift",
            "time_complexity": "O(n)",
            "space_complexity": "O(n)",
            "code": "#include <iostream>\nint main(){return 0;}",
        }])
        reviewer = AsyncMock(return_value=json.dumps({
            "verdict": "pass",
            "issues": [],
            "sample_outputs": outputs_mismatch,
        }))
        generator = AsyncMock(return_value=code_payload)
        accepted = await main.review_and_correct_code(
            generator,
            [{"role": "system", "content": "s"}, {"role": "user", "content": "rotate"}],
            code_payload,
            "cpp",
            reviewer=reviewer,
            samples=samples,
        )
        self.assertEqual(json.loads(accepted)[0]['title'], 'Rotate')
        self.assertEqual(reviewer.await_count, 3)

    async def test_inconsistent_trailing_whitespace_across_samples_accepts_on_first_attempt(self):
        samples = [
            ('5 2\n1 2 3 4 5', '4 5 1 2 3'),
            ('6 10\n10 20 30 40 50 60', '30 40 50 60 10 20 '),
        ]
        outputs = [
            {'id': 1, 'output': '4 5 1 2 3'},
            {'id': 2, 'output': '30 40 50 60 10 20'},
        ]
        self.assertTrue(main._is_trailing_whitespace_only_diff(samples, outputs))
        self.assertTrue(main._samples_have_inconsistent_trailing_whitespace(samples))
        self.assertFalse(main._samples_have_inconsistent_trailing_whitespace([samples[1]]))
        self.assertFalse(main._samples_have_inconsistent_trailing_whitespace([('1', '1 '), ('2', '2 ')]))
        self.assertFalse(main._samples_have_inconsistent_trailing_whitespace([('1', '1'), ('2', '* * ')]))
        # Unicode non-ASCII alphanumeric trailing space is allowed; pattern/whitespace/indent/internal diffs stay strict.
        self.assertTrue(main._is_trailing_whitespace_only_diff([('1', '日本語 ')], [{'id': 1, 'output': '日本語'}]))
        self.assertFalse(main._is_trailing_whitespace_only_diff([('1', '   ')], [{'id': 1, 'output': ''}]))
        self.assertFalse(main._is_trailing_whitespace_only_diff([('1', '  3')], [{'id': 1, 'output': '3'}]))
        self.assertFalse(main._is_trailing_whitespace_only_diff([('1', '1   2')], [{'id': 1, 'output': '1 2'}]))
        # CRLF in expected is normalized cleanly on both sample_output_matches and trailing-only check.
        self.assertTrue(main.sample_output_matches('a\nb\n', 'a\r\nb'))
        self.assertTrue(main._is_trailing_whitespace_only_diff([('1', 'a\r\nb ')], [{'id': 1, 'output': 'a\nb'}]))
        self.assertFalse(main.sample_output_matches('a b', 'a b '))

        code_payload = json.dumps([{
            "type": "code",
            "title": "Rotate",
            "language": "cpp",
            "approach": "Modulo shift",
            "time_complexity": "O(n)",
            "space_complexity": "O(n)",
            "code": "#include <iostream>\nint main(){return 0;}",
        }])
        reviewer = AsyncMock(return_value=json.dumps({
            "verdict": "pass",
            "issues": [],
            "sample_outputs": outputs,
        }))
        generator = AsyncMock(return_value=code_payload)
        accepted = await main.review_and_correct_code(
            generator,
            [{"role": "system", "content": "s"}, {"role": "user", "content": "rotate"}],
            code_payload,
            "cpp",
            reviewer=reviewer,
            samples=samples,
        )
        self.assertEqual(json.loads(accepted)[0]['title'], 'Rotate')
        self.assertEqual(reviewer.await_count, 1)
        self.assertEqual(generator.await_count, 0)

        # A real value mismatch alongside inconsistent sample trailing whitespace must still fail review.
        bad_outputs = [
            {'id': 1, 'output': '4 5 1 2 3'},
            {'id': 2, 'output': '10 20 30 40 50 60'},
        ]
        bad_reviewer = AsyncMock(return_value=json.dumps({
            "verdict": "pass",
            "issues": [],
            "sample_outputs": bad_outputs,
        }))
        with self.assertRaises(main.CodeReviewUnconfirmed):
            await main.review_and_correct_code(
                generator,
                [{"role": "system", "content": "s"}, {"role": "user", "content": "rotate"}],
                code_payload,
                "cpp",
                reviewer=bad_reviewer,
                samples=samples,
            )
        self.assertEqual(bad_reviewer.await_count, 3)

        # Mixed alphanumeric + symbol-only pattern samples must not accept early.
        pattern_samples = [('1', '1'), ('2', '* * ')]
        pattern_outputs = [{'id': 1, 'output': '1'}, {'id': 2, 'output': '* *'}]
        pattern_reviewer = AsyncMock(return_value=json.dumps({
            "verdict": "pass",
            "issues": [],
            "sample_outputs": pattern_outputs,
        }))
        with self.assertRaises(main.CodeReviewUnconfirmed):
            await main.review_and_correct_code(
                generator,
                [{"role": "system", "content": "s"}, {"role": "user", "content": "pattern"}],
                code_payload,
                "cpp",
                reviewer=pattern_reviewer,
                samples=pattern_samples,
            )
        self.assertEqual(pattern_reviewer.await_count, 3)

    def test_backend_project_validation_and_detection(self):
        self.assertTrue(main._is_backend_request("Create controllers/authController.js with Express and JWT"))
        self.assertTrue(main._is_backend_request("ccbp submit NJSCPQQI13"))
        self.assertFalse(main._is_backend_request("Rotate an array of N integers right by K positions using C++."))

        valid = json.dumps([{
            "type": "code",
            "title": "User Management",
            "language": "javascript",
            "approach": "JWT auth with bcrypt and Mongoose",
            "time_complexity": "O(1) per request",
            "space_complexity": "O(n)",
            "do_not_modify": ["server.js", "models/User.js"],
            "create_files": ["controllers/authController.js", "routes/authRoutes.js", "middlewares/authenticateToken.js"],
            "edit_files": [],
            "submit_command": "ccbp submit NJSCPQQI13",
            "files": {
                "controllers/authController.js": "const register = async (req, res) => res.status(201).json({ ok: true });\nmodule.exports = { register };",
                "routes/authRoutes.js": "const router = require('express').Router();\nmodule.exports = router;",
                "middlewares/authenticateToken.js": "module.exports = (req, res, next) => next();",
            },
        }])
        checked = json.loads(main.validate_code_results(valid, "javascript", require_code=True, backend_project=True))
        self.assertEqual(len(checked), 1)
        self.assertEqual(checked[0]['do_not_modify'], ["server.js", "models/User.js"])
        self.assertEqual(checked[0]['submit_command'], "ccbp submit NJSCPQQI13")
        self.assertTrue(checked[0]['code'])

        bad_path = json.dumps([{
            "type": "code",
            "title": "Bad",
            "language": "javascript",
            "files": {"../escape.js": "const x = 1;"},
        }])
        with self.assertRaises(ValueError):
            main.validate_code_results(bad_path, "javascript", require_code=True, backend_project=True)

        bad_syntax = json.dumps([{
            "type": "code",
            "title": "Bad",
            "language": "javascript",
            "files": {"routes/authRoutes.js": "const router = ("},
        }])
        with self.assertRaises(ValueError):
            main.validate_code_results(bad_syntax, "javascript", require_code=True, backend_project=True)

        empty_file = json.dumps([{
            "type": "code",
            "title": "Bad",
            "language": "javascript",
            "files": {"routes/authRoutes.js": "   "},
        }])
        with self.assertRaises(ValueError):
            main.validate_code_results(empty_file, "javascript", require_code=True, backend_project=True)

    def test_backend_js_allows_spread_rest_todo_vars_and_leading_dot_slash(self):
        payload = json.dumps([{
            "type": "code",
            "title": "Todo API",
            "language": "javascript",
            "do_not_modify": ["./server.js", "models/Todo.js"],
            "create_files": ["./controllers/todoController.js"],
            "files": {
                "./controllers/todoController.js": (
                    "// Fetch the todo item and return merged payload\n"
                    "const createTodo = async (req, res, ...args) => {\n"
                    "  const todo = { ...req.body, active: true };\n"
                    "  const list = [todo, ...args];\n"
                    "  return res.status(201).json({ todo, list });\n"
                    "};\n"
                    "module.exports = { createTodo };"
                ),
            },
        }])
        checked = json.loads(main.validate_code_results(payload, "javascript", require_code=True, backend_project=True))
        self.assertEqual(list(checked[0]["files"].keys()), ["controllers/todoController.js"])
        self.assertEqual(checked[0]["do_not_modify"], ["server.js", "models/Todo.js"])
        self.assertEqual(checked[0]["create_files"], ["controllers/todoController.js"])

        # Bare placeholder ellipsis and uppercase TODO markers must still be rejected.
        for bad_src in [
            "function handler(req, res) { ... }",
            "// TODO: finish validation\nmodule.exports = {};",
            "// todo: finish validation\nmodule.exports = {};",
        ]:
            bad_payload = json.dumps([{
                "type": "code",
                "title": "Bad",
                "language": "javascript",
                "files": {"controllers/todoController.js": bad_src},
            }])
            with self.subTest(bad_src=bad_src), self.assertRaises(ValueError):
                main.validate_code_results(bad_payload, "javascript", require_code=True, backend_project=True)

    def test_backend_validation_rejects_modifying_predefined_readonly_file(self):
        payload = json.dumps([{
            "type": "code",
            "title": "User Management",
            "language": "javascript",
            "do_not_modify": ["server.js"],
            "files": {
                "server.js": "const express = require('express');\nmodule.exports = express();",
                "controllers/authController.js": "module.exports = { ok: true };",
            },
        }])
        with self.assertRaisesRegex(ValueError, "read-only"):
            main.validate_code_results(payload, "javascript", require_code=True, backend_project=True)

    def test_backend_review_prompt_checks_backend_contracts(self):
        prompt = main.build_code_review_prompt('[{"files":{"routes/a.js":"module.exports={};"}}]', "javascript", backend_project=True)
        self.assertIn("require('./...')", prompt)
        self.assertIn("Do not modify", prompt)
        self.assertIn("HTTP status codes", prompt)

    async def test_output_parse_failed_caps_retry_tokens_and_preserves_budget(self):
        c1 = FakeClient('k1')
        main._groq_clients[:] = [c1]
        seen = []

        def fake_call(client, **kwargs):
            seen.append(dict(kwargs))
            if len(seen) == 1:
                raise FakeBadRequestError(
                    400,
                    "Error code: 400 - output_parse_failed",
                    body={"error": {"code": "output_parse_failed"}},
                )
            return make_completion('ok'), 5000, 1.0

        with patch.object(main, '_call_groq_with_headers', side_effect=fake_call):
            out = await main.try_groq([{"role": "user", "content": "hi"}], model="openai/gpt-oss-20b", _token_limit=4096)
        self.assertEqual(out, 'ok')
        self.assertEqual(seen[1].get('max_completion_tokens'), 8192)
        self.assertEqual(seen[1].get('reasoning_effort'), 'low')

    async def test_solve_questions_forwards_coding_context_on_non_prefetch_branch(self):
        from coding_context import CodingContext
        ctx = CodingContext(
            request_id='req-1',
            context_fingerprint='abc123',
            page_url='https://assessment.topin.tech/q',
            problem_text='Implement a function solve(int n) returning n.',
            language='cpp',
            language_label='C++',
            language_source='explicit',
            confidence='certain',
            answer_format='function',
        )
        captured_kwargs = {}

        async def fake_gen_validated(*args, **kwargs):
            captured_kwargs.update(kwargs)
            return json.dumps([{
                "type": "code",
                "title": "Ok",
                "language": "cpp",
                "code": "int solve(int n){return n;}",
                "approach": "direct",
                "time_complexity": "O(1)",
                "space_complexity": "O(1)",
            }])

        with patch.object(main, 'TEXT_MODELS', ['openai/gpt-oss-120b']), \
             patch.object(main, 'generate_validated_result', side_effect=fake_gen_validated), \
             patch.object(main, 'apply_context', side_effect=lambda c: c), \
             patch.object(main, 'response_context', side_effect=lambda c, p: p):
            res = await main.solve_questions(main.PageContent(
                text='Implement solve(int n).',
                url='https://assessment.topin.tech/q',
                practice_type='code',
                language='cpp',
                coding_context=ctx,
                review_before_submit=False,
            ))
        self.assertEqual(res['language'], 'cpp')
        self.assertIs(captured_kwargs.get('coding_context'), ctx)

    async def test_backend_project_uses_8192_token_limit_and_low_reasoning(self):
        captured = {}

        async def fake_try_groq(messages, **kwargs):
            captured.update(kwargs)
            return json.dumps([{
                "type": "code",
                "title": "Auth API",
                "language": "javascript",
                "approach": "Express + Mongoose + JWT",
                "time_complexity": "O(1) per request",
                "space_complexity": "O(n)",
                "do_not_modify": ["server.js"],
                "create_files": ["controllers/authController.js"],
                "edit_files": [],
                "files": {
                    "controllers/authController.js": "const register = (req, res) => res.status(201).json({ ok: true });\nmodule.exports = { register };",
                },
            }])

        with patch.object(main, 'TEXT_MODELS', ['openai/gpt-oss-120b']), \
             patch.object(main, 'try_groq', side_effect=fake_try_groq):
            res = await main.solve_questions(main.PageContent(
                text='Create controllers/authController.js using Express and Mongoose. Do not modify server.js.',
                url='https://learning.ccbp.in/question/3a027bb4-e7fa-45fb-8924-73d037b31d6e',
                practice_type='code',
                language='javascript',
                backend_project=True,
                review_before_submit=False,
            ))
        self.assertEqual(res['language'], 'javascript')
        self.assertGreaterEqual(captured.get('_token_limit', 0), 8192)
        self.assertEqual(captured.get('_reasoning_effort'), 'low')
        review_prompt = main.build_code_review_prompt('[]', 'javascript', backend_project=True)
        self.assertIn('err.code === 11000', review_prompt)
        self.assertIn('CastError', review_prompt)
        self.assertIn('bcrypt vs bcryptjs', review_prompt)

    def test_code_prompts_require_inline_comments_and_no_todo_placeholders(self):
        from coding_context import CodingContext
        multi_ctx = CodingContext(
            request_id='req-comments',
            context_fingerprint='fp-comments',
            page_url='https://learning.ccbp.in/question/3a027bb4-e7fa-45fb-8924-73d037b31d6e',
            problem_text='Create Express MVC routes and controllers with JWT auth.',
            language='javascript',
            language_label='JavaScript',
            language_source='selected',
            confidence='certain',
            answer_format='multiple_files',
            extraction_complete=True,
        )
        backend_prompt = main.build_backend_project_prompt('javascript')
        multi_prompt = main.build_system_prompt('code', 'javascript', coding_context=multi_ctx)
        single_prompt = main.build_system_prompt('code', 'javascript')
        for prompt in (backend_prompt, multi_prompt, single_prompt):
            self.assertIn('inline comments', prompt.lower())
        self.assertIn('visible and hidden test case', multi_prompt.lower())


if __name__ == '__main__':
    unittest.main()
