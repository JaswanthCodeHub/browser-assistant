import json
import unittest
from unittest.mock import AsyncMock

from vision_images import cross_check_text_answers, cross_check_visual_answers, matrix_question, bind_displayed_choice


A = [[4, -1, 3], [2, 5, 0], [-2, 1, 6]]
B = [[1, 2, -1], [0, -3, 4], [5, 1, 2]]
EXPECTED = [[3, -3, 4], [2, 8, -4], [-7, 0, 4]]
OPTIONS = [[[5, 1, 2], [2, 2, 4], [3, 2, 8]], [[3, 1, 2], [2, -8, 4], [-7, 2, 4]], A, EXPECTED]
TEXT = (f'If A={json.dumps(A)},B={json.dumps(B)} Find A - B.\nQuestion format: select one answer.\n'
        + '\n'.join(f'{letter}. {json.dumps(rows)}' for letter, rows in zip('ABCD', OPTIONS)))
MESSAGES = [{'role': 'system', 'content': 'Solve'}, {'role': 'user', 'content': TEXT}]
TEX = r'\begin{bmatrix}3&-3&4\\2&8&-4\\-7&0&4\end{bmatrix}'


class MatrixRenderingTests(unittest.IsolatedAsyncioTestCase):
    def test_complete_dom_numeric_matrices_are_recognized_without_tex(self):
        self.assertTrue(matrix_question(MESSAGES))
        self.assertFalse(matrix_question([MESSAGES[0], {'role': 'user', 'content': 'What does this function print? ' + TEXT}]))
        choices = dict(zip('ABCD', map(json.dumps, OPTIONS)))
        self.assertEqual(bind_displayed_choice('Option D: $'+TEX+'$', choices, matrix_math=True), 'D')
        wrong = TEX.replace('3&-3&4', '3&3&4')
        self.assertIsNone(bind_displayed_choice('Option D: $'+wrong+'$', choices, matrix_math=True))
        self.assertEqual([[a-b for a,b in zip(left,right)] for left,right in zip(A,B)], EXPECTED)

    async def test_text_and_vision_verify_tex_answer_against_canonical_dom_option(self):
        initial = json.dumps([{'type': 'mcq', 'answer': 'Option D: $'+TEX+'$'}])
        verdict = json.dumps({'readable': True, 'answers': [{'id': 1, 'answer': 'Option D: '+json.dumps(EXPECTED)}]})
        for mode in ('text', 'vision'):
            with self.subTest(mode=mode):
                checker = AsyncMock(return_value=verdict)
                if mode == 'text':
                    result = await cross_check_text_answers(MESSAGES, initial, checker,
                        question_text=TEXT, require_agreement=True)
                else:
                    result = await cross_check_visual_answers(MESSAGES, initial, 'fixture', checker,
                        question_text=TEXT, require_agreement=True)
                self.assertEqual(json.loads(result)[0]['answer'], 'Option D: '+json.dumps(EXPECTED))
                self.assertEqual(checker.await_count, 1)
