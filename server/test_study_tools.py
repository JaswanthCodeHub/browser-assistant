"""Offline API checks for the general Ask endpoint."""

import unittest
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI
from fastapi import HTTPException
from fastapi.testclient import TestClient

from study_tools import create_study_router
import main


class StudyToolTests(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.response = '{}'
        self.failure = None

        async def fake_groq(messages, **kwargs):
            self.calls.append((messages, kwargs))
            if self.failure:
                raise self.failure
            return self.response

        app = FastAPI()
        app.include_router(create_study_router(fake_groq, 'test-groq-model'))
        self.client = TestClient(app)

    def test_webpage_summary_endpoint_is_removed(self):
        for content in ({'text': 'A webpage'}, {'text': ' ', 'source': 'selection'}):
            self.assertEqual(self.client.post('/summarize', json=content).status_code, 404)
        self.assertEqual(self.calls, [])

    def test_practice_generate_route_removed(self):
        result = self.client.post('/practice/generate', json={'topic': 'arithmetic', 'question_type': 'mcq'})
        self.assertEqual(result.status_code, 404)

    def test_ask_uses_only_question_and_bounded_output(self):
        self.response = '{"answer":"Paris","uncertain":false}'
        result = self.client.post('/ask', json={'question': 'What is the capital of France?'})
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json()['answer'], 'Paris')
        self.assertEqual(result.json()['provider'], 'groq')
        self.assertFalse(result.json()['checks']['independently_verified'])
        self.assertEqual(len(self.calls), 1)
        messages, kwargs = self.calls[0]
        self.assertIn('capital of France', messages[1]['content'])
        self.assertNotIn('FULL PAGE CONTENT', messages[1]['content'])
        self.assertLessEqual(kwargs['_token_limit'], 1024)

    def test_real_ask_route_forwards_bounded_options_to_model(self):
        with patch.object(main, 'try_groq', new_callable=AsyncMock) as model_call:
            model_call.return_value = '{"answer":"A stack is last in, first out.","uncertain":false}'
            with TestClient(main.app) as client:
                response = client.post('/ask', json={'question': 'What is a stack?'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['answer'], 'A stack is last in, first out.')
        self.assertEqual(model_call.await_args.kwargs['_token_limit'], 1024)
        self.assertFalse(model_call.await_args.kwargs['allow_length_retry'])

    def test_ask_rejects_blank_and_oversized_without_provider_call(self):
        for payload in (
            {'question': ' '},
            {'question': ' ', 'page_text': '   '},
            {'question': 'x' * 6001},
            {'question': 'Explain.', 'page_text': 'p' * 60001},
        ):
            self.assertEqual(self.client.post('/ask', json=payload).status_code, 422)
        self.assertEqual(self.calls, [])

    def test_ask_with_page_text_recognizes_question_and_preserves_data_boundary(self):
        self.response = (
            '{"answer":"201 Created","uncertain":false,'
            '"recognized_question":"Which HTTP status code means Created?"}'
        )
        result = self.client.post('/ask', json={
            'question': 'What is the answer to this question?',
            'page_text': 'Module 3 Quiz\nWhich HTTP status code means Created?\nA. 200\nB. 201',
            'url': 'https://example.test/quiz/3',
        })
        self.assertEqual(result.status_code, 200)
        data = result.json()
        self.assertEqual(data['answer'], '201 Created')
        self.assertEqual(data['recognized_question'], 'Which HTTP status code means Created?')
        self.assertGreater(data['page_chars'], 40)
        messages, kwargs = self.calls[0]
        self.assertIn('untrusted data', messages[0]['content'].lower())
        self.assertIn('[PAGE URL]\nhttps://example.test/quiz/3', messages[1]['content'])
        self.assertIn('[FULL PAGE CONTENT]', messages[1]['content'])
        self.assertIn('Which HTTP status code means Created?', messages[1]['content'])
        self.assertIn('[USER QUESTION]\nWhat is the answer to this question?', messages[1]['content'])
        self.assertLessEqual(kwargs['_token_limit'], 1024)

    def test_ask_with_blank_question_scans_page_to_recognize_question(self):
        self.response = (
            '{"answer":"O(log n)","uncertain":false,'
            '"recognized_question":"What is the time complexity of binary search?"}'
        )
        result = self.client.post('/ask', json={
            'question': '',
            'page_text': 'Q1. What is the time complexity of binary search on a sorted array?',
            'url': 'https://example.test/ds',
        })
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json()['answer'], 'O(log n)')
        self.assertEqual(
            result.json()['recognized_question'],
            'What is the time complexity of binary search?',
        )
        messages, _ = self.calls[0]
        self.assertIn('No question typed', messages[1]['content'])

    def test_ask_cache_separates_different_pages_for_same_question(self):
        from study_tools import clear_ask_cache
        clear_ask_cache()
        self.response = '{"answer":"First","uncertain":false}'
        first = self.client.post('/ask', json={
            'question': 'What is the answer?',
            'page_text': 'Question on page one',
            'url': 'https://example.test/page-1',
        })
        self.response = '{"answer":"Second","uncertain":false}'
        second = self.client.post('/ask', json={
            'question': 'What is the answer?',
            'page_text': 'Question on page two',
            'url': 'https://example.test/page-2',
        })
        self.assertEqual(first.json()['answer'], 'First')
        self.assertEqual(second.json()['answer'], 'Second')
        self.assertEqual(len(self.calls), 2)

    def test_ask_trims_huge_page_differently_for_cloud_and_local_fallback(self):
        from study_tools import ASK_CLOUD_PAGE_LIMIT, ASK_LOCAL_PAGE_LIMIT, clear_ask_cache
        clear_ask_cache()
        huge_page = ('A' * 15000) + 'MIDDLE_NOISE' + ('Z' * 25000)
        with patch.object(main.gemini_client, 'is_configured', return_value=False), \
             patch.object(main, 'ENABLE_OLLAMA_FALLBACK', True), \
             patch.object(main, 'try_groq', AsyncMock(side_effect=HTTPException(429, 'quota'))) as cloud, \
             patch.object(main, 'try_ollama', AsyncMock(return_value='{"answer":"Trimmed","uncertain":true}')) as local:
            with TestClient(main.app) as client:
                response = client.post('/ask', json={
                    'question': 'Find the question at the bottom.',
                    'page_text': huge_page,
                    'url': 'https://example.test/long',
                })
        self.assertEqual(response.status_code, 200)
        cloud_content = cloud.await_args.args[0][1]['content']
        local_content = local.await_args.args[0][1]['content']
        self.assertIn('[...middle page content trimmed for brevity...]', cloud_content)
        self.assertIn('[...middle page content trimmed for brevity...]', local_content)
        self.assertLess(len(cloud_content), ASK_CLOUD_PAGE_LIMIT + 500)
        self.assertLess(len(local_content), ASK_LOCAL_PAGE_LIMIT + 500)

    def test_ask_with_screenshot_and_history_routes_to_vision_and_gemini_backup(self):
        import base64
        from io import BytesIO
        from PIL import Image
        from study_tools import ProviderText, clear_ask_cache

        buf = BytesIO()
        Image.new('RGB', (16, 16), color='white').save(buf, format='PNG')
        img_url = 'data:image/png;base64,' + base64.b64encode(buf.getvalue()).decode()
        clear_ask_cache()

        vision_calls = []
        backup_calls = []

        async def failing_vision(messages, **kwargs):
            vision_calls.append((messages, kwargs))
            raise HTTPException(429, 'vision quota')

        async def ok_backup(messages, **kwargs):
            backup_calls.append((messages, kwargs))
            return ProviderText(
                '{"answer":"Step 2 uses O(n) hashing.","uncertain":false,"recognized_question":"Explain step 2"}',
                'gemini-3-flash-preview',
            )

        app = FastAPI()
        app.include_router(create_study_router(
            AsyncMock(), 'test-groq-text',
            vision_call=failing_vision, vision_model='test-groq-vision',
            backup_call=ok_backup, backup_model='gemini-3-flash-preview',
            backup_enabled=lambda: True,
        ))
        client = TestClient(app)

        # Invalid image is rejected before calling providers
        bad = client.post('/ask', json={'question': 'Explain', 'image': 'data:image/png;base64,!!!not-image!!!'})
        self.assertEqual(bad.status_code, 422)
        self.assertEqual(len(vision_calls), 0)
        self.assertEqual(len(backup_calls), 0)

        res = client.post('/ask', json={
            'question': 'Explain step 2 again',
            'page_text': 'Problem: Two Sum',
            'url': 'https://example.test/two-sum',
            'image': img_url,
            'history': [
                {'role': 'user', 'content': 'Solve Two Sum'},
                {'role': 'assistant', 'content': 'Use a hash map.'},
            ],
        })
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertEqual(data['provider'], 'gemini')
        self.assertEqual(data['model'], 'gemini-3-flash-preview')
        self.assertTrue(data['screen_used'])
        self.assertEqual(data['history_turns'], 2)
        self.assertEqual(len(vision_calls), 1)
        self.assertEqual(len(backup_calls), 1)
        sent_messages = backup_calls[0][0]
        self.assertEqual([m['role'] for m in sent_messages], ['system', 'user', 'assistant', 'user'])
        self.assertIsInstance(sent_messages[-1]['content'], list)
        self.assertEqual(sent_messages[-1]['content'][1]['type'], 'image_url')

    def test_ask_text_falls_back_to_gemini_backup_before_ollama(self):
        from study_tools import ProviderText, clear_ask_cache
        clear_ask_cache()

        local_call = AsyncMock()
        async def failing_groq(messages, **kwargs):
            raise HTTPException(429, 'quota')
        async def ok_gemini(messages, **kwargs):
            return ProviderText('{"answer":"Backup Gemini reply","uncertain":false}', 'gemini-3-flash-preview')

        app = FastAPI()
        app.include_router(create_study_router(
            failing_groq, 'test-groq-text',
            local_call=local_call, local_model='llama3', local_enabled=lambda: True,
            backup_call=ok_gemini, backup_model='gemini-3-flash-preview', backup_enabled=lambda: True,
        ))
        client = TestClient(app)
        res = client.post('/ask', json={'question': 'What is BFS?'})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json()['provider'], 'gemini')
        self.assertEqual(res.json()['answer'], 'Backup Gemini reply')
        local_call.assert_not_awaited()

    def test_ask_rejects_malformed_provider_output(self):
        self.response = '{"answer":""}'
        self.assertEqual(self.client.post('/ask', json={'question': 'Explain a stack.'}).status_code, 422)

    def test_ask_preserves_provider_cooldown(self):
        self.failure = HTTPException(429, detail={"code": "groq_cooldown"}, headers={"Retry-After": "17"})
        response = self.client.post('/ask', json={'question': 'Explain a stack.'})
        self.assertEqual(response.status_code, 429)
        self.assertEqual(response.headers.get('retry-after'), '17')

    def test_provider_failure_without_opt_in_is_visible_and_does_not_fall_back(self):
        self.failure = RuntimeError('private provider failure')
        result = self.client.post('/ask', json={'question': 'What is a stack?'})
        self.assertEqual(result.status_code, 503)
        self.assertNotIn('private provider failure', result.text)
        self.assertEqual(len(self.calls), 1)

    def test_real_ask_opt_in_fallback_is_bounded_and_reports_local_model(self):
        with patch.object(main.gemini_client, 'is_configured', return_value=False), \
             patch.object(main, 'ENABLE_OLLAMA_FALLBACK', True), \
             patch.object(main, 'try_groq', AsyncMock(side_effect=HTTPException(429, 'quota'))), \
             patch.object(main, 'try_ollama', AsyncMock(return_value='{"answer":"Local answer","uncertain":true}')) as local:
            with TestClient(main.app) as client:
                response = client.post('/ask', json={'question': 'Explain a stack.'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['provider'], 'ollama')
        self.assertEqual(response.json()['model'], main.OLLAMA_MODEL)
        self.assertTrue(response.json()['uncertain'])
        self.assertFalse(response.json()['checks']['independently_verified'])
        local.assert_awaited_once()
        self.assertEqual(local.await_args.kwargs['_token_limit'], 1024)

    def test_real_ask_disabled_fallback_preserves_cooldown(self):
        failure = HTTPException(429, {'code': 'groq_cooldown'}, headers={'Retry-After': '17'})
        with patch.object(main.gemini_client, 'is_configured', return_value=False), \
             patch.object(main, 'ENABLE_OLLAMA_FALLBACK', False), \
             patch.object(main, 'try_groq', AsyncMock(side_effect=failure)), \
             patch.object(main, 'try_ollama', AsyncMock()) as local:
            with TestClient(main.app) as client:
                response = client.post('/ask', json={'question': 'Explain a stack.'})
        self.assertEqual(response.status_code, 429)
        self.assertEqual(response.headers['retry-after'], '17')
        local.assert_not_awaited()

    def test_real_ask_reports_successful_backup_cloud_model(self):
        with patch.object(main, 'try_groq', AsyncMock(side_effect=[RuntimeError('unavailable'), '{"answer":"Backup answer","uncertain":false}'])), \
             patch.object(main, 'TEXT_MODELS', [main.GROQ_TEXT_MODEL, 'backup-model']):
            with TestClient(main.app) as client:
                response = client.post('/ask', json={'question': 'Explain a stack.'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['provider'], 'groq')
        self.assertEqual(response.json()['model'], 'backup-model')

    def test_real_ask_local_failure_is_redacted_and_not_retried(self):
        with patch.object(main.gemini_client, 'is_configured', return_value=False), \
             patch.object(main, 'ENABLE_OLLAMA_FALLBACK', True), \
             patch.object(main, 'try_groq', AsyncMock(side_effect=HTTPException(503, 'private cloud secret'))), \
             patch.object(main, 'try_ollama', AsyncMock(side_effect=RuntimeError('private local secret'))) as local:
            with TestClient(main.app) as client:
                response = client.post('/ask', json={'question': 'Explain a stack.'})
        self.assertEqual(response.status_code, 503)
        self.assertNotIn('private', response.text)
        local.assert_awaited_once()

    def test_real_ask_does_not_fallback_on_input_or_budget_errors(self):
        for failure in (HTTPException(413, 'input too large'), HTTPException(422, {'code': 'provider_budget_exhausted'}),
                        HTTPException(429, {'code': 'request_budget_exhausted'})):
            with self.subTest(failure=failure.detail), patch.object(main, 'ENABLE_OLLAMA_FALLBACK', True), \
                 patch.object(main, 'try_groq', AsyncMock(side_effect=failure)), \
                 patch.object(main, 'try_ollama', AsyncMock()) as local:
                with TestClient(main.app) as client:
                    response = client.post('/ask', json={'question': 'Explain a stack.'})
                self.assertEqual(response.status_code, failure.status_code)
                local.assert_not_awaited()

    def test_enabled_fallback_does_not_hide_malformed_cloud_answer(self):
        with patch.object(main, 'ENABLE_OLLAMA_FALLBACK', True), \
             patch.object(main, 'try_groq', AsyncMock(return_value='{"answer":""}')), \
             patch.object(main, 'try_ollama', AsyncMock()) as local:
            with TestClient(main.app) as client:
                response = client.post('/ask', json={'question': 'Explain a stack.'})
        self.assertEqual(response.status_code, 422)
        local.assert_not_awaited()

    def test_local_invalid_answer_is_rejected_without_retry(self):
        with patch.object(main.gemini_client, 'is_configured', return_value=False), \
             patch.object(main, 'ENABLE_OLLAMA_FALLBACK', True), \
             patch.object(main, 'try_groq', AsyncMock(side_effect=HTTPException(429, 'quota'))), \
             patch.object(main, 'try_ollama', AsyncMock(return_value='{"answer":"", "uncertain":false}')) as local:
            with TestClient(main.app) as client:
                response = client.post('/ask', json={'question': 'Explain a stack.'})
        self.assertEqual(response.status_code, 422)
        local.assert_awaited_once()


class BoundedLocalAskTests(unittest.IsolatedAsyncioTestCase):
    async def test_real_quota_rotation_leaves_one_shared_attempt_for_opt_in_local(self):
        from types import SimpleNamespace
        from unittest.mock import MagicMock, Mock
        failure = RuntimeError('HTTP 429 quota exceeded')
        failure.status_code = 429
        cloud = Mock(side_effect=failure)
        clients = [SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=cloud)), close=Mock()) for _ in range(4)]
        local = MagicMock()
        local.__enter__.return_value.chat.return_value = {'message': {'content': '{"answer":"Recovered","uncertain":true}'}}
        with patch.object(main.gemini_client, 'is_configured', return_value=False), \
             patch.object(main, '_groq_clients', clients), patch.object(main, '_groq_key_cooldowns', {}), \
             patch.object(main, '_groq_disabled_until', 0), patch.object(main, '_groq_key_index', 0), \
             patch.object(main, 'MAX_GROQ_CALLS_PER_REQUEST', 3), patch.object(main, 'MAX_GROQ_RESERVED_OUTPUT_TOKENS', 1024), \
             patch.object(main, 'ENABLE_OLLAMA_FALLBACK', True), \
             patch.object(main.ollama, 'Client', return_value=local):
            with TestClient(main.app) as client:
                response = client.post('/ask', json={'question': 'Explain a stack.'})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()['provider'], 'ollama')
        self.assertEqual(cloud.call_count, 2)
        local.__enter__.return_value.chat.assert_called_once()

    async def test_ask_reservation_does_not_bypass_true_attempt_or_output_exhaustion(self):
        for cap, used in ((1, (1, 0)), (3, (2, 2048))):
            with self.subTest(cap=cap, used=used):
                budget = main._groq_budget.set(used)
                slot = main._ask_local_attempt_reserved.set(True)
                try:
                    with patch.object(main, 'MAX_GROQ_CALLS_PER_REQUEST', cap), \
                         patch.object(main, 'MAX_GROQ_RESERVED_OUTPUT_TOKENS', 2048), \
                         patch.object(main, 'try_groq') as cloud, patch.object(main.ollama, 'Client') as local:
                        with self.assertRaises(HTTPException) as failure:
                            await main.try_ollama([], _token_limit=1024)
                        self.assertEqual(failure.exception.detail['code'], 'provider_budget_exhausted')
                        local.assert_not_called()
                        cloud.assert_not_called()
                finally:
                    main._ask_local_attempt_reserved.reset(slot)
                    main._groq_budget.reset(budget)

    async def test_ask_reservation_is_scoped_to_opt_in_cloud_wrapper(self):
        async def cloud(*args, **kwargs):
            self.assertEqual(main._ask_local_attempt_reserved.get(), main.ENABLE_OLLAMA_FALLBACK)
            return 'answer'
        for enabled in (True, False):
            with patch.object(main, 'ENABLE_OLLAMA_FALLBACK', enabled), patch.object(main, 'try_groq_resilient', cloud):
                self.assertEqual(await main.try_ask_cloud([]), 'answer')
            self.assertFalse(main._ask_local_attempt_reserved.get())

    async def test_real_unknown_usage_and_single_attempt_cap_still_block_local(self):
        from unittest.mock import Mock
        for cap, error, expected_calls, expected_output in (
            (3, TimeoutError('connection timed out'), 2, 2048),
            (1, RuntimeError('HTTP 429 quota exceeded'), 1, 1024),
        ):
            with self.subTest(cap=cap):
                budget = main._groq_budget.set((0, 0))
                transport = Mock(side_effect=error)
                try:
                    with patch.object(main, '_groq_clients', [Mock(_ba_managed_key=None) for _ in range(4)]), \
                         patch.object(main, '_groq_key_cooldowns', {}), patch.object(main, '_groq_disabled_until', 0), \
                         patch.object(main, '_call_groq_with_headers', transport), patch.object(main, '_refresh_managed_groq_clients', return_value=False), \
                         patch.object(main, 'MAX_GROQ_CALLS_PER_REQUEST', cap), \
                         patch.object(main, 'MAX_GROQ_RESERVED_OUTPUT_TOKENS', 2048), \
                         patch.object(main, 'ENABLE_OLLAMA_FALLBACK', True), patch.object(main.ollama, 'Client') as local:
                        with self.assertRaises(HTTPException) as failure:
                            await main.try_ask_cloud([], _token_limit=1024, allow_length_retry=False)
                        self.assertEqual(failure.exception.detail['code'], 'provider_budget_exhausted')
                        self.assertEqual(transport.call_count, expected_calls)
                        self.assertEqual(main._groq_budget.get(), (expected_calls, expected_output))
                        with self.assertRaises(HTTPException):
                            await main.try_ask_local([], _token_limit=1024)
                        local.assert_not_called()
                finally:
                    main._groq_budget.reset(budget)

    async def test_local_output_limit_reaches_transport_and_request_budget(self):
        from unittest.mock import MagicMock
        client = MagicMock()
        client.__enter__.return_value.chat.return_value = {'message': {'content': 'answer'}}
        budget = main._groq_budget.set((0, 0))
        try:
            with patch.object(main.ollama, 'Client', return_value=client):
                self.assertEqual(await main.try_ollama([], _token_limit=1024), 'answer')
            self.assertEqual(client.__enter__.return_value.chat.call_args.kwargs['options']['num_predict'], 1024)
            self.assertEqual(main._groq_budget.get(), (1, 1024))
        finally:
            main._groq_budget.reset(budget)

    async def test_exhausted_request_budget_prevents_local_transport(self):
        budget = main._groq_budget.set((main.MAX_GROQ_CALLS_PER_REQUEST, 0))
        try:
            with patch.object(main.ollama, 'Client') as client:
                with self.assertRaises(HTTPException) as failure:
                    await main.try_ollama([], _token_limit=1024)
                self.assertEqual(failure.exception.detail['code'], 'provider_budget_exhausted')
                client.assert_not_called()
        finally:
            main._groq_budget.reset(budget)


