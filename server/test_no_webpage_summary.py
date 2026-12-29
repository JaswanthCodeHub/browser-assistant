"""General questions remain available without automatic webpage summaries."""

import json
import unittest
from unittest.mock import AsyncMock, patch

import main


class NoWebpageSummaryTests(unittest.TestCase):
    def test_general_prompts_only_request_question_answers(self):
        for prompt in (main.build_system_prompt('auto', allow_overview=True),
                       main.build_vision_system_prompt(allow_overview=True)):
            self.assertNotIn('"type": "overview"', prompt)
            self.assertNotIn('"type":"overview"', prompt)
            self.assertNotIn('summarize its full', prompt)
            self.assertIn('theory', prompt)

    def test_legacy_general_flag_cannot_accept_summary_results(self):
        summary = {'type': 'overview', 'title': 'Page', 'summary': 'Page summary'}
        question = {'type': 'theory', 'question': 'What is 2+2?', 'answer': '4'}
        for results in ([summary], [summary, question]):
            with self.assertRaises(ValueError):
                main.validate_code_results(json.dumps(results), 'python', allow_overview=True)
        result = main.validate_code_results(json.dumps([question]), 'python', allow_overview=True)
        self.assertEqual(json.loads(result), [question])
        self.assertFalse(main.has_usable_results(json.dumps([summary])))


class GeneralFallbackTests(unittest.IsolatedAsyncioTestCase):
    async def test_opted_in_ollama_answers_general_question_without_groq(self):
        answer = [{'type': 'theory', 'question': 'What is 2+2?', 'answer': '4'}]
        with patch.object(main, 'ENABLE_OLLAMA_FALLBACK', True), \
             patch.object(main, 'TEXT_MODELS', []), \
             patch.object(main, 'try_ollama', AsyncMock(return_value=json.dumps(answer))):
            result = await main.solve_questions(main.PageContent(
                text='[USER QUESTION]\nWhat is 2+2?', url='https://example.test',
                general_scan=True, allow_overview=True, practice_type='auto'))
        self.assertEqual(json.loads(result['results']), answer)
        self.assertTrue(result['provider'].startswith('ollama'))


if __name__ == '__main__':
    unittest.main()
