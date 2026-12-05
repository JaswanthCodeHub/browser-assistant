import json
import unittest
from unittest.mock import AsyncMock, patch

import main
from code_contract import (python_list_return, returned_list_samples, numeric_list_sample, sample_output_matches)


STARTER = 'def as_column(values: list) -> list:\n    """Return a nested list."""\n    return result\n'
CORRECT = 'def as_column(values: list) -> list:\n    return [[value] for value in values]\n'
SAMPLES = [('[[7, -2, 0]]', '[[ 7]\n [-2]\n [ 0]]'), ('[[1, 3]]', '[[1]\n [3]]')]


def result(code):
    return json.dumps([{'type': 'code', 'language': 'python', 'code': code,
                       'approach': 'Wrap each input element in a row.', 'time_complexity': 'O(n)', 'space_complexity': 'O(n)'}])


def review(outputs):
    return json.dumps({'verdict': 'pass', 'issues': [], 'sample_outputs': [
        {'id': index, 'output': value} for index, value in enumerate(outputs, 1)]})


class ReturnedListContractTests(unittest.TestCase):
    def test_explicit_function_list_return_is_required(self):
        self.assertTrue(python_list_return(STARTER, 'python'))
        self.assertTrue(python_list_return(STARTER.replace('-> list:', '-> list[list[int]]:'), 'python'))
        for starter in (STARTER.replace(' -> list', ''), STARTER.replace('-> list:', '-> str:'),
                        STARTER + '\nprint(as_column([1]))', 'class Solution:\n    def f(self) -> list:\n        pass'):
            self.assertFalse(python_list_return(starter, 'python'))
        self.assertFalse(python_list_return(STARTER, 'cpp'))

    def test_numpy_display_and_return_repr_compare_values_not_layout(self):
        self.assertTrue(returned_list_samples(STARTER, 'python', SAMPLES))
        for predicted, expected in (('[[7], [-2], [0]]', SAMPLES[0][1]),
                                    ('[[1.0, -2e1], [3, 4]]', '[[ 1 -20]\n [ 3 4]]'), ('[]', '[]')):
            self.assertTrue(sample_output_matches(predicted, expected, returned_lists=True))
        for predicted in ('[[7, -2, 0]]', '[[7], [2], [0]]', '[[0], [-2], [7]]', '[[7], [-2]]'):
            self.assertFalse(sample_output_matches(predicted, SAMPLES[0][1], returned_lists=True))

    def test_unsafe_non_numeric_or_malformed_displays_are_not_interpreted(self):
        for value in ('np.array([[1]])', '__import__("os")', '[[nan]]', '[[inf]]', '[["1"]]',
                      '[[1,]]', '[[1]][[2]]', '[[1][2]]', '[[1]]junk', '[[1, ,2]]'):
            self.assertIsNone(numeric_list_sample(value), value)

    def test_stdout_samples_remain_exact_and_unsupported_returns_do_not_relax_them(self):
        self.assertFalse(sample_output_matches('[[7], [-2], [0]]', SAMPLES[0][1]))
        self.assertFalse(sample_output_matches('* *', '* * '))
        self.assertFalse(returned_list_samples(STARTER, 'python', [('1', 'one')]))
        self.assertFalse(returned_list_samples(STARTER, 'python', []))


class ReturnedListReviewTests(unittest.IsolatedAsyncioTestCase):
    async def test_correct_return_is_verified_without_a_formatting_repair(self):
        generator = AsyncMock(return_value=result(CORRECT))
        checker = AsyncMock(return_value=review(['[[7], [-2], [0]]', '[[1], [3]]']))
        checked = await main.generate_validated_result(generator, [], 'python', require_code=True,
            starter_code=STARTER, reviewer=checker, samples=SAMPLES)
        self.assertEqual(json.loads(checked)[0]['code'], CORRECT)
        self.assertEqual(generator.await_count, 1)
        self.assertEqual(checker.await_count, 1)
        self.assertIn('RETURNED LIST SAMPLE CONTRACT', checker.await_args.args[0][1]['content'])

    async def test_wrong_shape_is_repaired_without_requesting_print_spacing(self):
        wrong = 'def as_column(values: list) -> list:\n    return [values]\n'
        generator = AsyncMock(side_effect=[result(wrong), result(CORRECT)])
        checker = AsyncMock(side_effect=[review(['[[7, -2, 0]]', '[[1, 3]]']),
                                        review(['[[7], [-2], [0]]', '[[1], [3]]'])])
        checked = await main.generate_validated_result(generator, [], 'python', require_code=True,
            starter_code=STARTER, reviewer=checker, samples=SAMPLES)
        self.assertEqual(json.loads(checked)[0]['code'], CORRECT)
        repair = generator.await_args.args[0][-1]['content']
        self.assertIn('Required returned-list values and shape', repair)
        self.assertNotIn('output_lines', repair)
        self.assertNotIn('line widths', repair)
        self.assertNotIn('Exact sample contract', repair)

    async def test_reviewer_type_failure_still_requires_correction(self):
        wrong = 'def as_column(values: list) -> list:\n    return str([[value] for value in values])\n'
        generator = AsyncMock(side_effect=[result(wrong), result(CORRECT)])
        checker = AsyncMock(side_effect=[json.dumps({'verdict': 'fail', 'issues': ['Returns str rather than a plain list.']}),
                                        review(['[[7], [-2], [0]]', '[[1], [3]]'])])
        checked = await main.generate_validated_result(generator, [], 'python', require_code=True,
            starter_code=STARTER, reviewer=checker, samples=SAMPLES)
        self.assertEqual(json.loads(checked)[0]['code'], CORRECT)
        self.assertEqual(checker.await_count, 2)

    async def test_route_sends_original_signature_and_return_contract(self):
        text = ('Return a nested list with one numeric element per row. The function receives a one-dimensional list.\n'
                'Sample Input 1\n[[7, -2, 0]]\nSample Output 1\n[[ 7]\n [-2]\n [ 0]]\n'
                'Sample Input 2\n[[1, 3]]\nSample Output 2\n[[1]\n [3]]')
        generator = AsyncMock(return_value=result(CORRECT))
        checker = AsyncMock(return_value=review(['[[7], [-2], [0]]', '[[1], [3]]']))
        with patch.object(main, 'try_groq', generator), patch.object(main, 'try_independent_code_review', checker):
            solved = await main.solve_questions(main.PageContent(text=text, url='https://example.test/function-practice',
                language='python', practice_type='code', review_before_submit=True, starter_code=STARTER))
        self.assertTrue(solved['code_reviewed'])
        self.assertIn('PYTHON LIST RETURN CONTRACT', generator.await_args.args[0][1]['content'])
        self.assertIn(STARTER, generator.await_args.args[0][1]['content'])
        self.assertEqual(generator.await_count, 1)
