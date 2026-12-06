import json
import unittest
from unittest.mock import AsyncMock, patch

import main


STARTER = 'def weighted_sum(vectors: list, weights: list) -> list:\n    """Return w1*v1 + ... + wk*vk."""\n    return result\n'
CODE = '''def weighted_sum(vectors: list, weights: list) -> list:
    """Return w1*v1 + ... + wk*vk. Extend the sum … across every vector."""
    if not vectors:
        return []
    return [sum(weight * vector[i] for weight, vector in zip(weights, vectors)) for i in range(len(vectors[0]))]
'''


def result(code):
    return json.dumps([{'type': 'code', 'language': 'python', 'code': code,
        'approach': 'Sum weighted components.', 'time_complexity': 'O(kn)', 'space_complexity': 'O(n)'}])


class PythonEllipsisTests(unittest.IsolatedAsyncioTestCase):
    def test_docstrings_comments_and_output_strings_are_not_missing_logic(self):
        for code in (CODE, 'def f():\n    # Continue ... through all elements\n    return 1',
                     'def f():\n    return "Loading..."', 'def f():\n    return "wait …"'):
            with self.subTest(code=code):
                self.assertFalse(main.python_placeholder_ellipsis(code))
                self.assertEqual(json.loads(main.validate_code_results(result(code), 'python', require_code=True))[0]['code'], code)

    def test_indexing_and_variadic_tuple_annotations_are_legitimate(self):
        for code in ('def pick(a):\n    return a[..., 0]', 'def pick(a):\n    return a[...]',
                     'from typing import Tuple\ndef first(a: Tuple[int, ...]) -> int:\n    return a[0]'):
            with self.subTest(code=code):
                main.validate_code_results(result(code), 'python', require_code=True)

    def test_actual_placeholders_still_fail(self):
        for code in ('def f():\n    ...', 'def f():\n    return ...', 'def f():\n    value = ...\n    return value',
                     'def f():\n    return [...]', 'def f(a):\n    good = a[..., 0]\n    return ...',
                     'def f():\n    return f"{...}"', 'def f():\n    …'):
            with self.subTest(code=code), self.assertRaisesRegex(ValueError, 'ellipsis'):
                main.validate_code_results(result(code), 'python', require_code=True)

    async def test_documented_complete_code_goes_directly_to_independent_review(self):
        generator = AsyncMock(return_value=result(CODE))
        reviewer = AsyncMock(return_value='{"verdict":"pass","issues":[]}')
        checked = await main.generate_validated_result(generator, [], 'python', require_code=True,
            starter_code=STARTER, reviewer=reviewer)
        self.assertEqual(json.loads(checked)[0]['code'], CODE)
        self.assertEqual(generator.await_count, 1)
        self.assertEqual(reviewer.await_count, 1)

    async def test_placeholder_body_is_repaired_and_then_reviewed(self):
        generator = AsyncMock(side_effect=[result('def weighted_sum(vectors: list, weights: list) -> list:\n    return ...'), result(CODE)])
        reviewer = AsyncMock(return_value='{"verdict":"pass","issues":[]}')
        checked = await main.generate_validated_result(generator, [], 'python', require_code=True,
            starter_code=STARTER, reviewer=reviewer)
        self.assertEqual(json.loads(checked)[0]['code'], CODE)
        self.assertEqual(generator.await_count, 2)
        self.assertIn('ellipsis', generator.await_args.args[0][-1]['content'])
        self.assertEqual(reviewer.await_count, 1)

    async def test_function_route_keeps_docstring_and_traces_vector_samples(self):
        text = ('Return the sum of vectors scaled by their corresponding weights as a list.\n'
            'Sample Input 1\n[[[1, 2], [2, -1]], [2, 3]]\nSample Output 1\n[8, 1]\n'
            'Sample Input 2\n[[[1, 0], [0, 1]], [3, 4]]\nSample Output 2\n[3, 4]')
        generator = AsyncMock(return_value=result(CODE))
        reviewer = AsyncMock(return_value=json.dumps({'verdict': 'pass', 'issues': [], 'sample_outputs': [
            {'id': 1, 'output': '[8, 1]'}, {'id': 2, 'output': '[3, 4]'}]}))
        with patch.object(main, 'try_groq', generator), patch.object(main, 'try_independent_code_review', reviewer):
            response = await main.solve_questions(main.PageContent(text=text, url='https://example.test/weighted-vectors',
                language='python', practice_type='code', starter_code=STARTER, review_before_submit=True))
        self.assertTrue(response['code_reviewed'])
        self.assertIn('...', json.loads(response['results'])[0]['code'])
        self.assertEqual(generator.await_count, 1)
        self.assertEqual(reviewer.await_count, 1)
