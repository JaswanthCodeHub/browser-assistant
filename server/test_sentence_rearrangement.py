import json
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

from fastapi import HTTPException
import main
from vision_images import (
    sentence_rearrangement_question, sentence_rearrangement_value, free_response_question,
    cross_check_text_answers, cross_check_visual_answers, VisionUnconfirmedError,
)


FRAGMENTS = 'available / or / are / either / teachers / the / the / principal'
TEXT = ('Instruction: Rearrange the jumbled sentence.\n' + FRAGMENTS
        + '\nQuestion format: Sentence rearrangement.\nReturn only the complete sentence.')
ANSWER = 'Either the principal or the teachers are available.'


def primary(answer=ANSWER):
    return json.dumps([{'type': 'mcq', 'question': 'Rearrange the jumbled sentence.', 'answer': answer}])


def check(answer):
    return json.dumps({'readable': True, 'answers': [{'id': 1, 'answer': answer}]})


def provider_response(raw):
    return SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop', message=SimpleNamespace(content=raw))])


class SentenceRearrangementTests(unittest.IsolatedAsyncioTestCase):
    def test_marker_and_legacy_flat_prompt_retain_every_fragment(self):
        expected = tuple(FRAGMENTS.split(' / '))
        self.assertEqual(sentence_rearrangement_question(TEXT), expected)
        legacy = 'Instruction: Rearrange the jumbled sentence.' + FRAGMENTS + '\nFree response: return only the exact value.'
        self.assertEqual(sentence_rearrangement_question(legacy), expected)
        self.assertTrue(free_response_question(TEXT))
        self.assertEqual(expected.count('the'), 2)
        choices = TEXT.split('\nQuestion format:')[0] + '\nQuestion format: select one answer.\nA. Sentence'
        self.assertIsNone(sentence_rearrangement_question(choices))

    def test_value_requires_original_words_duplicates_and_whole_fragments(self):
        fragments = sentence_rearrangement_question(TEXT)
        expected = 'either the principal or the teachers are available'
        for answer in (ANSWER, ANSWER[:-1], ANSWER[0].lower() + ANSWER[1:]):
            self.assertEqual(sentence_rearrangement_value(answer, fragments), expected)
        for answer in ('Either principal or the teachers are available.',
                       'Either the principal or the teachers is available.',
                       'Either the principal or the teachers are very available.',
                       'Option A: ' + ANSWER,
                       ANSWER.replace('teachers', 'Teachers')):
            self.assertIsNone(sentence_rearrangement_value(answer, fragments), answer)
        phrase_fragments = ('the principal', 'or', 'either', 'the teachers', 'are available')
        self.assertIsNotNone(sentence_rearrangement_value(ANSWER, phrase_fragments))
        self.assertIsNone(sentence_rearrangement_value('Either the teachers or the available principal are.', phrase_fragments))

    async def test_text_agrees_across_initial_case_and_terminal_punctuation_only(self):
        complete = AsyncMock(return_value=check(ANSWER[0].lower() + ANSWER[1:-1]))
        result = await cross_check_text_answers([{'role': 'system', 'content': 'Solve'}, {'role': 'user', 'content': TEXT}],
            primary(), complete, question_text=TEXT, require_agreement=True)
        self.assertEqual(json.loads(result)[0]['answer'], ANSWER)
        self.assertIn('TYPED SENTENCE REARRANGEMENT', complete.await_args.args[0][0]['content'])
        self.assertNotIn(ANSWER, str(complete.await_args.args[0]))

    async def test_text_disagreement_does_not_replace_primary_with_repeated_other_order(self):
        other = 'Either the teachers or the principal are available.'
        complete = AsyncMock(return_value=check(other))
        with self.assertRaises(VisionUnconfirmedError):
            await cross_check_text_answers([{'role': 'system', 'content': 'Solve'}, {'role': 'user', 'content': TEXT}],
                primary(), complete, question_text=TEXT, require_agreement=True)
        self.assertEqual(complete.await_count, 1)

    async def test_invalid_primary_is_rejected_even_if_a_checker_would_repeat_it(self):
        complete = AsyncMock(return_value=check('Either principal or the teachers are available.'))
        with self.assertRaises(VisionUnconfirmedError):
            await cross_check_visual_answers([{'role': 'user', 'content': TEXT}],
                primary('Either principal or the teachers are available.'), 'vision', complete,
                question_text=TEXT, require_agreement=True)
        complete.assert_not_awaited()

    async def test_text_route_uses_independent_model_and_typed_sentence_instructions(self):
        provider = AsyncMock(side_effect=[primary(), check(ANSWER[:-1])])
        with patch.object(main, 'try_groq', provider), patch.object(main, 'TEXT_MODELS', ['solver', 'checker']), \
             patch.object(main, '_groq_disabled_until', 0):
            result = await main.solve_questions(main.PageContent(text=TEXT, url='https://example.test',
                practice_type='mcq', verify_answer=True, require_answer_agreement=True))
        self.assertTrue(result['answer_agreement'])
        self.assertEqual(json.loads(result['results'])[0]['answer'], ANSWER)
        self.assertEqual([call.kwargs['model'] for call in provider.await_args_list], ['solver', 'checker'])
        for call in provider.await_args_list:
            self.assertIn(TEXT, call.args[0][1]['content'])
            self.assertIn('TYPED SENTENCE REARRANGEMENT', call.args[0][0]['content'])

    async def test_sentence_text_cannot_bypass_verification_with_default_flags(self):
        provider = AsyncMock(side_effect=[primary(), check(ANSWER[:-1])])
        with patch.object(main, 'try_groq', provider), patch.object(main, 'TEXT_MODELS', ['solver', 'checker']), \
             patch.object(main, '_groq_disabled_until', 0), patch.object(main, 'FAST_SCAN_MODE', True):
            result = await main.solve_questions(main.PageContent(text=TEXT, url='https://example.test', practice_type='mcq'))
        self.assertTrue(result['answer_verified'])
        self.assertTrue(result['answer_agreement'])
        self.assertEqual(provider.await_count, 2)

    async def test_vision_route_agrees_without_requiring_nonexistent_options(self):
        create = Mock(side_effect=[provider_response(primary()), provider_response(check(ANSWER[0].lower() + ANSWER[1:-1]))])
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        with patch.object(main, '_groq_clients', [client]), patch.object(main, 'VISION_MODELS', ['test-vision']), \
             patch.object(main, '_vision_key_cooldowns', {}), patch.object(main, '_groq_key_index', 0), \
             patch.object(main, 'compress_image_base64', return_value='sentence-image'):
            result = await main.solve_vision(main.VisionContent(image='sentence-image', url='https://example.test',
                text=TEXT, practice_type='mcq', verify_answer=True, require_answer_agreement=True))
        self.assertTrue(result['answer_agreement'])
        self.assertEqual(json.loads(result['results'])[0]['answer'], ANSWER)
        self.assertEqual(create.call_count, 2)
        for call in create.call_args_list:
            self.assertIn('TYPED SENTENCE REARRANGEMENT', call.kwargs['messages'][0]['content'])
            self.assertNotIn('Use this ordered option list', str(call.kwargs['messages']))
        self.assertNotIn(ANSWER, str(create.call_args_list[1].kwargs['messages']))

    async def test_vision_disagreement_explains_sentence_evidence_not_options(self):
        create = Mock(side_effect=[provider_response(primary()),
                                  provider_response(check('Either the teachers or the principal are available.'))])
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        with patch.object(main, '_groq_clients', [client]), patch.object(main, 'VISION_MODELS', ['test-vision']), \
             patch.object(main, '_vision_key_cooldowns', {}), patch.object(main, '_groq_key_index', 0), \
             patch.object(main, 'compress_image_base64', return_value='sentence-image'):
            with self.assertRaises(HTTPException) as error:
                await main.solve_vision(main.VisionContent(image='sentence-image', url='https://example.test',
                    text=TEXT, practice_type='mcq', verify_answer=True, require_answer_agreement=True))
        self.assertEqual(error.exception.detail['code'], 'vision_unconfirmed')
        self.assertIn('sentence order', error.exception.detail['message'])
        self.assertNotIn('option', error.exception.detail['message'])


if __name__ == '__main__':
    unittest.main()