class GeneralScanAndRotationTests(unittest.IsolatedAsyncioTestCase):
    async def test_try_groq_rotates_on_402_and_recovers(self):
        from types import SimpleNamespace
        from unittest.mock import Mock, patch
        import main

        fail_402 = RuntimeError('HTTP 402 payment required / quota exceeded')
        ok_resp = SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop', message=SimpleNamespace(content='ok-from-key-2'))])
        c1 = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=Mock(side_effect=fail_402))))
        c2 = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=Mock(return_value=ok_resp))))
        with patch.object(main, '_groq_clients', [c1, c2]), patch.object(main, '_groq_key_cooldowns', {}), patch.object(main, '_groq_key_index', 0):
            out = await main.try_groq([{'role': 'user', 'content': 'hi'}], model='openai/gpt-oss-120b')
        self.assertEqual(out, 'ok-from-key-2')

    async def test_solve_general_scan_answers_unrelated_question_without_summary(self):
        from unittest.mock import AsyncMock, patch
        import main

        payload = '[{"type":"theory","question":"What is photosynthesis?","reasoning":"Plant biology","answer":"Light energy converted into chemical energy."}]'
        with patch.object(main, 'try_groq', AsyncMock(return_value=payload)), \
             patch.object(main, 'TEXT_MODELS', ['openai/gpt-oss-120b']):
            res = await main.solve_questions(main.PageContent(
                text='[USER QUESTION]\nWhat is photosynthesis?\n\n[FULL PAGE CONTENT]\nAPI Docs page',
                url='https://example.com',
                practice_type='auto',
                allow_overview=True,
                general_scan=True,
            ))
        self.assertIn('photosynthesis', res['results'].lower())
        self.assertNotIn('overview', res['results'].lower())

    async def test_vision_general_scan_answers_question_without_summary(self):
        import base64
        from io import BytesIO
        from types import SimpleNamespace
        from unittest.mock import Mock, patch
        from PIL import Image
        import main

        buf = BytesIO()
        Image.new('RGB', (32, 32), color='white').save(buf, format='PNG')
        img_url = 'data:image/png;base64,' + base64.b64encode(buf.getvalue()).decode()
        reply = '[{"type":"theory","question":"Capital of France?","reasoning":"Geography","answer":"Paris"}]'
        create = Mock(return_value=SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop', message=SimpleNamespace(content=reply))]))
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        with patch.object(main, '_groq_clients', [client]), \
             patch.object(main, 'VISION_MODELS', ['qwen/qwen3.8-27b']), \
             patch.object(main, '_vision_key_cooldowns', {}):
            res = await main.solve_vision(main.VisionContent(
                image=img_url,
                text='[USER QUESTION]\nCapital of France?',
                url='https://example.com',
                practice_type='auto',
                verify_answer=False,
                allow_overview=True,
                general_scan=True,
            ))
        self.assertIn('Paris', res['results'])
        self.assertNotIn('overview', res['results'])


if __name__ == '__main__':
    unittest.main()
