import asyncio
import json
import unittest
import tempfile
from pathlib import Path
from unittest.mock import AsyncMock, patch
import journal as journal_module
from fastapi import FastAPI, HTTPException
from journal import SECTIONS, JournalRequest, load_syllabus, register_journal, subject_key, validate_sections


def sample(n=80):
    return {k: ' '.join(['word'] * n) for k in SECTIONS}


class JournalTests(unittest.TestCase):
    def test_module_five_uses_backup_cloud_model_before_ollama(self):
        import main

        primary = AsyncMock(side_effect=[TimeoutError(), json.dumps(sample())])
        local = AsyncMock()
        app = FastAPI()
        register_journal(app, main.try_journal_cloud, local)
        endpoint = next(route.endpoint for route in app.routes if route.path == '/journal')
        with patch.object(main, 'try_groq', primary), patch.object(main, 'TEXT_MODELS', ['primary', 'backup']), \
                patch.object(main, '_groq_clients', [object()]), patch.object(main, '_groq_disabled_until', 0):
            result = asyncio.run(endpoint(JournalRequest(subject='Backend Development Fundamentals (CS210)', number=5)))
        self.assertEqual(result['section_word_counts'], dict.fromkeys(SECTIONS, 80))
        self.assertEqual([call.kwargs['model'] for call in primary.await_args_list], ['primary', 'backup'])
        self.assertTrue(primary.await_args_list[1].kwargs['structured'])
        local.assert_not_awaited()

    def test_syllabus_and_mapping(self):
        self.assertEqual(subject_key('Computer organization and Architecture (CS203)'), 'coa')
        self.assertEqual(subject_key('Advanced Data Structures'), 'ads')
        self.assertEqual(subject_key('Fundamentals of Artificial Intelligence (Year 2 Term 1)'), 'ai')
        self.assertEqual(subject_key('Fundamentals of AI'), 'ai')
        self.assertEqual(subject_key('Fundamentals of Artificial Intelligence ( AI201 )'), 'ai')
        self.assertEqual(subject_key('AI201'), 'ai')
        self.assertEqual(subject_key('Foundation of Data Science'), 'data_science')
        self.assertEqual(subject_key('Foundations of Data Science'), 'data_science')
        with self.assertRaises(HTTPException):
            subject_key('Advanced Data Structures (AI201)')
        for subject in load_syllabus().values():
            self.assertEqual(set(subject['modules']), {str(n) for n in range(1, 11)})
            self.assertTrue(all(len(v) > 50 for v in subject['modules'].values()))
        with self.assertRaises(HTTPException):
            subject_key('Unknown subject')
        with self.assertRaises(HTTPException):
            subject_key('Fundamentals of Aircraft Design')

    def test_ai_journal_uses_the_uploaded_module_including_its_lab(self):
        calls=[]
        async def cloud(messages,**kwargs):
            calls.append(json.loads(messages[1]['content']))
            return json.dumps(sample())
        async def local(*args,**kwargs):
            raise AssertionError('Fallback not needed')
        app=FastAPI()
        register_journal(app,cloud,local)
        endpoint=next(route.endpoint for route in app.routes if route.path=='/journal')
        response=asyncio.run(endpoint(JournalRequest(subject='Fundamentals of Artificial Intelligence',number=8)))
        self.assertEqual(response['module'],8)
        self.assertIn('Uncertainty in AI',calls[0]['module_syllabus'])
        self.assertIn('Bayesian Networks',calls[0]['module_syllabus'])
        self.assertIn('Clinical Decision Support Agent',calls[0]['module_syllabus'])
        self.assertEqual(len(calls[0]['complete_syllabus']),10)
        self.assertNotIn('State Space Planning',calls[0]['module_syllabus'])

    def test_data_science_journal_uses_the_requested_module_and_lab(self):
        calls = []

        async def generate(messages, **_kwargs):
            calls.append(json.loads(messages[1]['content']))
            return json.dumps(sample())

        app = FastAPI()
        register_journal(app, generate, generate)
        endpoint = next(route.endpoint for route in app.routes if route.path == '/journal')
        response = asyncio.run(endpoint(JournalRequest(subject='Foundation of Data Science', number=4)))
        self.assertEqual(response['module'], 4)
        self.assertIn('PCA', calls[0]['module_syllabus'])
        self.assertIn('melting and cleaning', calls[0]['module_syllabus'])
        self.assertEqual(len(calls[0]['complete_syllabus']), 10)

    def test_syllabus_and_alias_updates_are_loaded_without_restarting_the_registered_app(self):
        calls=[]
        async def cloud(messages,**kwargs):
            calls.append(json.loads(messages[1]['content']))
            return json.dumps(sample())
        async def local(*args,**kwargs):
            raise AssertionError('Fallback not needed')
        app=FastAPI()
        register_journal(app,cloud,local)
        endpoint=next(route.endpoint for route in app.routes if route.path=='/journal')
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)/'syllabus.json'
            catalog={'ai':load_syllabus()['ai']}
            catalog['ai']['modules']['1']='Initial AI module topics.'
            path.write_text(json.dumps(catalog),encoding='utf-8')
            with patch.object(journal_module,'SYLLABUS_PATH',path):
                asyncio.run(endpoint(JournalRequest(subject='AI201',number=1)))
                catalog['ai']['modules']['1']='Updated AI module topics read from disk.'
                catalog['ai']['codes'].append('FAI201')
                path.write_text(json.dumps(catalog),encoding='utf-8')
                asyncio.run(endpoint(JournalRequest(subject='FAI201',number=1)))
        self.assertEqual(calls[0]['module_syllabus'],'Initial AI module topics.')
        self.assertEqual(calls[1]['module_syllabus'],'Updated AI module topics read from disk.')

    def test_unreadable_syllabus_stops_before_ai_generation(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(journal_module,'SYLLABUS_PATH',Path(folder)/'missing.json'):
            with self.assertRaises(HTTPException) as error:
                subject_key('AI201')
        self.assertEqual(error.exception.status_code,503)

    def test_boundaries(self):
        self.assertEqual(validate_sections(sample())[1], 400)
        for size in (70, 75, 79, 81):
            with self.assertRaises(ValueError):
                validate_sections(sample(size))
        unbalanced=sample()
        unbalanced['experience']=' '.join(['word'] * 79)
        unbalanced['conclusion']=' '.join(['word'] * 81)
        with self.assertRaises(ValueError):
            validate_sections(unbalanced)

    def test_generation_retries_and_uses_requested_module(self):
        calls = []
        master_prompt = journal_module.PROMPT_PATH.read_text(encoding='utf-8-sig')
        async def cloud(messages, **kwargs):
            self.assertTrue(messages[0]['content'].startswith(master_prompt))
            self.assertNotIn('aim for 375',messages[0]['content'])
            calls.append(json.loads(messages[1]['content']))
            return json.dumps(sample(20 if len(calls) == 1 else 80))
        async def local(*args, **kwargs):
            raise AssertionError('Fallback not needed')
        app = FastAPI()
        register_journal(app, cloud, local)
        endpoint = next(r.endpoint for r in app.routes if r.path == '/journal')
        response = asyncio.run(endpoint(JournalRequest(subject='Advanced Data Structures', number=2)))
        self.assertEqual(response['word_count'],400)
        self.assertEqual(set(response['section_word_counts'].values()),{80})
        self.assertEqual(len(calls),2)
        self.assertIn('Linked List Basics',calls[0]['module_syllabus'])
        self.assertNotIn('Kadane',calls[0]['module_syllabus'])
        self.assertEqual(len(calls[0]['complete_syllabus']),10)

    def test_journal_cloud_recovers_from_groq_400_json_validate_failed_and_uses_low_effort(self):
        import main
        from types import SimpleNamespace

        calls = []
        class BadJsonError(Exception):
            status_code = 400
            body = {'error': {'code': 'json_validate_failed', 'message': 'max completion tokens reached before generating a valid document'}}

        def create(**kwargs):
            calls.append(kwargs)
            if len(calls) == 1:
                raise BadJsonError('Error code: 400 - json_validate_failed')
            return SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop', message=SimpleNamespace(content=json.dumps(sample())))])

        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        with patch.object(main, '_groq_clients', [client]), patch.object(main, '_groq_key_cooldowns', {}), \
                patch.object(main, 'TEXT_MODELS', ['openai/gpt-oss-120b']), patch.object(main, '_groq_disabled_until', 0):
            raw = asyncio.run(main.try_journal_cloud([{'role': 'system', 'content': 'json'}, {'role': 'user', 'content': 'go'}]))
        self.assertEqual(validate_sections(json.loads(raw))[1], 400)
        self.assertEqual(calls[0]['reasoning_effort'], 'low')
        self.assertGreaterEqual(calls[0]['max_completion_tokens'], 8192)
        self.assertEqual(calls[1]['max_completion_tokens'], main.GROQ_RETRY_TOKEN_LIMIT)

    def test_final_attempt_normalizes_minor_section_word_drift_without_502(self):
        near = sample(78)
        calls = 0

        async def cloud(_messages, **_kwargs):
            nonlocal calls
            calls += 1
            return json.dumps(near)

        app = FastAPI()
        register_journal(app, cloud, None)
        endpoint = next(r.endpoint for r in app.routes if r.path == '/journal')
        res = asyncio.run(endpoint(JournalRequest(subject='Backend Development Fundamentals', number=1)))
        self.assertEqual(calls, 4)
        self.assertEqual(res['word_count'], 400)
        self.assertEqual(set(res['section_word_counts'].values()), {80})


if __name__ == '__main__':
    unittest.main()
