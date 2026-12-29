import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch
from groq import APIConnectionError, APIStatusError
from httpx import Request, Response
from fastapi import HTTPException
import main


class VisionPayloadTests(unittest.IsolatedAsyncioTestCase):
    async def exercise(self, always_fail):
        oversized = APIStatusError('Request too large', response=Response(413,
            request=Request('POST', 'https://example.test')), body=None)
        completion = SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop',
            message=SimpleNamespace(content='[{"type":"mcq","answer":"4"}]'))])
        create = Mock(side_effect=oversized if always_fail else [oversized, completion])
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        request = main.VisionContent(image='fixture', text='Read the number.', url='https://example.test')
        with patch.object(main, '_groq_clients', [client]), patch.object(main, 'VISION_MODELS', ['fixture']), \
             patch.object(main, '_vision_key_cooldowns', {}), \
             patch.object(main, 'compress_image_base64', side_effect=lambda value, **kw: str(kw['max_dim'])), \
             patch.object(main, 'cross_check_visual_answers', side_effect=lambda messages, result, *args, **kwargs: result):
            if always_fail:
                with self.assertRaises(HTTPException) as caught:
                    await main.solve_vision(request)
                self.assertEqual(caught.exception.status_code, 413)
                self.assertEqual(caught.exception.detail['code'], 'vision_request_too_large')
                self.assertEqual(create.call_count, 3)
            else:
                result = await main.solve_vision(request)
                self.assertIn('4', result['results'])
                self.assertEqual(create.call_count, 2)
                first = create.call_args_list[0].kwargs['messages']
                second = create.call_args_list[1].kwargs['messages']
                self.assertEqual(first[0], second[0])
                self.assertEqual(first[1]['content'][0], second[1]['content'][0])
                self.assertNotEqual(first[1]['content'][1], second[1]['content'][1])

    async def test_resize_recovers_without_dropping_text_or_images(self):
        await self.exercise(False)

    async def test_persistent_oversize_returns_non_retryable_413(self):
        await self.exercise(True)

    def test_mcq_vision_prompt_excludes_code_schema(self):
        prompt = main.build_vision_system_prompt('python', practice_type='mcq')
        self.assertIn('"type": "mcq"', prompt)
        self.assertNotIn('"code": "', prompt)
        self.assertNotIn('FOR CODING PROBLEMS', prompt)

    async def test_mcq_vision_repairs_accidental_code_type_before_failing(self):
        code_reply = SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop',
            message=SimpleNamespace(content='[{"type":"code","language":"python","code":"print(1)"}]'))])
        mcq_reply = SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop',
            message=SimpleNamespace(content='[{"type":"mcq","question":"Traversal?","reasoning":"Root left right","answer":"Option B: 4 2 5 1"}]'))])
        create = Mock(side_effect=[code_reply, mcq_reply])
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        request = main.VisionContent(image='fixture', text='Traversal?', url='https://example.test', practice_type='mcq')
        with patch.object(main, '_groq_clients', [client]), patch.object(main, 'VISION_MODELS', ['fixture']), \
             patch.object(main, '_vision_key_cooldowns', {}), \
             patch.object(main, 'compress_image_base64', return_value='chart'), \
             patch.object(main, 'cross_check_visual_answers', side_effect=lambda messages, result, *args, **kwargs: result):
            result = await main.solve_vision(request)
        self.assertIn('Option B: 4 2 5 1', result['results'])
        self.assertEqual(create.call_count, 2)

    async def test_stale_bind_ip_transport_error_refreshes_and_recovers(self):
        create = Mock(return_value=SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop',
            message=SimpleNamespace(content='ok'))]))
        refreshed = SimpleNamespace(_ba_managed_key='k1', chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        broken = SimpleNamespace(_ba_managed_key='k1', chat=SimpleNamespace(completions=SimpleNamespace(
            create=Mock(side_effect=OSError(10049, 'The requested address is not valid in its context'))
        )))

        def do_refresh(*, prefer_unbound=False):
            main._groq_clients = [refreshed]
            return True

        with patch.object(main, '_groq_clients', [broken]), \
             patch.object(main, '_refresh_managed_groq_clients', side_effect=do_refresh):
            res = await main.try_groq([{'role': 'user', 'content': 'hi'}], model='openai/gpt-oss-120b')
        self.assertEqual(res, 'ok')
        create.assert_called_once()

    async def test_managed_vision_keys_round_robin_and_use_compact_mcq_token_budgets(self):
        solve = SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop',
            message=SimpleNamespace(content='[{"type":"mcq","question":"Root?","reasoning":"Root is 1","answer":"Option A: 1"}]'))])
        verify = SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop',
            message=SimpleNamespace(content='{"readable":true,"answers":[{"id":1,"answer":"Option A: 1"}]}'))])
        c1 = SimpleNamespace(_ba_managed_key='k1', chat=SimpleNamespace(completions=SimpleNamespace(create=Mock(return_value=solve))))
        c2 = SimpleNamespace(_ba_managed_key='k2', chat=SimpleNamespace(completions=SimpleNamespace(create=Mock(return_value=verify))))
        request = main.VisionContent(image='fixture', text='Root?', url='https://example.test', practice_type='mcq', verify_answer=True)
        with patch.object(main, '_groq_clients', [c1, c2]), patch.object(main, 'VISION_MODELS', ['qwen/qwen3.8-27b']), \
             patch.object(main, '_vision_key_cooldowns', {}), patch.object(main, '_groq_key_index', 0), \
             patch.object(main, 'compress_image_base64', return_value='chart'):
            result = await main.solve_vision(request)
        self.assertTrue(result['answer_verified'])
        self.assertEqual(c1.chat.completions.create.call_count, 1)
        self.assertEqual(c2.chat.completions.create.call_count, 1)
        self.assertGreaterEqual(c1.chat.completions.create.call_args.kwargs['max_completion_tokens'], 2048)
        self.assertLessEqual(c1.chat.completions.create.call_args.kwargs['max_completion_tokens'], main.VISION_MAX_TOKENS)
        self.assertEqual(c2.chat.completions.create.call_args.kwargs['max_completion_tokens'], main.VISION_MAX_TOKENS)

    async def test_vision_recovers_from_api_connection_error_on_stale_ip(self):
        solve = SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop',
            message=SimpleNamespace(content='[{"type":"mcq","question":"Preorder?","reasoning":"1 2 4 5 3","answer":"Option B: 1 2 4 5 3"}]'))])
        verify = SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop',
            message=SimpleNamespace(content='{"readable":true,"answers":[{"id":1,"answer":"Option B: 1 2 4 5 3"}]}'))])
        stale = SimpleNamespace(_ba_managed_key='k1', chat=SimpleNamespace(completions=SimpleNamespace(
            create=Mock(side_effect=APIConnectionError(request=Request('POST', 'https://api.groq.com/openai/v1/chat/completions')))
        )))
        healthy = SimpleNamespace(_ba_managed_key='k1', chat=SimpleNamespace(completions=SimpleNamespace(
            create=Mock(side_effect=[solve, verify])
        )))

        def do_refresh(*, prefer_unbound=False):
            main._groq_clients = [healthy]
            return True

        request = main.VisionContent(image='fixture', text='Preorder?', url='https://learning.ccbp.in', practice_type='mcq', verify_answer=True)
        with patch.object(main, '_groq_clients', [stale]), patch.object(main, 'VISION_MODELS', ['qwen/qwen3.8-27b']), \
             patch.object(main, '_vision_key_cooldowns', {}), patch.object(main, '_groq_key_index', 0), \
             patch.object(main, 'compress_image_base64', return_value='chart'), \
             patch.object(main, '_refresh_managed_groq_clients', side_effect=do_refresh):
            result = await main.solve_vision(request)
        self.assertTrue(result['answer_verified'])
        self.assertIn('Option B: 1 2 4 5 3', result['results'])
        self.assertEqual(healthy.chat.completions.create.call_count, 2)
