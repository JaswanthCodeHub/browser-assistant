import json
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from starlette.testclient import TestClient

import main
from vision_images import (
    VisionUnconfirmedError,
    bind_displayed_choice,
    cross_check_text_answers,
    displayed_single_choices,
    solve_matrix_choice,
    solve_numpy_output_choice,
)


class CcbpConsensusRegressionTests(unittest.IsolatedAsyncioTestCase):
    def test_numpy_index_arithmetic_uses_unique_displayed_output(self):
        question = (
            'What will this code print?\nPYTHON\nimport numpy as np\n'
            'u = np.array([9, 2, 6])\nprint(u[-1] + u[0])\n'
            'Question format: select one answer.\nA. 11\nB. 15\nC. 8'
        )
        result = solve_numpy_output_choice(question)
        self.assertEqual(result['answer'], 'Option B: 15')
        self.assertIsNone(solve_numpy_output_choice(question.replace('B. 15', 'B. 11')))
        self.assertIsNone(solve_numpy_output_choice(question.replace('C. 8', 'C. 15')))
        self.assertIsNone(solve_numpy_output_choice(question.replace('print(u[-1] + u[0])',
                                                          'print(__import__("os").system("echo hi"))')))
        self.assertIsNone(solve_numpy_output_choice(question.replace('print(u[-1] + u[0])',
                                                          'print(u[-1] + u[0])\nprint(1)')))
        self.assertIsNone(solve_numpy_output_choice(question.replace('import numpy as np', 'IMPORT NUMPY AS NP')))
        self.assertIsNone(solve_numpy_output_choice(question.replace('print(u[-1] + u[0])',
                                                          'Print(u[-1] + u[0])')))

    def test_numpy_index_arithmetic_endpoint_bypasses_disagreeing_models(self):
        question = ('What will this code print?\nimport numpy as np\n'
                    'u = np.array([9, 2, 6])\nprint(u[-1] + u[0])\n'
                    'Question format: select one answer.\nA. 11\nB. 15\nC. 8')
        with patch.object(main, 'try_groq', new=AsyncMock(side_effect=AssertionError('model must not be called'))):
            with TestClient(main.app) as client:
                response = client.post('/solve', json={
                    'text': question, 'url': 'https://learning.ccbp.in/default-question/practice/example',
                    'practice_type': 'mcq', 'verify_answer': True, 'require_answer_agreement': True,
                })
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(json.loads(response.json()['results'])[0]['answer'], 'Option B: 15')
        self.assertTrue(response.json()['answer_verified'])

    def test_matrix_subtraction_matches_one_displayed_matrix(self):
        question = (
            'If  A=[[4,-1,3],[2,5,0],[-2,1,6]],B=[[1,2,-1],[0,-3,4],[5,1,2]]  Find A - B.\n'
            'Question format: select one answer.\n'
            'A. [[5,1,2],[2,2,4],[3,2,8]]\n'
            'B. [[3,1,2],[2,-8,4],[-7,2,4]]\n'
            'C. [[4,-1,3],[2,5,0],[-2,1,6]]\n'
            'D. [[3,-3,4],[2,8,-4],[-7,0,4]]'
        )
        result = solve_matrix_choice(question)
        self.assertIsNotNone(result)
        self.assertEqual(result['answer'], 'Option D: [[3,-3,4],[2,8,-4],[-7,0,4]]')
        self.assertEqual(solve_matrix_choice(question.replace('Find A - B.', 'Find A − B.'))['answer'],
                         result['answer'])
        self.assertIsNone(solve_matrix_choice(question.replace('D. [[3,-3,4],[2,8,-4],[-7,0,4]]',
                                                        'D. [[3,1,2],[2,-8,4],[-7,2,4]]')))
        self.assertIsNone(solve_matrix_choice(question.replace('A. [[5,1,2],[2,2,4],[3,2,8]]',
                                                        'A. [[3,-3,4],[2,8,-4],[-7,0,4]]')))
        self.assertIsNone(solve_matrix_choice(question.replace('Find A - B.',
                                                        'Find A − B then double the result.')))
        self.assertIsNone(solve_matrix_choice(question.replace('Find A - B.',
                                                        'A=[[0,0,0],[0,0,0],[0,0,0]] Find A − B.')))
        self.assertIsNone(solve_matrix_choice(question.replace('If  A=', 'Over GF(2), if A=')))

    def test_matrix_subtraction_endpoint_avoids_disagreeing_models(self):
        question = (
            'If A=[[4,-1,3],[2,5,0],[-2,1,6]],B=[[1,2,-1],[0,-3,4],[5,1,2]] Find A − B.\n'
            'Question format: select one answer.\n'
            'A. [[5,1,2],[2,2,4],[3,2,8]]\n'
            'B. [[3,1,2],[2,-8,4],[-7,2,4]]\n'
            'C. [[4,-1,3],[2,5,0],[-2,1,6]]\n'
            'D. [[3,-3,4],[2,8,-4],[-7,0,4]]'
        )
        with patch.object(main, 'try_groq', new=AsyncMock(side_effect=AssertionError('model must not be called'))):
            with TestClient(main.app) as client:
                response = client.post('/solve', json={
                    'text': question, 'url': 'https://learning.ccbp.in/default-question/practice/example',
                    'practice_type': 'mcq', 'verify_answer': True, 'require_answer_agreement': True,
                })
        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()['answer_verified'])
        self.assertTrue(response.json()['answer_agreement'])
        self.assertEqual(json.loads(response.json()['results'])[0]['answer'],
                         'Option D: [[3,-3,4],[2,8,-4],[-7,0,4]]')

    def test_matrix_addition_requires_matching_shapes(self):
        question = ('If A=[[1,2],[3,4]],B=[[4,3],[2,1]] Find A + B.\n'
                    'A. [[5,5],[5,5]]\nB. [[-3,-1],[1,3]]')
        self.assertEqual(solve_matrix_choice(question)['answer'], 'Option A: [[5,5],[5,5]]')
        self.assertIsNone(solve_matrix_choice(question.replace('B=[[4,3],[2,1]]', 'B=[[4,3,2],[2,1,0]]')))

    def test_matrix_addition_accepts_ccbp_period_before_find(self):
        question = ('If A=[[2,0,-3],[1,4,5],[-1,2,6]],B=[[3,-2,1],[0,1,-4],[5,-1,2]] .Find A + B.\n'
                    'A. [[5,-2,-2],[1,5,1],[4,1,8]]\n'
                    'B. [[-1,2,-4],[1,3,9],[-6,3,4]]\n'
                    'C. [[2,0,-3],[1,4,5],[-1,2,6]]')
        self.assertEqual(solve_matrix_choice(question)['answer'],
                         'Option A: [[5,-2,-2],[1,5,1],[4,1,8]]')
        self.assertIsNone(solve_matrix_choice(question.replace('.Find', '. Therefore, Find')))

    def test_matrix_option_ignores_trailing_zero_width_space_only(self):
        question = ('If A=[[4,-1,3],[2,5,0],[-2,1,6]],B=[[1,2,-1],[0,-3,4],[5,1,2]] Find A − B.\n'
                    'A. [[5,1,2],[2,2,4],[3,2,8]]\n'
                    'B. [[3,1,2],[2,-8,4],[-7,2,4]]\u200b\n'
                    'C. [[4,-1,3],[2,5,0],[-2,1,6]]\u200b\n'
                    'D. [[3,-3,4],[2,8,-4],[-7,0,4]]\u200b')
        self.assertEqual(solve_matrix_choice(question)['answer'],
                         'Option D: [[3,-3,4],[2,8,-4],[-7,0,4]]\u200b')
        self.assertIsNone(solve_matrix_choice(question.replace('3,-3,4', '3,-\u200b3,4')))

    def test_katex_unicode_and_latex_option_binding(self):
        question = (
            "What is the n-th term of a geometric progression?\n"
            "Question format: select one answer.\n"
            "A. T_n = a + (n - 1)d\n"
            "B. Tn = a × rn−1\n"
            "C. T_n = a / r^{n-1}\n"
            "D. T_n = a × r^{n+1}"
        )
        choices = displayed_single_choices(question)
        self.assertEqual(len(choices), 4)
        self.assertEqual(bind_displayed_choice(r"Option B: T_n = a \times r^{n-1}", choices, matrix_math=False), "B")
        self.assertEqual(bind_displayed_choice(r"T_n = a \cdot r^{n-1}", choices, matrix_math=False), "B")
        self.assertEqual(bind_displayed_choice("Tₙ = a × rⁿ⁻¹", choices, matrix_math=False), "B")
        self.assertIsNone(bind_displayed_choice(r"Option A: T_n = a \times r^{n-1}", choices, matrix_math=False))

    async def test_katex_cross_check_agrees_across_latex_and_unicode_variants(self):
        question = (
            "Find the n-th term of a GP.\n"
            "Question format: select one answer.\n"
            "A. T_n = a + (n - 1)d\n"
            "B. Tn = a × rn−1\n"
            "C. T_n = a / r^{n-1}"
        )
        primary = json.dumps([{"type": "mcq", "question": "Find the n-th term of a GP.", "answer": r"Option B: T_n = a \times r^{n-1}"}])
        messages = [{"role": "system", "content": "solve"}, {"role": "user", "content": question}]

        async def verifier(_msgs):
            return json.dumps({"readable": True, "answers": [{"id": 1, "answer": "Option B: Tₙ = a × rⁿ⁻¹"}]})

        checked = await cross_check_text_answers(
            messages, primary, verifier, question_text=question, require_agreement=True
        )
        parsed = json.loads(checked)
        self.assertEqual(parsed[0]["answer"], "Option B: Tn = a × rn−1")

    async def test_tie_breaker_resolves_disagreement_and_preserves_three_way_review_gate(self):
        question = (
            "What will this code print?\n"
            "import numpy as np\n"
            "u = np.array([9, 2, 6])\n"
            "print(u[-1] + u[0])\n"
            "Question format: select one answer.\n"
            "A. 11\n"
            "B. 15\n"
            "C. 8"
        )
        primary = json.dumps([{"type": "mcq", "question": "What will this code print?", "answer": "Option B: 15"}])
        messages = [{"role": "system", "content": "solve"}, {"role": "user", "content": question}]

        async def verifier_disagrees(_msgs):
            return json.dumps({"readable": True, "answers": [{"id": 1, "answer": "Option A: 11"}]})

        async def tie_breaker_agrees_b(_msgs):
            return json.dumps({"readable": True, "answers": [{"id": 1, "answer": "Option B: 15"}]})

        resolved = await cross_check_text_answers(
            messages,
            primary,
            verifier_disagrees,
            question_text=question,
            require_agreement=True,
            tie_breaker=tie_breaker_agrees_b,
        )
        self.assertEqual(json.loads(resolved)[0]["answer"], "Option B: 15")

        async def tie_breaker_three_way(_msgs):
            return json.dumps({"readable": True, "answers": [{"id": 1, "answer": "Option C: 8"}]})

        with self.assertRaises(VisionUnconfirmedError):
            await cross_check_text_answers(
                messages,
                primary,
                verifier_disagrees,
                question_text=question,
                require_agreement=True,
                tie_breaker=tie_breaker_three_way,
            )

    def test_solve_endpoint_wires_tie_breaker_when_two_models_configured(self):
        question = (
            "What will this code print?\n"
            "import numpy as np\n"
            "u = np.array([9, 2, 6])\n"
            "print(u[-1] + u[0])\n"
            "Question format: select one answer.\n"
            "A. 11\n"
            "B. 15\n"
            "C. 8"
        )
        responses = [
            json.dumps([{"type": "mcq", "question": "What will this code print?", "answer": "Option B: 15"}]),
            json.dumps({"readable": True, "answers": [{"id": 1, "answer": "Option A: 11"}]}),
            json.dumps({"readable": True, "answers": [{"id": 1, "answer": "Option B: 15"}]}),
        ]

        async def fake_try_groq(*_args, **_kwargs):
            return responses.pop(0)

        with patch.object(main, "_groq_clients", [MagicMock()]), \
                patch.object(main, "TEXT_MODELS", ["model-primary", "model-verifier", "model-tiebreaker"]), \
                patch.object(main, "try_groq", new=AsyncMock(side_effect=fake_try_groq)):
            main.clear_response_cache()
            with TestClient(main.app) as client:
                res = client.post(
                    "/solve",
                    json={
                        "text": question,
                        "url": "https://learning.ccbp.in/course?q=1",
                        "practice_type": "mcq",
                        "verify_answer": True,
                        "require_answer_agreement": True,
                    },
                )
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(json.loads(res.json()["results"])[0]["answer"], "Option B: 15")

    def test_matrix_choice_handles_ccbp_progress_header_context_prefix_and_trailing_submit(self):
        zw = "\u200b"
        minus = "\u2212"
        q1 = "If A=[[4,-1,3],[2,5,0],[-2,1,6]],B=[[1,2,-1],[0,-3,4],[5,1,2]] Find A - B."
        opts = "\n".join(
            f"{chr(65 + i)}. {o}"
            for i, o in enumerate([
                "[[3,-3,4],[2,8,4],[-7,0,4]]",
                "[[3,-3,4],[2,8,-4],[-7,2,4]]" + zw,
                "[[3,-3,-4],[2,8,-4],[-7,0,4]]" + zw,
                "[[3,-3,4],[2,8,-4],[-7,0,4]]" + zw,
            ])
        )
        fmt = "Question format: select one answer."
        expected_answer = "Option D: [[3,-3,4],[2,8,-4],[-7,0,4]]" + zw

        for label, payload in (
            ("bullet progress header", f"1 of 15 questions • 1 mark {q1}\n{fmt}\n{opts}"),
            ("reading context prefix", f"Reading context:\n\nAnswer only this question: {q1}\n{fmt}\n{opts}"),
            ("trailing submit", f"{q1}\n{fmt}\n{opts}\nSubmit"),
            ("no-bullet header", f"1 of 15 questions 1 mark {q1}\n{fmt}\n{opts}"),
            ("unicode minus", f"{q1.replace('A - B', f'A {minus} B')}\n{fmt}\n{opts}"),
        ):
            with self.subTest(label=label):
                solved = solve_matrix_choice(payload)
                self.assertIsNotNone(solved, f"Expected local matrix solve for {label}")
                self.assertEqual(solved["answer"], expected_answer)

    def test_matrix_choice_still_rejects_duplicate_and_inner_zwsp_cells(self):
        zw = "\u200b"
        q1 = "If A=[[4,-1,3],[2,5,0],[-2,1,6]],B=[[1,2,-1],[0,-3,4],[5,1,2]] Find A - B."
        fmt = "Question format: select one answer."

        duplicate_opts = (
            "A. [[3,-3,4],[2,8,-4],[-7,0,4]]\n"
            f"B. [[3,-3,4],[2,8,-4],[-7,0,4]]{zw}\n"
            "C. [[3,-3,-4],[2,8,-4],[-7,0,4]]\n"
            "D. [[3,-3,4],[2,8,4],[-7,0,4]]"
        )
        self.assertIsNone(solve_matrix_choice(f"{q1}\n{fmt}\n{duplicate_opts}"))

        inner_zwsp_opts = (
            "A. [[3,-3,4],[2,8,4],[-7,0,4]]\n"
            "B. [[3,-3,4],[2,8,-4],[-7,2,4]]\n"
            "C. [[3,-3,-4],[2,8,-4],[-7,0,4]]\n"
            f"D. [[3,-3,4],[2,8,-4],[-7,0{zw}1,4]]"
        )
        self.assertIsNone(solve_matrix_choice(f"{q1}\n{fmt}\n{inner_zwsp_opts}"))
