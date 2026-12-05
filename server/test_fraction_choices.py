import json
import unittest
from unittest.mock import AsyncMock, Mock, patch
from types import SimpleNamespace
from fractions import Fraction
import main

from vision_images import (bind_displayed_choice, scalar_option_value, scalar_math_question,
                           cross_check_text_answers, cross_check_visual_answers, VisionUnconfirmedError)


QUESTION = ('Find the volume of a solid from the supplied vectors.\nQuestion format: select one answer.\n'
            'A. $-\\frac{56}{6}$ cubic units\nB. $\\frac{59}{6}$ cubic units\n'
            'C. $\\frac{6}{56}$ cubic units\nD. $-\\frac{6}{59}$ cubic units')
CHOICES = {'A': r'$-\frac{56}{6}$ cubic units', 'B': r'$\frac{59}{6}$ cubic units',
           'C': r'$\frac{6}{56}$ cubic units', 'D': r'$-\frac{6}{59}$ cubic units'}


class FractionChoiceTests(unittest.IsolatedAsyncioTestCase):
    def test_exact_rational_math_and_units_are_normalized_without_eval(self):
        for text in (r'$\frac{59}{6}$ cubic units', r'\dfrac{118}{12}\text{ cubic units}', '59 / 6 units³'):
            self.assertEqual(scalar_option_value(text), (Fraction(59, 6), 'unit^3'))
        for text in ('59/0', '59/6 + 1', 'eval(1)', '59/6unknown^9', '59/6;import os'):
            self.assertIsNone(scalar_option_value(text))

    def test_binding_preserves_sign_denominator_letter_and_units(self):
        for answer in ('Option B: 59/6 cubic units', r'Option B: $\frac{118}{12}$ cubic units', '59/6', 'Option B: 59/6'):
            self.assertEqual(bind_displayed_choice(answer, CHOICES, matrix_math=False, scalar_math=True), 'B')
        for answer in ('Option B: -59/6', 'Option B: 6/59', 'Option A: 59/6', 'Option B: 59/6 cm^3'):
            self.assertIsNone(bind_displayed_choice(answer, CHOICES, matrix_math=False, scalar_math=True))
        mixed = {'A': '2 cm^3', 'B': '2 m^3'}
        self.assertIsNone(bind_displayed_choice('Option B: 2', mixed, matrix_math=False, scalar_math=True))
        duplicate = {'A': '1/2 cubic units', 'B': '2/4 cubic units'}
        self.assertIsNone(bind_displayed_choice('1/2', duplicate, matrix_math=False, scalar_math=True))

    def test_code_output_does_not_gain_fraction_equivalence(self):
        self.assertTrue(scalar_math_question(QUESTION))
        self.assertFalse(scalar_math_question('What does this program print for a fraction input?'))
        self.assertFalse(scalar_math_question('What fraction does this function return?'))
        self.assertIsNone(bind_displayed_choice('Option B: 59/6', CHOICES, matrix_math=False))

    async def test_text_and_vision_keep_independent_checks_and_return_the_original_option(self):
        primary = json.dumps([{'type': 'mcq', 'answer': 'Option B: 59/6'}])
        verdict = json.dumps({'readable': True, 'answers': [{'id': 1, 'answer': r'Option B: $\frac{118}{12}$ cubic units'}]})
        for mode in ('text', 'vision'):
            with self.subTest(mode=mode):
                complete = AsyncMock(return_value=verdict)
                if mode == 'text':
                    result = await cross_check_text_answers([], primary, complete, question_text=QUESTION, require_agreement=True)
                else:
                    result = await cross_check_visual_answers([], primary, 'fixture', complete,
                        question_text=QUESTION, require_agreement=True)
                self.assertEqual(json.loads(result)[0]['answer'], 'Option B: ' + CHOICES['B'])
                self.assertEqual(complete.await_count, 1)

    async def test_a_real_difference_is_not_hidden_by_fraction_normalization(self):
        primary = json.dumps([{'type': 'mcq', 'answer': 'Option B: 59/6'}])
        checker = AsyncMock(return_value=json.dumps({'readable': True, 'answers': [{'id': 1, 'answer': 'Option C: 6/56'}]}))
        with self.assertRaises(VisionUnconfirmedError):
            await cross_check_text_answers([], primary, checker, question_text=QUESTION, require_agreement=True)

    async def test_verified_vision_route_accepts_fraction_notation_without_skipping_review(self):
        def response(value):
            return SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop',
                message=SimpleNamespace(content=json.dumps(value)))])
        create = Mock(side_effect=[response([{'type': 'mcq', 'answer': 'Option B: 59/6'}]),
            response({'readable': True, 'answers': [{'id': 1, 'answer': 'Option B: 118/12 cubic units'}]})])
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        with patch.object(main, '_groq_clients', [client]), patch.object(main, 'VISION_MODELS', ['fixture']), \
             patch.object(main, '_vision_key_cooldowns', {}), patch.object(main, 'compress_image_base64', return_value='image'):
            result = await main.solve_vision(main.VisionContent(image='image', text=QUESTION,
                url='https://example.test/fraction', practice_type='math',
                require_answer_agreement=True, verify_answer=True))
        self.assertTrue(result['answer_verified'])
        self.assertTrue(result['answer_agreement'])
        self.assertEqual(json.loads(result['results'])[0]['answer'], 'Option B: ' + CHOICES['B'])
        self.assertEqual(create.call_count, 2)
