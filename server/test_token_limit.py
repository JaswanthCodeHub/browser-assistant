import unittest
import json
from types import SimpleNamespace
from unittest.mock import Mock, AsyncMock, patch
import main
import time
import base64
from io import BytesIO
from fastapi import HTTPException
from PIL import Image


class TokenLimitTests(unittest.IsolatedAsyncioTestCase):
    def fixture(self, replies):
        create = Mock(side_effect=replies)
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        self.enterContext(patch.object(main, '_groq_clients', [client]))
        self.enterContext(patch.object(main, '_groq_key_cooldowns', {}))
        self.enterContext(patch.object(main, '_groq_disabled_until', 0.0))
        return create

    def response(self, content='complete', tokens=100, finish='stop'):
        return SimpleNamespace(choices=[SimpleNamespace(finish_reason=finish,
            message=SimpleNamespace(content=content))], usage=SimpleNamespace(completion_tokens=tokens))

    async def test_short_completions_release_unused_reservations_for_verification(self):
        create = self.fixture([self.response(), self.response()])
        token = main._groq_budget.set((0, 0))
        try:
            with patch.object(main, 'MAX_GROQ_RESERVED_OUTPUT_TOKENS', 5000):
                self.assertEqual(await main.try_groq([], _token_limit=4096), 'complete')
                self.assertEqual(await main.try_groq([], _token_limit=4096), 'complete')
                self.assertEqual(main._groq_budget.get(), (2, 200))
        finally:
            main._groq_budget.reset(token)
        self.assertEqual(create.call_count, 2)

    async def test_rejected_generation_releases_output_but_still_counts_the_attempt(self):
        class Rejected(Exception):
            status_code = 429
        first = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=Mock(side_effect=Rejected('rate limit')))))
        second = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=Mock(return_value=self.response()))))
        token = main._groq_budget.set((0, 0))
        try:
            with patch.object(main, '_groq_clients', [first, second]), patch.object(main, '_groq_key_index', 0), \
                 patch.object(main, '_groq_key_cooldowns', {}), patch.object(main, '_groq_disabled_until', 0), \
                 patch.object(main, 'MAX_GROQ_RESERVED_OUTPUT_TOKENS', 5000):
                self.assertEqual(await main.try_groq([], _token_limit=4096), 'complete')
                self.assertEqual(main._groq_budget.get(), (2, 100))
        finally:
            main._groq_budget.reset(token)
        first.chat.completions.create.assert_called_once()
        second.chat.completions.create.assert_called_once()

    async def test_actual_usage_does_not_bypass_the_call_cap(self):
        create = self.fixture([self.response(tokens=0)])
        token = main._groq_budget.set((0, 0))
        try:
            with patch.object(main, 'MAX_GROQ_CALLS_PER_REQUEST', 1):
                await main.try_groq([])
                with self.assertRaises(HTTPException) as caught:
                    await main.try_groq([])
                self.assertEqual(caught.exception.detail['reason'], 'call_limit')
                self.assertNotIn('Shorten', caught.exception.detail['message'])
        finally:
            main._groq_budget.reset(token)
        create.assert_called_once()

    async def test_unknown_or_invalid_usage_keeps_full_reservation(self):
        for usage in (None, '100', -1, True, 5000):
            with self.subTest(usage=usage):
                create = self.fixture([self.response(tokens=usage)])
                token = main._groq_budget.set((0, 0))
                try:
                    with patch.object(main, 'MAX_GROQ_RESERVED_OUTPUT_TOKENS', 5000):
                        await main.try_groq([], _token_limit=4096)
                        self.assertEqual(main._groq_budget.get(), (1, 4096))
                        with self.assertRaises(HTTPException) as caught:
                            await main.try_groq([], _token_limit=4096)
                        self.assertEqual(caught.exception.detail['reason'], 'output_limit')
                finally:
                    main._groq_budget.reset(token)
                create.assert_called_once()

    async def test_timeout_keeps_reservation_because_generation_might_have_started(self):
        token = main._groq_budget.set((0, 0))
        try:
            with self.assertRaises(TimeoutError):
                await main._budgeted_groq_call(Mock(side_effect=TimeoutError('unknown outcome')),
                    output_limit=4096, timeout=1)
            self.assertEqual(main._groq_budget.get(), (1, 4096))
        finally:
            main._groq_budget.reset(token)

    async def test_nested_truncation_retry_does_not_refund_the_original_completion(self):
        class Rejected(Exception):
            status_code = 429
        self.fixture([self.response(tokens=4096, finish='length'), Rejected('rate limit')])
        token = main._groq_budget.set((0, 0))
        try:
            with self.assertRaises(HTTPException):
                await main.try_groq([], _token_limit=4096)
            self.assertEqual(main._groq_budget.get(), (2, 4096))
        finally:
            main._groq_budget.reset(token)

    async def test_completed_output_still_blocks_an_oversized_next_reservation(self):
        create = self.fixture([self.response(tokens=3000)])
        token = main._groq_budget.set((0, 0))
        try:
            with patch.object(main, 'MAX_GROQ_RESERVED_OUTPUT_TOKENS', 5000):
                await main.try_groq([], _token_limit=4096)
                with self.assertRaises(HTTPException):
                    await main.try_groq([], _token_limit=4096)
                self.assertEqual(main._groq_budget.get(), (1, 3000))
        finally:
            main._groq_budget.reset(token)
        create.assert_called_once()

    async def test_only_known_pre_generation_rejections_refund_output(self):
        for status in (400, 401, 402, 403, 413, 429, 500):
            with self.subTest(status=status):
                token = main._groq_budget.set((0, 0))
                try:
                    with self.assertRaises(HTTPException):
                        await main._budgeted_groq_call(Mock(side_effect=HTTPException(status)),
                            output_limit=4096, timeout=1)
                    self.assertEqual(main._groq_budget.get(),
                                     (1, 0 if status in {401, 402, 403, 413, 429} else 4096))
                finally:
                    main._groq_budget.reset(token)

    async def test_vision_primary_and_checker_use_actual_completion_usage(self):
        text = 'What is shown?\nQuestion format: select one answer.\nA. 4\nB. 5'
        answer = json.dumps([{'type': 'mcq', 'answer': 'Option A: 4'}])
        check = json.dumps({'readable': True, 'answers': [{'id': 1, 'answer': 'Option A: 4'}]})
        create = self.fixture([self.response(answer), self.response(check)])
        token = main._groq_budget.set((0, 0))
        try:
            with patch.object(main, 'MAX_GROQ_RESERVED_OUTPUT_TOKENS', 5000), \
                 patch.object(main, 'VISION_MAX_TOKENS', 4096), patch.object(main, 'VISION_MODELS', ['fixture']), \
                 patch.object(main, '_vision_key_cooldowns', {}), patch.object(main, 'compress_image_base64', return_value='image'):
                result = await main.solve_vision(main.VisionContent(image='image', text=text, practice_type='mcq',
                    verify_answer=True, require_answer_agreement=True))
                self.assertTrue(result['answer_agreement'])
                self.assertEqual(main._groq_budget.get(), (2, 200))
        finally:
            main._groq_budget.reset(token)
        self.assertEqual(create.call_count, 2)

    async def test_all_cooled_text_keys_make_no_provider_calls(self):
        first = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=Mock())))
        second = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=Mock())))
        until = time.monotonic() + 23
        with patch.object(main, '_groq_clients', [first, second]), \
             patch.object(main, '_groq_key_cooldowns', {id(first): until, id(second): until}), \
             patch.object(main, '_groq_disabled_until', 0.0):
            with self.assertRaises(HTTPException) as caught:
                await main.try_groq([{'role': 'user', 'content': 'question'}])
        self.assertEqual(caught.exception.status_code, 429)
        self.assertGreaterEqual(int(caught.exception.headers['Retry-After']), 1)
        self.assertEqual(caught.exception.detail['retry_after_seconds'], int(caught.exception.headers['Retry-After']))
        first.chat.completions.create.assert_not_called()
        second.chat.completions.create.assert_not_called()

    async def test_last_rate_limited_key_enters_cooldown(self):
        err = RuntimeError('429 rate limit')
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=Mock(side_effect=err))))
        cooldowns = {}
        with patch.object(main, '_groq_clients', [client]), patch.object(main, '_groq_key_cooldowns', cooldowns), \
             patch.object(main, '_groq_disabled_until', 0.0):
            with self.assertRaises(HTTPException) as caught:
                await main.try_groq([{'role': 'user', 'content': 'question'}])
        self.assertEqual(caught.exception.status_code, 429)
        self.assertGreaterEqual(int(caught.exception.headers['Retry-After']), 1)
        self.assertEqual(caught.exception.detail['retry_after_seconds'], int(caught.exception.headers['Retry-After']))
        self.assertGreater(cooldowns.get(id(client), 0), time.monotonic())

    async def test_request_budget_caps_key_rotation(self):
        clients = [SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(
            create=Mock(side_effect=RuntimeError('429 rate limit'))))) for _ in range(4)]
        with patch.object(main, '_groq_clients', clients), patch.object(main, '_groq_key_cooldowns', {}), \
             patch.object(main, '_groq_disabled_until', 0.0), \
             patch.object(main, 'MAX_GROQ_CALLS_PER_REQUEST', 2):
            token = main._groq_budget.set((0, 0))
            try:
                with self.assertRaises(HTTPException) as caught:
                    await main.try_groq([{'role': 'user', 'content': 'question'}])
            finally:
                main._groq_budget.reset(token)
        self.assertEqual(caught.exception.status_code, 422)
        self.assertEqual(sum(client.chat.completions.create.call_count for client in clients), 2)

    async def test_request_budget_caps_reserved_output_tokens(self):
        token = main._groq_budget.set((0, 0))
        try:
            with patch.object(main, 'MAX_GROQ_RESERVED_OUTPUT_TOKENS', 5000):
                main._reserve_groq_call(4096)
                with self.assertRaises(HTTPException) as caught:
                    main._reserve_groq_call(4096)
                self.assertEqual(main._groq_budget.get(), (1, 4096))
            self.assertEqual(caught.exception.detail['code'], 'provider_budget_exhausted')
        finally:
            main._groq_budget.reset(token)

    async def test_http_request_starts_and_clears_budget(self):
        observed = []
        async def handler(_request):
            observed.append(main._groq_budget.get())
            main._reserve_groq_call(1024)
            return 'ok'
        self.assertIsNone(main._groq_budget.get())
        self.assertEqual(await main.limit_groq_calls_per_request(None, handler), 'ok')
        self.assertEqual(observed, [(0, 0)])
        self.assertIsNone(main._groq_budget.get())

    async def test_small_ask_budget_never_replays_at_larger_limit(self):
        create = Mock(return_value=SimpleNamespace(choices=[SimpleNamespace(finish_reason='length')]))
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        with patch.object(main, '_groq_clients', [client]), patch.object(main, '_groq_key_cooldowns', {}):
            with self.assertRaisesRegex(RuntimeError, 'output token limit'):
                await main.try_groq([{'role': 'user', 'content': 'short question'}],
                                    _token_limit=1024, allow_length_retry=False)
        self.assertEqual(create.call_count, 1)

    async def test_vision_calls_share_request_budget(self):
        buffer = BytesIO()
        Image.new('RGB', (16, 16), 'white').save(buffer, format='PNG')
        image = 'data:image/png;base64,' + base64.b64encode(buffer.getvalue()).decode()
        clients = [SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(
            create=Mock(side_effect=RuntimeError('429 rate limit'))))) for _ in range(2)]
        token = main._groq_budget.set((0, 0))
        try:
            with patch.object(main, '_groq_clients', clients), patch.object(main, '_vision_key_cooldowns', {}), \
                 patch.object(main, 'MAX_GROQ_CALLS_PER_REQUEST', 1):
                with self.assertRaises(HTTPException) as caught:
                    await main.solve_vision(main.VisionContent(image=image, text='', practice_type='mcq'))
        finally:
            main._groq_budget.reset(token)
        self.assertEqual(caught.exception.detail['code'], 'provider_budget_exhausted')
        self.assertEqual(sum(client.chat.completions.create.call_count for client in clients), 1)

    async def test_reviewer_preserves_rate_limit_response(self):
        cooldown = HTTPException(429, detail={'code': 'groq_cooldown'}, headers={'Retry-After': '15'})
        provider = AsyncMock(side_effect=cooldown)
        with patch.object(main, 'try_groq', provider), patch.object(main, 'TEXT_MODELS', ['first', 'second']):
            with self.assertRaises(HTTPException) as caught:
                await main.try_independent_code_review([], exclude_model='first')
        self.assertIs(caught.exception, cooldown)
        self.assertEqual(provider.await_count, 1)

    async def test_oversized_provider_input_does_not_drop_question_middle(self):
        create = Mock(side_effect=RuntimeError('413 request too large'))
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        message = 'begin' + ('x' * 14000) + 'critical requirement' + ('y' * 14000) + 'end'
        with patch.object(main, '_groq_clients', [client]), patch.object(main, '_groq_key_cooldowns', {}):
            with self.assertRaises(HTTPException) as caught:
                await main.try_groq([{'role': 'user', 'content': message}])
        self.assertEqual(caught.exception.status_code, 413)
        self.assertEqual(create.call_count, 1)
        self.assertIn('critical requirement', create.call_args.kwargs['messages'][0]['content'])

    async def test_review_uses_compact_json_and_retains_its_options_after_truncation(self):
        create = Mock(side_effect=[
            SimpleNamespace(choices=[SimpleNamespace(finish_reason='length')]),
            SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop', message=SimpleNamespace(content='{"verdict":"pass","issues":[]}'))]),
        ])
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        with patch.object(main,'get_groq_client',return_value=client),patch.object(main,'_groq_clients',[client]):
            result=await main.try_groq([],model='openai/gpt-oss-20b',_review=True,_token_limit=main.GROQ_REVIEW_TOKEN_LIMIT)
        self.assertIn('"pass"',result)
        for call in create.call_args_list:
            self.assertEqual(call.kwargs['response_format'],{'type':'json_object'})
            self.assertEqual(call.kwargs['reasoning_effort'],main.GROQ_REASONING_EFFORT)
        self.assertEqual(create.call_args_list[-1].kwargs['max_completion_tokens'],main.GROQ_RETRY_TOKEN_LIMIT)

    async def test_generation_does_not_inherit_review_response_settings(self):
        create=Mock(return_value=SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop',message=SimpleNamespace(content='complete code'))]))
        client=SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        with patch.object(main,'get_groq_client',return_value=client),patch.object(main,'_groq_clients',[client]):
            await main.try_groq([],model='openai/gpt-oss-120b')
        self.assertNotIn('response_format',create.call_args.kwargs)
        self.assertEqual(create.call_args.kwargs['reasoning_effort'],main.GROQ_REASONING_EFFORT)

    async def test_reviewer_limit_uses_fresh_primary_review_without_losing_the_generated_code(self):
        provider=AsyncMock(side_effect=[RuntimeError('stopped at the output token limit'),'{"verdict":"pass","issues":[]}'])
        local=AsyncMock(side_effect=RuntimeError('not installed'))
        with patch.object(main,'TEXT_MODELS',['openai/gpt-oss-120b','openai/gpt-oss-20b']),patch.object(main,'try_groq',provider),patch.object(main,'try_ollama',local):
            result=await main.try_independent_code_review([],exclude_model='openai/gpt-oss-120b')
        self.assertEqual(main.parse_code_review(result)['verdict'],'pass')
        self.assertEqual([call.kwargs['model'] for call in provider.await_args_list],['openai/gpt-oss-20b','openai/gpt-oss-120b'])
        local.assert_not_awaited()

    async def test_invalid_reviewer_output_falls_back_to_another_review_instead_of_code_generation(self):
        provider=AsyncMock(side_effect=['[{"type":"code","code":"not a verdict"}]','{"verdict":"pass","issues":[]}'])
        with patch.object(main,'TEXT_MODELS',['primary','secondary']),patch.object(main,'try_groq',provider):
            result=await main.try_independent_code_review([],exclude_model='primary')
        self.assertEqual(main.parse_code_review(result)['verdict'],'pass')
        self.assertEqual(provider.await_count,2)

    def test_review_report_schema_does_not_request_an_unused_replacement_program(self):
        prompt=main.build_code_review_prompt('[]','cpp')
        self.assertIn('Do not output corrected_code',prompt)
        self.assertNotIn('"corrected_code":',prompt)
        for raw in ['{"verdict":"pass","issues":["wrong output"]}','{"verdict":"fail","issues":[]}',
                    '{"verdict":"pass","issues":"none"}']:
            with self.assertRaises(ValueError):main.parse_code_review(raw)

    async def test_retries_truncation_with_larger_budget(self):
        create = Mock(side_effect=[
            SimpleNamespace(choices=[SimpleNamespace(finish_reason='length', message=SimpleNamespace(content='partial'))]),
            SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop', message=SimpleNamespace(content='complete'))]),
        ])
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        with patch.object(main, 'get_groq_client', return_value=client), patch.object(main, '_groq_clients', [client]):
            self.assertEqual(await main.try_groq([], model='test'), 'complete')
        self.assertEqual(
            [call.kwargs['max_completion_tokens'] for call in create.call_args_list],
            [main.GROQ_COMPLETION_TOKEN_LIMIT, main.GROQ_RETRY_TOKEN_LIMIT],
        )

    async def test_repeated_truncation_fails_without_returning_partial_code(self):
        create = Mock(return_value=SimpleNamespace(choices=[SimpleNamespace(finish_reason='length')]))
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        with patch.object(main, 'get_groq_client', return_value=client), patch.object(main, '_groq_clients', [client]):
            with self.assertRaisesRegex(RuntimeError, 'output token limit'):
                await main.try_groq([], model='test')
        self.assertEqual(create.call_count, 2)
