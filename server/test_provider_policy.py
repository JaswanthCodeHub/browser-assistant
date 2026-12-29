import unittest
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI

import main
from journal import JournalRequest, register_journal


class ProviderPolicyTests(unittest.IsolatedAsyncioTestCase):
    async def test_journal_without_local_provider_reports_groq_failure(self):
        app = FastAPI()
        register_journal(app, AsyncMock(side_effect=RuntimeError('Groq unavailable')), None)
        endpoint = next(route.endpoint for route in app.routes if route.path == '/journal')
        with self.assertRaises(main.HTTPException) as caught:
            await endpoint(JournalRequest(subject='Advanced Data Structures', number=1))
        self.assertEqual(caught.exception.status_code, 503)
        self.assertIn('Groq', caught.exception.detail)

    async def test_groq_outage_does_not_call_local_generation_by_default(self):
        with patch.object(main, 'ENABLE_OLLAMA_FALLBACK', False), \
             patch.object(main.gemini_client, 'is_configured', return_value=False), \
             patch.object(main, 'TEXT_MODELS', ['primary']), \
             patch.object(main, 'try_groq', AsyncMock(side_effect=RuntimeError('Groq unavailable'))), \
             patch.object(main, 'try_ollama', AsyncMock()) as local:
            with self.assertRaises(main.HTTPException) as caught:
                await main.solve_questions(main.PageContent(
                    text='Explain the answer to this question', url='https://example.test',
                    practice_type='mcq'))
        self.assertEqual(caught.exception.status_code, 502)
        local.assert_not_awaited()

    async def test_groq_outage_does_not_call_local_reviewer_by_default(self):
        with patch.object(main, 'ENABLE_OLLAMA_FALLBACK', False), \
             patch.object(main.gemini_client, 'is_configured', return_value=False), \
             patch.object(main, 'TEXT_MODELS', ['primary']), \
             patch.object(main, 'try_groq', AsyncMock(side_effect=RuntimeError('Groq unavailable'))), \
             patch.object(main, 'try_ollama', AsyncMock()) as local:
            with self.assertRaises(RuntimeError):
                await main.try_independent_code_review([], exclude_model='primary')
        local.assert_not_awaited()
