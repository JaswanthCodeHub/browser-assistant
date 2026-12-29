import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from fastapi import HTTPException
import main
from vision_images import cross_check_text_answers, cross_check_visual_answers, VisionUnconfirmedError


QUESTION = ('What does the top view of a binary tree represent?\n'
            'Question format: select one answer.\n'
            'A. Nodes visible from above\nB. All leaf nodes\nC. Longest root-to-leaf path\nD. Root and children only')
PRIMARY = json.dumps([{'type': 'mcq', 'answer': 'Option A: Nodes visible from above'}])


def verdict(answer):
    return json.dumps({'readable': True, 'answers': [{'id': 1, 'answer': answer}]})


class QuizAccuracyTests(unittest.IsolatedAsyncioTestCase):
    async def test_default_text_models_include_an_independent_tie_breaker(self):
        self.assertGreaterEqual(len(main.TEXT_MODELS), 3)
        self.assertEqual(len(main.TEXT_MODELS), len(set(main.TEXT_MODELS)))
        self.assertIn('qwen/qwen3.8-27b', main.TEXT_MODELS)

    async def test_strict_route_uses_third_model_when_verifier_disagrees(self):
        async def provider(messages, model, **kwargs):
            if model == 'solver':
                return PRIMARY
            if model == 'checker':
                return verdict('Option B: All leaf nodes')
            return verdict('Option A: Nodes visible from above')

        client = AsyncMock(side_effect=provider)
        with patch.object(main, 'try_groq', client), patch.object(main, 'TEXT_MODELS',
                 ['solver', 'checker', 'tie-breaker']), patch.object(main, '_groq_disabled_until', 0):
            result = await main.solve_questions(main.PageContent(text=QUESTION, url='https://example.test/quiz',
                practice_type='mcq', verify_answer=True, require_answer_agreement=True))
        self.assertTrue(result['answer_agreement'])
        self.assertEqual([call.kwargs['model'] for call in client.await_args_list],
                         ['solver', 'checker', 'tie-breaker'])

    async def test_strict_primary_disagreement_stops_before_same_checker_can_overrule(self):
        checker = AsyncMock(return_value=verdict('Option B: All leaf nodes'))
        with self.assertRaisesRegex(VisionUnconfirmedError, 'disagreed'):
            await cross_check_text_answers([], PRIMARY, checker, question_text=QUESTION, require_agreement=True)
        checker.assert_awaited_once()

    async def test_strict_agreement_binds_original_option_not_just_a_letter(self):
        checker = AsyncMock(return_value=verdict('Nodes visible from above'))
        self.assertEqual(await cross_check_text_answers([], PRIMARY, checker,
            question_text=QUESTION, require_agreement=True), PRIMARY)
        checker = AsyncMock(return_value=verdict('Option B: Nodes visible from above'))
        with self.assertRaises(VisionUnconfirmedError):
            await cross_check_text_answers([], PRIMARY, checker, question_text=QUESTION, require_agreement=True)

    async def test_initial_malformed_choice_is_never_verified(self):
        checker = AsyncMock()
        wrong = json.dumps([{'type': 'mcq', 'answer': 'Option B: Nodes visible from above'}])
        with self.assertRaises(VisionUnconfirmedError):
            await cross_check_text_answers([], wrong, checker, question_text=QUESTION, require_agreement=True)
        checker.assert_not_awaited()

    async def test_strict_route_requires_another_available_model(self):
        for models in (['solver'], ['solver', 'checker']):
            async def provider(messages, model, **kwargs):
                if model == 'checker':
                    raise RuntimeError('Verifier unavailable')
                return PRIMARY
            client = AsyncMock(side_effect=provider)
            with self.subTest(models=models), patch.object(main, 'try_groq', client), \
                 patch.object(main, 'TEXT_MODELS', models), patch.object(main, '_groq_disabled_until', 0), \
                 patch.object(main, 'try_ollama', AsyncMock()) as local:
                with self.assertRaises(HTTPException) as error:
                    await main.solve_questions(main.PageContent(text=QUESTION, url='https://example.test/quiz',
                        practice_type='mcq', verify_answer=True, require_answer_agreement=True))
                self.assertEqual(error.exception.status_code, 422)
                self.assertEqual(error.exception.detail['code'], 'answer_unconfirmed')
                self.assertEqual(sum(call.kwargs.get('model') == 'solver' for call in client.await_args_list), 1)
                local.assert_not_awaited()

    async def test_strict_route_reports_two_model_agreement(self):
        provider = AsyncMock(side_effect=[PRIMARY, verdict('Option A: Nodes visible from above')])
        with patch.object(main, 'try_groq', provider), patch.object(main, 'TEXT_MODELS', ['solver', 'checker']), \
             patch.object(main, '_groq_disabled_until', 0):
            result = await main.solve_questions(main.PageContent(text=QUESTION, url='https://example.test/quiz',
                practice_type='mcq', verify_answer=True, require_answer_agreement=True))
        self.assertTrue(result['answer_agreement'])
        self.assertEqual([call.kwargs['model'] for call in provider.await_args_list], ['solver', 'checker'])

    async def test_strict_visual_route_accepts_single_choice_and_reports_agreement(self):
        def response(value):
            return SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop', message=SimpleNamespace(content=value))])
        create = Mock(side_effect=[response(PRIMARY), response(verdict('Nodes visible from above'))])
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        with patch.object(main, '_groq_clients', [client]), patch.object(main, 'VISION_MODELS', ['fixture']), \
             patch.object(main, '_vision_key_cooldowns', {}), patch.object(main, 'compress_image_base64', return_value='image'):
            result = await main.solve_vision(main.VisionContent(image='image', text=QUESTION,
                url='https://example.test/quiz', practice_type='mcq', verify_answer=True, require_answer_agreement=True))
        self.assertTrue(result['answer_agreement'])
        self.assertEqual(result['results'], PRIMARY)

    async def test_visual_check_rejects_identical_conflicting_letter_and_body(self):
        wrong = json.dumps([{'type': 'mcq', 'answer': 'Option B: Nodes visible from above'}])
        checker = AsyncMock(return_value=verdict('Option B: Nodes visible from above'))
        with self.assertRaises(VisionUnconfirmedError):
            await cross_check_visual_answers([], wrong, 'fixture', checker,
                question_text=QUESTION, require_agreement=True)
        checker.assert_not_awaited()
