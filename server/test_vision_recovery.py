import json
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from fastapi import HTTPException
import main


TEXT = 'Which number is shown?\nQuestion format: select one answer.\nA. 4\nB. 5'
ANSWER = [{'type': 'mcq', 'answer': 'Option A: 4'}]
CHECK = {'readable': True, 'answers': [{'id': 1, 'answer': 'Option A: 4'}]}


def response(payload, finish='stop'):
    return SimpleNamespace(choices=[SimpleNamespace(finish_reason=finish,
        message=SimpleNamespace(content=json.dumps(payload)))])


class VisionRecoveryTests(unittest.IsolatedAsyncioTestCase):
    def fixture(self, replies):
        create = Mock(side_effect=replies)
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        self.enterContext(patch.object(main, '_groq_clients', [client]))
        self.enterContext(patch.object(main, 'VISION_MODELS', ['test-vision']))
        self.enterContext(patch.object(main, 'VISION_MAX_TOKENS', 1200))
        self.enterContext(patch.object(main, '_groq_key_index', 0))
        self.enterContext(patch.object(main, '_vision_key_cooldowns', {}))
        self.enterContext(patch.object(main, 'compress_image_base64', return_value='fixture-image'))
        return create

    async def solve(self):
        return await main.solve_vision(main.VisionContent(image='fixture-image', text=TEXT,
            url='https://example.test', practice_type='mcq', verify_answer=True,
            require_answer_agreement=True))

    async def test_invalid_mcq_repairs_in_original_answer_schema_then_requires_agreement(self):
        create = self.fixture([response([{'type': 'mcq', 'answer': ''}]), response(ANSWER), response(CHECK)])
        result = await self.solve()
        self.assertTrue(result['answer_agreement'])
        self.assertEqual(json.loads(result['results']), ANSWER)
        repair = create.call_args_list[1].kwargs['messages'][-1]['content']
        self.assertIn('same original question', repair)
        self.assertNotIn('in Python only', repair)
        self.assertNotIn('language field', repair)
        self.assertEqual(create.call_count, 3)

    async def test_nonempty_malformed_json_gets_one_schema_repair_then_verification(self):
        malformed = SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop',
            message=SimpleNamespace(content='{"type":"mcq","answer":'))])
        create = self.fixture([malformed, response(ANSWER), response(CHECK)])
        result = await self.solve()
        self.assertTrue(result['answer_agreement'])
        self.assertEqual(create.call_count, 3)
        repair = create.call_args_list[1].kwargs['messages'][-1]['content']
        self.assertIn('same original question', repair)
        self.assertIn('Return [] when required evidence is insufficient', repair)

    async def test_explicit_empty_or_blank_response_stays_uncertain_without_format_repair(self):
        for raw in ('[]', '```json\n[]\n```', '', '{"results":[]}', '{"readable":false,"answers":[]}',
                    '```json\n[{"readable":false,"answers":[]}]\n```'):
            with self.subTest(raw=raw):
                create = self.fixture([SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop',
                    message=SimpleNamespace(content=raw))])])
                with self.assertRaises(HTTPException) as caught:
                    await self.solve()
                self.assertEqual(caught.exception.status_code, 422)
                self.assertEqual(caught.exception.detail['reason'], 'unconfirmed')
                self.assertEqual(create.call_count, 1)

    async def test_plain_option_extraction_is_repaired_before_any_answer_is_verified(self):
        plain = SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop',
            message=SimpleNamespace(content='Option A: 4'))])
        create = self.fixture([plain, response(ANSWER), response(CHECK)])
        result = await self.solve()
        self.assertTrue(result['answer_verified'])
        self.assertEqual(create.call_count, 3)
        self.assertIn('failed validation', create.call_args_list[1].kwargs['messages'][-1]['content'])

    async def test_one_output_budget_retry_preserves_images_and_still_checks_answer(self):
        create = self.fixture([response([], finish='length'), response(ANSWER), response(CHECK)])
        result = await self.solve()
        self.assertTrue(result['answer_verified'])
        self.assertEqual([call.kwargs['max_completion_tokens'] for call in create.call_args_list], [1200, 4096, 1200])
        original = create.call_args_list[0].kwargs['messages']
        retried = create.call_args_list[1].kwargs['messages']
        self.assertEqual(retried[:len(original)], original)
        self.assertIn('compact JSON', retried[-1]['content'])

    async def test_complete_offscreen_code_context_reaches_primary_and_verifier(self):
        full_text = ('What does the supplied function return?\nComplete code snippets:\n'
                     'f(root) {\n' + '// full model row\n' * 50 + 'return ROOT_TAIL_VALUE;\n}\n'
                     'Question format: select one answer.\nA. 4\nB. 5')
        create = self.fixture([response(ANSWER), response(CHECK)])
        result = await main.solve_vision(main.VisionContent(image='viewport-only', text=full_text,
            url='https://example.test', practice_type='mcq', verify_answer=True,
            require_answer_agreement=True))
        self.assertTrue(result['answer_verified'])
        primary = create.call_args_list[0].kwargs['messages']
        self.assertIn('SOURCE COMPLETENESS', primary[0]['content'])
        self.assertIn('offscreen when it is fully present in that text', primary[0]['content'])
        for call in create.call_args_list:
            self.assertIn(full_text, call.kwargs['messages'][1]['content'][0]['text'])

    async def test_persistent_output_limit_is_bounded_and_explained(self):
        create = self.fixture([response([], finish='length'), response([], finish='length')])
        with self.assertRaises(HTTPException) as caught:
            await self.solve()
        self.assertEqual(create.call_count, 2)
        self.assertEqual(caught.exception.status_code, 502)
        self.assertEqual(caught.exception.detail['reason'], 'output_limit')
        self.assertEqual(caught.exception.detail['action'], 'retry_scan')

    async def test_output_retry_and_two_image_resizes_leave_room_for_success_and_verification(self):
        class TooLarge(Exception):
            status_code = 413
        create = self.fixture([response([], finish='length'), TooLarge('input too large'),
                               TooLarge('input too large'), response(ANSWER), response(CHECK)])
        result = await self.solve()
        self.assertTrue(result['answer_verified'])
        self.assertEqual(create.call_count, 5)
        self.assertEqual([call.kwargs['max_completion_tokens'] for call in create.call_args_list],
                         [1200, 4096, 4096, 4096, 1200])

    async def test_repeated_choice_without_explicit_review_is_not_verified(self):
        different = {'readable': True, 'answers': [{'id': 1, 'answer': 'Option B: 5'}]}
        create = self.fixture([response(ANSWER), response(different), response(different)])
        with self.assertRaises(HTTPException) as caught:
            await self.solve()
        self.assertEqual(create.call_count, 3)
        self.assertEqual(caught.exception.detail['reason'], 'disagreement')
        self.assertEqual(caught.exception.detail['code'], 'vision_unconfirmed')

    async def test_route_recovers_disagreement_after_clarification_and_fresh_confirmation(self):
        different = {'readable': True, 'answers': [{'id': 1, 'answer': 'Option B: 5'}]}
        reviewed = {'readable': True, 'unambiguous': True,
                    'answers': [{'id': 1, 'answer': 'Option A: 4', 'reasoning': 'Four regions are visible.'}]}
        create = self.fixture([response(ANSWER), response(different), response(reviewed), response(reviewed)])
        result = await self.solve()
        self.assertTrue(result['answer_verified'])
        self.assertTrue(result['answer_agreement'])
        self.assertEqual(json.loads(result['results'])[0]['answer'], 'Option A: 4')
        self.assertEqual(create.call_count, 4)

    async def test_route_reports_ambiguity_instead_of_generic_disagreement(self):
        different = {'readable': True, 'answers': [{'id': 1, 'answer': 'Option B: 5'}]}
        create = self.fixture([response(ANSWER), response(different),
            response({'readable': True, 'unambiguous': False, 'answers': []})])
        with self.assertRaises(HTTPException) as caught:
            await self.solve()
        self.assertEqual(caught.exception.status_code, 422)
        self.assertEqual(caught.exception.detail['reason'], 'ambiguous_question')
        self.assertEqual(caught.exception.detail['action'], 'clarify_question')
        self.assertIn('unstated conditions', caught.exception.detail['message'])
        self.assertEqual(create.call_count, 3)

    def test_failure_categories_are_actionable_and_errors_are_sanitized(self):
        cases = [
            ('Required visual evidence was reported unreadable.', 'unreadable_evidence'),
            ('The verification response did not include every answer in order.', 'invalid_response'),
            ('Complete sentence fragments are required for verification.', 'incomplete_context'),
            ('Writing review could not confirm all required points.', 'writing_review'),
            ('vision: returned empty/unparseable results', 'invalid_response'),
            ('The proposed answer does not match one complete displayed option.', 'invalid_response'),
            ('The final visual solve did not use every original sentence fragment exactly once.', 'invalid_response'),
        ]
        for error, reason in cases:
            with self.subTest(reason=reason):
                detail = main.vision_failure_detail([error], unconfirmed=True)
                self.assertEqual(detail['reason'], reason)
                self.assertTrue(detail['action'])
        detail = main.vision_failure_detail(['error gsk_fake'], unconfirmed=False)
        self.assertNotIn('gsk_', str(detail))
        self.assertEqual(detail['reason'], 'provider_failed')

    def test_retry_after_parses_dict_headers_ms_and_compound_durations(self):
        class DictHeaderError(Exception):
            response = type('Resp', (), {'headers': {'Retry-After': '7'}})()

        self.assertEqual(main.vision_retry_after(DictHeaderError(), ''), 7.0)
        self.assertAlmostEqual(main.vision_retry_after(Exception(), 'Please try again in 450ms.'), 0.45)
        self.assertAlmostEqual(main.vision_retry_after(Exception(), 'Please try again in 3.968571428s.'), 3.968571428)
        self.assertAlmostEqual(main.vision_retry_after(Exception(), 'Please try again in 1m12.5s.'), 72.5)
        self.assertAlmostEqual(main.vision_retry_after(Exception(), 'Please try again in 1h 2m 3s.'), 3723.0)

    def test_rate_limited_string_in_failure_detail_is_not_mislabeled_unconfirmed(self):
        detail = main.vision_failure_detail(
            ['qwen/qwen3.8-27b: The code could not be confirmed against the screenshot: The vision provider is rate-limited.'],
            unconfirmed=True,
        )
        self.assertEqual(detail['reason'], 'rate_limited')
        self.assertEqual(detail['action'], 'retry_after_cooldown')
        self.assertIn('rate-limited', detail['message'].lower())

    async def test_vision_recovers_strict_json_from_reasoning_when_content_is_empty(self):
        msg = SimpleNamespace(
            content='',
            reasoning='Let me check the diagram carefully. Final JSON: [{"type":"mcq","answer":"Option A: 4"}]',
        )
        create = Mock(side_effect=[
            SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop', message=msg)]),
            response(CHECK),
        ])
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        with patch.object(main, '_groq_clients', [client]), \
             patch.object(main, 'VISION_MODELS', ['qwen/qwen3.8-27b']), \
             patch.object(main, 'VISION_MAX_TOKENS', 1200), \
             patch.object(main, '_groq_key_index', 0), \
             patch.object(main, '_vision_key_cooldowns', {}), \
             patch.object(main, 'compress_image_base64', return_value='fixture-image'):
            result = await self.solve()
        self.assertTrue(result['answer_agreement'])
        self.assertEqual(json.loads(result['results']), ANSWER)
        self.assertEqual(create.call_count, 2)

    def test_extract_completion_text_ignores_plain_reasoning_prose(self):
        msg = SimpleNamespace(content='', reasoning='I think the answer might be Option B because it looks bigger.')
        self.assertEqual(main._extract_completion_text(msg), '')
        rc_msg = SimpleNamespace(content=None, reasoning_content='[{"type":"theory","answer":"42"}]')
        self.assertEqual(main._extract_completion_text(rc_msg), '[{"type":"theory","answer":"42"}]')

    async def test_general_vision_empty_result_falls_back_to_text_solver_unless_unreadable(self):
        from unittest.mock import AsyncMock

        empty_msg = SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop', message=SimpleNamespace(content='[]'))])
        unreadable_msg = SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop', message=SimpleNamespace(content='{"readable":false,"answers":[]}'))])
        fallback = AsyncMock(return_value='[{"type":"theory","question":"Capital of France?","answer":"Paris"}]')
        req = main.VisionContent(
            image='fixture-image',
            text='[USER QUESTION]\nCapital of France?\n\n[FULL PAGE CONTENT]\nGeography quiz page text.',
            url='https://example.test',
            practice_type='auto',
            verify_answer=False,
            allow_overview=True,
            general_scan=True,
        )
        create = Mock(return_value=empty_msg)
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        with patch.object(main, '_groq_clients', [client]), \
             patch.object(main, 'VISION_MODELS', ['qwen/qwen3.8-27b']), \
             patch.object(main, 'TEXT_MODELS', ['openai/gpt-oss-120b']), \
             patch.object(main, '_vision_key_cooldowns', {}), \
             patch.object(main, 'compress_image_base64', return_value='fixture-image'), \
             patch.object(main, 'try_groq_resilient', fallback):
            result = await main.solve_vision(req)
        self.assertIn('Paris', result['results'])
        self.assertTrue(result['provider'].startswith('groq-text-fallback'))
        fallback.assert_awaited_once()

        fallback.reset_mock()
        create = Mock(return_value=unreadable_msg)
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        with patch.object(main, '_groq_clients', [client]), \
             patch.object(main, 'VISION_MODELS', ['qwen/qwen3.8-27b']), \
             patch.object(main, 'TEXT_MODELS', ['openai/gpt-oss-120b']), \
             patch.object(main, '_vision_key_cooldowns', {}), \
             patch.object(main, 'compress_image_base64', return_value='fixture-image'), \
             patch.object(main, 'try_groq_resilient', fallback):
            with self.assertRaises(HTTPException) as caught:
                await main.solve_vision(req)
        self.assertEqual(caught.exception.status_code, 422)
        fallback.assert_not_awaited()

    async def test_gemini_backup_runs_on_empty_non_refusal_and_skips_unreadable(self):
        from unittest.mock import AsyncMock

        empty_msg = SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop', message=SimpleNamespace(content='[]'))])
        unreadable_msg = SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop', message=SimpleNamespace(content='{"readable":false,"answers":[]}'))])
        req = main.VisionContent(
            image='fixture-image',
            text='Which number is shown?\nA. 4\nB. 5',
            url='https://example.test',
            practice_type='mcq',
            verify_answer=True,
            require_answer_agreement=False,
        )
        gemini_try = AsyncMock(side_effect=[json.dumps(ANSWER), json.dumps(CHECK)])
        create = Mock(return_value=empty_msg)
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        with patch.object(main, '_groq_clients', [client]), \
             patch.object(main, 'VISION_MODELS', ['qwen/qwen3.8-27b']), \
             patch.object(main, '_vision_key_cooldowns', {}), \
             patch.object(main, 'compress_image_base64', return_value='fixture-image'), \
             patch.object(main.gemini_client, 'is_configured', return_value=True), \
             patch.object(main.gemini_client, 'configured_model', return_value='gemini-test'), \
             patch.object(main.gemini_client, 'try_gemini', gemini_try):
            result = await main.solve_vision(req)
        self.assertTrue(result['answer_verified'])
        self.assertIn('gemini-vision', result['provider'])
        self.assertEqual(gemini_try.await_count, 2)

        gemini_try.reset_mock()
        gemini_try.side_effect = None
        create = Mock(return_value=unreadable_msg)
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        with patch.object(main, '_groq_clients', [client]), \
             patch.object(main, 'VISION_MODELS', ['qwen/qwen3.8-27b']), \
             patch.object(main, '_vision_key_cooldowns', {}), \
             patch.object(main, 'compress_image_base64', return_value='fixture-image'), \
             patch.object(main.gemini_client, 'is_configured', return_value=True), \
             patch.object(main.gemini_client, 'configured_model', return_value='gemini-test'), \
             patch.object(main.gemini_client, 'try_gemini', gemini_try):
            with self.assertRaises(HTTPException) as caught:
                await main.solve_vision(req)
        self.assertEqual(caught.exception.status_code, 422)
        gemini_try.assert_not_awaited()

    def test_bind_displayed_choice_strips_harmless_wrappers_without_relaxing_conflicts(self):
        from vision_images import bind_displayed_choice

        choices = {'A': '4', 'B': '5'}
        for raw in ('Option A: 4', 'Answer: Option A: 4', '**Option A:** 4', '**Option A: 4**', '"Option A: 4"', 'Correct answer: **A.** 4'):
            with self.subTest(raw=raw):
                self.assertEqual(bind_displayed_choice(raw, choices, matrix_math=False), 'A')
        self.assertIsNone(bind_displayed_choice('Option B: 4', choices, matrix_math=False))
        self.assertIsNone(bind_displayed_choice('Answer: **Option B:** 4', choices, matrix_math=False))

    async def test_initial_unbindable_visual_answer_retries_then_falls_back_to_gemini(self):
        from unittest.mock import AsyncMock

        bad_initial = response([{'type': 'mcq', 'answer': 'Option B: 4'}])
        req = main.VisionContent(
            image='fixture-image',
            text=TEXT,
            url='https://example.test',
            practice_type='mcq',
            verify_answer=True,
            require_answer_agreement=True,
        )
        # 1. Groq retries once cleanly with strict schema and succeeds after independent cross-check
        create = self.fixture([bad_initial, response(ANSWER), response(CHECK)])
        result = await main.solve_vision(req)
        self.assertTrue(result['answer_agreement'])
        self.assertEqual(json.loads(result['results'])[0]['answer'], 'Option A: 4')
        self.assertEqual(create.call_count, 3)

        # 2. If Groq still returns format-only unbindable answer, configured Gemini backup recovers with cross-check
        gemini_try = AsyncMock(side_effect=[json.dumps(ANSWER), json.dumps(CHECK)])
        create = self.fixture([bad_initial, bad_initial])
        with patch.object(main.gemini_client, 'is_configured', return_value=True), \
             patch.object(main.gemini_client, 'configured_model', return_value='gemini-test'), \
             patch.object(main.gemini_client, 'try_gemini', gemini_try):
            result = await main.solve_vision(req)
        self.assertTrue(result['answer_agreement'])
        self.assertIn('gemini-vision', result['provider'])
        self.assertEqual(gemini_try.await_count, 2)

        # 3. Genuine disagreement still skips Gemini backup
        disagree = {'readable': True, 'answers': [{'id': 1, 'answer': 'Option B: 5'}]}
        gemini_try.reset_mock()
        gemini_try.side_effect = None
        create = self.fixture([response(ANSWER), response(disagree), response(disagree)])
        with patch.object(main.gemini_client, 'is_configured', return_value=True), \
             patch.object(main.gemini_client, 'configured_model', return_value='gemini-test'), \
             patch.object(main.gemini_client, 'try_gemini', gemini_try):
            with self.assertRaises(HTTPException) as caught:
                await main.solve_vision(req)
        self.assertEqual(caught.exception.detail['reason'], 'disagreement')
        gemini_try.assert_not_awaited()

    def test_bind_displayed_choice_handles_shuffled_embedded_option_labels(self):
        from vision_images import bind_displayed_choice, embedded_choice_label_guidance

        shuffled = {
            'A': 'Option C: a single table, because there are no subclass attributes',
            'B': 'Option A: superclass plus subclass tables, because the subclasses overlap and a person can be both',
            'C': 'Option B: subclass tables only, because the hierarchy is total and disjoint',
            'D': 'Option D: No mapping is needed because the hierarchy is only conceptual',
        }
        self.assertIn('SHUFFLED EMBEDDED OPTION LABELS', embedded_choice_label_guidance(shuffled))
        self.assertEqual(embedded_choice_label_guidance({'A': '4', 'B': '5'}), '')

        for raw in (
            'Option B: Option A: superclass plus subclass tables, because the subclasses overlap and a person can be both',
            'Option B: superclass plus subclass tables, because the subclasses overlap and a person can be both',
            'Option A: superclass plus subclass tables, because the subclasses overlap and a person can be both',
            'superclass plus subclass tables, because the subclasses overlap and a person can be both',
        ):
            with self.subTest(raw=raw):
                self.assertEqual(bind_displayed_choice(raw, shuffled, matrix_math=False), 'B')

        self.assertEqual(bind_displayed_choice('Option D', shuffled, matrix_math=False), 'D')
        for rejected in (
            'Option B: a single table, because there are no subclass attributes',
            'Option B: Option C: a single table, because there are no subclass attributes',
            'Option A',
            'A',
            'Option B',
            'B',
            'Option C',
            'C',
        ):
            with self.subTest(rejected=rejected):
                self.assertIsNone(bind_displayed_choice(rejected, shuffled, matrix_math=False))

        swapped_same_body = {'A': 'Option B: 10', 'B': 'Option A: 10'}
        self.assertIsNone(bind_displayed_choice('Option A: 10', swapped_same_body, matrix_math=False))

        unshuffled_embedded = {'A': 'Option A: first', 'B': 'Option B: second'}
        self.assertEqual(bind_displayed_choice('Option A: first', unshuffled_embedded, matrix_math=False), 'A')
        self.assertEqual(embedded_choice_label_guidance(unshuffled_embedded), '')

    async def test_cross_check_text_answers_confirms_shuffled_embedded_option_labels(self):
        from unittest.mock import AsyncMock
        from vision_images import cross_check_text_answers

        question = (
            'Which hierarchy mapping option fits the Person specialization in the university model, and why?\n'
            'Select one answer.\n'
            'A. Option C: a single table, because there are no subclass attributes\n'
            'B. Option A: superclass plus subclass tables, because the subclasses overlap and a person can be both\n'
            'C. Option B: subclass tables only, because the hierarchy is total and disjoint\n'
            'D. Option D: No mapping is needed because the hierarchy is only conceptual'
        )
        expected = 'Option B: Option A: superclass plus subclass tables, because the subclasses overlap and a person can be both'
        primary = json.dumps([{'type': 'mcq', 'answer': expected}])

        for verifier_answer in (
            'Option A: superclass plus subclass tables, because the subclasses overlap and a person can be both',
            'Option B: superclass plus subclass tables, because the subclasses overlap and a person can be both',
            expected,
        ):
            with self.subTest(verifier_answer=verifier_answer):
                checker = AsyncMock(return_value=json.dumps({'readable': True, 'answers': [{'id': 1, 'answer': verifier_answer}]}))
                result = await cross_check_text_answers(
                    [{'role': 'user', 'content': question}], primary, checker, question_text=question, require_agreement=True,
                )
                self.assertEqual(json.loads(result)[0]['answer'], expected)
                self.assertIn('SHUFFLED EMBEDDED OPTION LABELS', checker.await_args.args[0][0]['content'])
