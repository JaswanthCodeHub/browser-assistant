"""Offline API checks for full-page and selection summary endpoints."""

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

    def test_summary_records_exact_extractor_evidence(self):
        self.response = '{"summary":"Two steps.\\n    return x;"}'
        result = self.client.post('/summarize', json={
            'text': 'Line 1\n    return x;', 'source': 'selection', 'complete': False,
        })
        self.assertEqual(result.status_code, 200)
        body = result.json()
        self.assertEqual(body['summary'], 'Two steps.\n    return x;')
        self.assertEqual(body['evidence'], {'source': 'selection', 'characters': 20, 'complete': False})
        self.assertEqual(body['provider'], 'groq')
        self.assertFalse(body['checks']['answer_verified'])
        self.assertIn('Line 1\n    return x;', self.calls[0][0][1]['content'])

    def test_summary_chunks_large_pages_without_failing(self):
        self.response = '{"summary":"Section covered cleanly."}'
        large_text = ('Line of content.\n' * 1500)  # > 12,000 chars, <= 60,000 chars
        result = self.client.post('/summarize', json={'text': large_text, 'source': 'page', 'complete': True})
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json()['evidence']['characters'], len(large_text))
        self.assertGreater(len(self.calls), 1)

    def test_summary_rejects_blank_and_oversize_without_provider_call(self):
        for text in (' ', 'a' * 60001):
            result = self.client.post('/summarize', json={'text': text})
            self.assertEqual(result.status_code, 422)
        self.assertEqual(self.calls, [])

    def test_summary_rejects_malformed_provider_result(self):
        self.response = 'not json'
        result = self.client.post('/summarize', json={'text': 'A topic'})
        self.assertEqual(result.status_code, 422)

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
        for question in (' ', 'x' * 6001):
            self.assertEqual(self.client.post('/ask', json={'question': question}).status_code, 422)
        self.assertEqual(self.calls, [])

    def test_ask_rejects_malformed_provider_output(self):
        self.response = '{"answer":""}'
        self.assertEqual(self.client.post('/ask', json={'question': 'Explain a stack.'}).status_code, 422)

    def test_ask_preserves_provider_cooldown(self):
        self.failure = HTTPException(429, detail={"code": "groq_cooldown"}, headers={"Retry-After": "17"})
        response = self.client.post('/ask', json={'question': 'Explain a stack.'})
        self.assertEqual(response.status_code, 429)
        self.assertEqual(response.headers.get('retry-after'), '17')

    def test_provider_failure_is_visible_and_does_not_fall_back(self):
        self.failure = RuntimeError('private provider failure')
        result = self.client.post('/summarize', json={'text': 'Public source'})
        self.assertEqual(result.status_code, 503)
        self.assertNotIn('private provider failure', result.text)
        self.assertEqual(len(self.calls), 1)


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

    async def test_solve_general_scan_answers_unrelated_question_and_overview(self):
        from unittest.mock import AsyncMock, patch
        import main

        payload = '[{"type":"overview","title":"Docs","summary":"Overview of docs."},{"type":"theory","question":"What is photosynthesis?","reasoning":"Plant biology","answer":"Light energy converted into chemical energy."}]'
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
        self.assertIn('overview', res['results'].lower())

    async def test_vision_general_scan_handles_overview_and_theory(self):
        import base64
        from io import BytesIO
        from types import SimpleNamespace
        from unittest.mock import Mock, patch
        from PIL import Image
        import main

        buf = BytesIO()
        Image.new('RGB', (32, 32), color='white').save(buf, format='PNG')
        img_url = 'data:image/png;base64,' + base64.b64encode(buf.getvalue()).decode()
        reply = '[{"type":"overview","title":"Full Page","summary":"Top to bottom summary."},{"type":"theory","question":"Capital of France?","reasoning":"Geography","answer":"Paris"}]'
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
        self.assertIn('Top to bottom summary.', res['results'])


if __name__ == '__main__':
    unittest.main()
