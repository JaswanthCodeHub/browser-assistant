import json
import unittest
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
import main
from vision_images import pseudocode_reasoning_guidance, cross_check_multiple_choice, VisionUnconfirmedError


QUESTION = '''What is the time complexity of deleting a node in a BST in worst case?
Complete code snippets:
deletionBST(root, target) {
  if (!root) return null
  if (target < root->data) root->left = deletionBST(root->left, target)
  else if (target > root->data) root->right = deletionBST(root->right, target)
  else { /* remaining replacement branch supplied by the fixture */ }
  return root
}
Question format: select one answer.
A. O(log N)
B. O(H)
C. O(1)
D. O(N)'''


class PseudocodeGuidanceTests(unittest.IsolatedAsyncioTestCase):
    def test_guidance_distinguishes_parameters_and_requires_actual_replacement(self):
        self.assertEqual(pseudocode_reasoning_guidance('What is the capital of France?'), '')
        checks = pseudocode_reasoning_guidance(QUESTION)
        self.assertIn('node count N and height H distinct', checks)
        self.assertIn('without a balancing guarantee', checks)
        self.assertIn('generally O(H); specialize to O(N) only when worst case', checks)
        self.assertIn('Never assume successor or predecessor', checks)
        self.assertIn('do not select every looser upper bound', checks)

    async def test_disagreeing_height_and_node_count_answers_are_not_selected(self):
        responses = [json.dumps([{'type': 'mcq', 'answer': 'Option B: O(H)'}]),
                     json.dumps({'readable': True, 'answers': [{'id': 1, 'answer': 'Option D: O(N)'}]})]
        with patch.object(main, 'try_groq', new=AsyncMock(side_effect=responses)) as groq, \
             patch.object(main, 'TEXT_MODELS', ['solver', 'checker']), patch.object(main, '_groq_disabled_until', 0):
            with self.assertRaises(HTTPException) as error:
                await main.solve_questions(main.PageContent(text=QUESTION, url='https://example.test/practice', practice_type='mcq',
                    verify_answer=True, require_answer_agreement=True))
            self.assertEqual(error.exception.status_code, 422)
            self.assertEqual(error.exception.detail['code'], 'answer_unconfirmed')
            self.assertEqual([call.kwargs['model'] for call in groq.await_args_list], ['solver', 'checker'])
            for call in groq.await_args_list:
                self.assertIn('PSEUDOCODE QUESTION CHECKS', call.args[0][0]['content'])
                self.assertIn(QUESTION, call.args[0][1]['content'])

    async def test_full_input_and_bottom_branch_reach_primary_and_independent_checker(self):
        text = '''In the pseudo-code, what is the level order after deleting node 15?
root = 10 5 15 3 7 13 17 null null null null 11 14
Complete code snippets:
deletionBST(root, target) {
  // full model includes the bottom branch rather than just visible rows
  replacement = maximum(root->left)
  root->data = replacement->data
  root->left = deletionBST(root->left, replacement->data)
  return root
}
Question format: select one answer.
A. 10 5 17 3 7 13 11 14
B. 10 5 14 3 7 13 17 11'''
        expected = 'Option B: 10 5 14 3 7 13 17 11'
        responses = [json.dumps([{'type': 'mcq', 'answer': expected}]),
                     json.dumps({'readable': True, 'answers': [{'id': 1, 'answer': expected}]})]
        with patch.object(main, 'try_groq', new=AsyncMock(side_effect=responses)) as groq, \
             patch.object(main, 'TEXT_MODELS', ['solver', 'checker']), patch.object(main, '_groq_disabled_until', 0):
            result = await main.solve_questions(main.PageContent(text=text, url='https://example.test/practice', practice_type='mcq',
                verify_answer=True, require_answer_agreement=True))
            self.assertTrue(result['answer_agreement'])
            self.assertEqual(json.loads(result['results'])[0]['answer'], expected)
            for call in groq.await_args_list:
                self.assertIn(text, call.args[0][1]['content'])
                self.assertIn('Never assume successor or predecessor', call.args[0][0]['content'])

    async def test_checkbox_verifier_receives_complexity_scope_instructions(self):
        text = 'Given the pseudo-code, what is the space complexity of recursive deletion in a BST?'
        complete = AsyncMock(return_value=json.dumps({'readable': True, 'options': [
            {'letter': 'A', 'correct': False}, {'letter': 'B', 'correct': True}]}))
        result = await cross_check_multiple_choice([{'role': 'system', 'content': 'Solve'},
            {'role': 'user', 'content': text}], json.dumps([{'type': 'mcq', 'answer': 'Option B: O(H)'}]),
            complete, {'A': 'O(N)', 'B': 'O(H)'})
        self.assertEqual(json.loads(result)[0]['answer'], 'Option B: O(H)')
        instruction = complete.await_args.args[0][0]['content']
        self.assertIn('count simultaneously active call frames', instruction)
        self.assertIn('do not select every looser upper bound', instruction)

    async def test_checkbox_code_disagreement_cannot_be_overruled_by_repeating_one_checker(self):
        text = 'Given the pseudo-code, what is the space complexity of recursive deletion in a BST?'
        different = json.dumps({'readable': True, 'options': [
            {'letter': 'A', 'correct': True}, {'letter': 'B', 'correct': False}]})
        complete = AsyncMock(return_value=different)
        with self.assertRaises(VisionUnconfirmedError):
            await cross_check_multiple_choice([{'role': 'system', 'content': 'Solve'},
                {'role': 'user', 'content': text}], json.dumps([{'type': 'mcq', 'answer': 'Option B: O(H)'}]),
                complete, {'A': 'O(N)', 'B': 'O(H)'})
        self.assertEqual(complete.await_count, 1)

    async def test_code_checkbox_without_independent_text_model_is_held_for_review(self):
        text = ('What is the space complexity of recursive deletion in a BST?\n'
                'Complete code snippets:\nf(root) { return f(root->left); }\n'
                'Question format: select all that apply.\nA. O(N)\nB. O(H)')
        provider = AsyncMock(return_value=json.dumps([{'type': 'mcq', 'answer': 'Option B: O(H)'}]))
        with patch.object(main, 'try_groq', provider), patch.object(main, 'TEXT_MODELS', ['only-model']), \
             patch.object(main, '_groq_disabled_until', 0):
            with self.assertRaises(HTTPException) as error:
                await main.solve_questions(main.PageContent(text=text, url='https://example.test/practice',
                    practice_type='mcq', verify_answer=True, require_answer_agreement=True))
            self.assertEqual(error.exception.status_code, 422)
            self.assertEqual(error.exception.detail['code'], 'answer_unconfirmed')
            self.assertEqual(provider.await_count, 1)


if __name__ == '__main__':
    unittest.main()
