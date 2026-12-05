import json
from copy import deepcopy
import unittest
from unittest.mock import AsyncMock

from vision_images import cross_check_visual_answers, VisionUnconfirmedError


QUESTION = ('A stream is explicitly paused. What happens to unread buffered data?\n'
            'Question format: select one answer.\nA. It is discarded\nB. It stays buffered')
PRIMARY = json.dumps([{'type': 'mcq', 'question': 'Stream question', 'answer': 'Option A: It is discarded',
                       'reasoning': 'PRIMARY REASONING MUST NOT LEAK'}])
MESSAGES = [{'role': 'system', 'content': 'Initial instruction'}, {'role': 'user', 'content': [
    {'type': 'text', 'text': QUESTION}, {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,fixture'}}]}]


def verdict(answer='Option B: It stays buffered', *, explicit=True):
    value = {'readable': True, 'answers': [{'id': 1, 'answer': answer, 'reasoning': 'The explicitly paused state retains unread data.'}]}
    if explicit:
        value['unambiguous'] = True
    return json.dumps(value)


class VisualClarificationTests(unittest.IsolatedAsyncioTestCase):
    async def solve(self, checker, text=QUESTION):
        messages = deepcopy(MESSAGES)
        messages[1]['content'][0]['text'] = text
        return await cross_check_visual_answers(messages, PRIMARY, 'fixture', checker,
            require_agreement=True, question_text=text)

    async def test_disagreement_recovers_only_after_two_reasoned_blind_checks(self):
        checker = AsyncMock(side_effect=[verdict(explicit=False), verdict(), verdict()])
        result = json.loads(await self.solve(checker))[0]
        self.assertEqual(result['answer'], 'Option B: It stays buffered')
        self.assertIn('explicitly paused', result['reasoning'])
        self.assertEqual(checker.await_count, 3)
        for call in checker.await_args_list[1:]:
            sent = call.args[0]
            self.assertEqual(sent[1], MESSAGES[1])
            self.assertNotIn('PRIMARY REASONING MUST NOT LEAK', str(sent))
            self.assertNotIn('explicitly paused state retains', str(sent))
            self.assertIn('unstated conditions', sent[0]['content'])

    async def test_ordinary_agreement_has_no_extra_calls(self):
        checker = AsyncMock(return_value=verdict('Option A: It is discarded', explicit=False))
        result = json.loads(await self.solve(checker))[0]
        self.assertEqual(result['answer'], 'Option A: It is discarded')
        self.assertEqual(checker.await_count, 1)

    async def test_real_ambiguity_stops_without_running_confirmation(self):
        question = ('What happens if you do not handle the data event in a readable stream?\n'
            'Question format: select one answer.\nA. It is discarded\nB. It stays buffered')
        checker = AsyncMock(side_effect=[verdict(explicit=False),
            json.dumps({'readable': True, 'unambiguous': False, 'answers': []})])
        with self.assertRaisesRegex(VisionUnconfirmedError, 'question is ambiguous'):
            await self.solve(checker, question)
        self.assertEqual(checker.await_count, 2)
        self.assertEqual(checker.await_args_list[1].args[0][1]['content'][0]['text'], question)

    async def test_repeating_an_option_without_explicit_ambiguity_review_is_insufficient(self):
        checker = AsyncMock(return_value=verdict(explicit=False))
        with self.assertRaisesRegex(VisionUnconfirmedError, 'review was incomplete'):
            await self.solve(checker)
        self.assertEqual(checker.await_count, 2)

    async def test_final_disagreement_does_not_retry_into_majority_acceptance(self):
        checker = AsyncMock(side_effect=[verdict(explicit=False), verdict(), verdict('Option A: It is discarded')])
        with self.assertRaisesRegex(VisionUnconfirmedError, 'still disagreed'):
            await self.solve(checker)
        self.assertEqual(checker.await_count, 3)

    async def test_incomplete_unreadable_or_conflicting_reviews_do_not_verify(self):
        invalid = ['not JSON',
            json.dumps({'readable': False, 'unambiguous': False, 'answers': []}),
            verdict('Option A: It stays buffered'),
            verdict().replace('"unambiguous": true', '"unambiguous": "true"'),
            verdict().replace('The explicitly paused state retains unread data.', '')]
        for bad in invalid:
            with self.subTest(bad=bad):
                checker = AsyncMock(side_effect=[verdict(explicit=False), bad])
                with self.assertRaises(VisionUnconfirmedError):
                    await self.solve(checker)
                self.assertEqual(checker.await_count, 2)

    async def test_final_confirmation_must_also_rule_out_ambiguity(self):
        checker = AsyncMock(side_effect=[verdict(explicit=False), verdict(),
            json.dumps({'readable': True, 'unambiguous': False, 'answers': []})])
        with self.assertRaisesRegex(VisionUnconfirmedError, 'question is ambiguous'):
            await self.solve(checker)
        self.assertEqual(checker.await_count, 3)
