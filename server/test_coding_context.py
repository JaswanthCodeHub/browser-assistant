import base64
import json
import unittest
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from PIL import Image
from pydantic import ValidationError
from fastapi.testclient import TestClient
import main
from coding_context import CodingContext, normalize_language, apply_context


def context(**changes):
    values = dict(request_id='scan-one',context_fingerprint='fingerprint-one',page_url='https://fixture.test/problem',
                  problem_title='Independent fixture',problem_text='Return the square of n using the supplied interface.',
                  language='java',language_label='Java 21',language_source='selected',confidence='certain',
                  editor_language='java',starter_code='class MathBox { public int square(int n) { return 0; } }',
                  existing_code='class MathBox { public int square(int n) { return 0; } }',
                  answer_format='class_method',editor_kind='monaco',extraction_complete=True)
    return CodingContext(**(values | changes))


def answer(language='java',code='class MathBox { public int square(int n) { return n * n; } }'):
    return json.dumps([dict(type='code',language=language,code=code,approach='Multiply.',time_complexity='O(1)',space_complexity='O(1)')])


class ContextTests(unittest.TestCase):
    def test_http_schema_and_roundtrip_keep_the_same_contract(self):
        ctx=context()
        result={'results':answer(),'language':'java','provider':'fixture','code_reviewed':True}
        with patch.object(main,'_solve_questions_impl',AsyncMock(return_value=result)) as solve:
            client=TestClient(main.app,base_url='http://127.0.0.1')
            payload={'text':ctx.problem_text,'url':ctx.page_url,'coding_context':ctx.model_dump()}
            response=client.post('/solve',json=payload)
            self.assertEqual(response.status_code,200,response.text)
            self.assertEqual(response.json()['request_id'],ctx.request_id)
            self.assertEqual(solve.await_args.args[0].starter_code,ctx.starter_code)
            response=client.post('/solve',json=payload | {'coding_context':ctx.model_dump() | {'language':'unsupported'}})
            self.assertEqual(response.status_code,422)
            response=client.post('/solve-vision',json={'image':'fixture',**payload,'coding_context':ctx.model_dump() | {'existing_code':'x'*60001}})
            self.assertEqual(response.status_code,422)

    def test_aliases_versions_dialects_and_validation(self):
        for label,expected in [('C++17','cpp'),('Java 21','java'),('python3','python'),('TypeScript 5','typescript'),('PostgreSQL 16','sql'),('MySQL 8','sql'),('T-SQL','sql')]:
            self.assertEqual(normalize_language(label),expected)
        for changes in [dict(language='unknown'),dict(language_label='Python 3'),dict(extraction_complete=False),dict(confidence='inferred',language_source='selected',editor_language='cpp')]:
            with self.assertRaises(ValidationError): context(**changes)
        with self.assertRaises(ValidationError): context(existing_code='x'*60001)

    def test_page_language_and_source_must_agree(self):
        for changes in [dict(url='https://other.test'),dict(language='cpp'),dict(starter_code='different')]:
            content = main.PageContent(text='problem',url='https://fixture.test/problem',coding_context=context())
            for key,value in changes.items(): setattr(content,key,value)
            with self.assertRaises(ValueError): apply_context(content)

    def test_signature_and_metadata_mismatch_are_not_relabelled(self):
        ctx = context()
        for generated in [answer('python','print(1)'),answer(code='class MathBox { public int square(long n) { return 0; } }')]:
            with self.assertRaises(ValueError):
                main.validate_code_results(generated,'java',True,ctx.starter_code,coding_context=ctx)
        cpp = context(language='cpp',language_label='C++17',editor_language='cpp',starter_code='int count(int n) {}',existing_code='int count(int n) {}',answer_format='function')
        with self.assertRaises(ValueError):
            main.validate_code_results(answer('cpp','int count(int other) { return other; }'),'cpp',True,cpp.starter_code,coding_context=cpp)

    def test_explicit_translation_keeps_source_but_not_wrong_language_ast(self):
        ctx=context(language='python',language_label='Python 3.12',language_source='explicit')
        content=main.PageContent(text=ctx.problem_text,url=ctx.page_url,coding_context=ctx)
        apply_context(content)
        self.assertIsNone(content.starter_code)
        self.assertIn('class MathBox',main.context_instructions(ctx))

    def test_decorators_typescript_and_go_interfaces_and_no_python_driver(self):
        from code_contract import validate_starter_interface
        starter='class Box:\n    @staticmethod\n    def square(n: int) -> int:\n        pass\n'
        with self.assertRaises(ValueError):
            validate_starter_interface(starter.replace('    @staticmethod\n',''),starter,'python')
        for language,source,changed in [
            ('typescript','function score(n: number): number { return n; }','function score(n: string): number { return 0; }'),
            ('go','package fixture\nfunc Score(n int) int { return n }','package fixture\nfunc Score(n string) int { return 0 }'),
            ('rust','fn score(n: i32) -> i32 { n }','fn score(n: i64) -> i32 { 0 }')]:
            validate_starter_interface(source,source,language)
            with self.assertRaises(ValueError): validate_starter_interface(changed,source,language)
        ctx=context(language='python',language_label='Python 3.12',editor_language='python',starter_code=starter,existing_code=starter)
        with self.assertRaises(ValueError):
            main.validate_code_results(answer('python',starter.replace('pass','return n*n')+'\nprint(Box.square(int(input())))'),'python',True,starter,coding_context=ctx)


class PipelineTests(unittest.IsolatedAsyncioTestCase):
    async def test_cloud_failure_local_fallback_preserves_contract_and_provenance(self):
        ctx=context()
        local=AsyncMock(return_value=answer())
        with patch.object(main,'ENABLE_OLLAMA_FALLBACK',True),patch.object(main.gemini_client,'is_configured',return_value=False),patch.object(main,'TEXT_MODELS',['unavailable']),patch.object(main,'try_groq',AsyncMock(side_effect=RuntimeError('offline'))),patch.object(main,'try_ollama',local),patch.object(main,'FAST_CODE_MODE',True),patch.object(main,'STRICT_REPAIR_REVIEW',False):
            result=await main.solve_questions(main.PageContent(text=ctx.problem_text,url=ctx.page_url,coding_context=ctx))
        self.assertEqual(result['request_id'],ctx.request_id)
        self.assertEqual(result['context_fingerprint'],ctx.context_fingerprint)
        self.assertEqual(json.loads(result['results'])[0]['language_label'],'Java 21')
        prompt=json.dumps(local.await_args.args[0])
        for required in ['Java 21','MathBox','square(int n)','class_method','scan-one']:
            self.assertIn(required,prompt)

    async def test_single_bounded_correction_uses_original_context(self):
        ctx=context()
        generator=AsyncMock(side_effect=[answer('python','print(1)'),answer()])
        messages=[dict(role='system',content=main.context_instructions(ctx))]
        result=await main.generate_validated_result(generator,messages,'java',True,review_code=False,starter_code=ctx.starter_code,coding_context=ctx)
        self.assertEqual(generator.await_count,2)
        self.assertEqual(json.loads(result)[0]['language'],'java')
        generator=AsyncMock(return_value=answer('python','print(1)'))
        with self.assertRaises(ValueError):
            await main.generate_validated_result(generator,messages,'java',True,review_code=False,starter_code=ctx.starter_code,coding_context=ctx)
        self.assertEqual(generator.await_count,2)

    async def test_no_language_does_not_call_provider_or_default_to_python(self):
        provider=AsyncMock()
        with patch.object(main,'try_groq',provider):
            with self.assertRaises(main.HTTPException) as caught:
                await main.solve_questions(main.PageContent(text='Return the square of n.',url='https://fixture.test',practice_type='code'))
        self.assertEqual(caught.exception.detail['code'],'coding_language_required')
        provider.assert_not_awaited()

    async def test_auto_response_cannot_display_code_in_a_default_language(self):
        with patch.object(main,'_solve_questions_impl',AsyncMock(return_value={'results':answer('python','print(1)')})):
            with self.assertRaises(main.HTTPException) as caught:
                await main.solve_questions(main.PageContent(text='Given n, compute its square.',url='https://fixture.test'))
        self.assertEqual(caught.exception.detail['code'],'coding_language_required')

    async def test_vision_uses_editor_language_and_interface_without_ocr_default(self):
        ctx=context()
        captured=[]
        def complete(**kwargs):
            captured.append(kwargs['messages'])
            return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=answer()))])
        client=SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=complete)))
        buffer=BytesIO(); Image.new('RGB',(2,2)).save(buffer,format='PNG')
        encoded='data:image/png;base64,'+base64.b64encode(buffer.getvalue()).decode()
        with patch.object(main,'VISION_MODELS',['fixture-vision']),patch.object(main,'get_groq_client',return_value=client),patch.object(main,'_groq_clients',[client]),patch.object(main,'try_independent_code_review',AsyncMock(return_value='{"verdict":"pass","issues":[],"corrected_code":""}')):
            result=await main.solve_vision(main.VisionContent(image=encoded,text=ctx.problem_text,url=ctx.page_url,coding_context=ctx))
        self.assertEqual(result['language'],'java')
        self.assertEqual(result['request_id'],'scan-one')
        self.assertIn('Java 21',json.dumps(captured[0]))
        self.assertIn('square(int n)',captured[0][0]['content'])

    def test_multi_file_nodejs_validation_and_js_spread_syntax(self):
        ctx = context(
            language='javascript',
            language_label='Node.js',
            language_source='model',
            editor_language='javascript',
            starter_code="const express = require('express');",
            existing_code="const express = require('express');",
            answer_format='multiple_files',
            editor_kind='sandpack',
            active_file='app.js',
            project_files=['package.json', 'app.js', 'models/game.js', 'routes/gameRoutes.js'],
            workspace_files={'package.json': '{"name":"board-games","dependencies":{"express":"4.17.1","mongoose":"8.0.0"}}'},
        )
        files = {
            'models/game.js': "const mongoose = require('mongoose');\nconst gameSchema = new mongoose.Schema({ title: String });\nmodule.exports = mongoose.model('Game', gameSchema);\n",
            'routes/gameRoutes.js': "const express = require('express');\nconst router = express.Router();\nrouter.put('/update-game/:gameId', (req, res) => {\n  const payload = { ...req.body, updated: true };\n  res.status(200).json(payload);\n});\nmodule.exports = router;\n",
        }
        payload = json.dumps([{'type': 'code', 'language': 'javascript', 'files': files, 'approach': 'Mongoose model and Express router.'}])
        validated = json.loads(main.validate_code_results(payload, 'javascript', True, ctx.starter_code, coding_context=ctx))
        self.assertEqual(validated[0]['files'], files)
        self.assertEqual(validated[0]['language'], 'javascript')
        self.assertEqual(validated[0]['time_complexity'], 'N/A')

        # Invalid path traversal or Python code inside .js or stub ellipsis must fail.
        for bad_files in (
            {'../escape.js': 'const x = 1;'},
            {'app.js': 'def broken():\n    return 1\n'},
            {'app.js': 'const f = () => {\n  // ...\n};'},
            {'app.js': 'function f() { ... }'},
        ):
            with self.subTest(bad_files=bad_files), self.assertRaises(ValueError):
                main.validate_code_results(
                    json.dumps([{'type': 'code', 'language': 'javascript', 'files': bad_files, 'approach': 'Bad.'}]),
                    'javascript', True, ctx.starter_code, coding_context=ctx,
                )

    async def test_multi_file_solve_and_repair_keep_files_schema(self):
        ctx = context(
            problem_title='Board Game Collection',
            problem_text='Build Express routes in routes/gameRoutes.js and Mongoose Game schema in models/game.js.',
            language='javascript',
            language_label='Node.js',
            language_source='model',
            editor_language='javascript',
            starter_code='',
            existing_code='',
            answer_format='multiple_files',
            editor_kind='sandpack',
            active_file='routes/gameRoutes.js',
            project_files=['package.json', 'server.js', 'models/game.js', 'routes/gameRoutes.js'],
            workspace_files={'package.json': '{"name":"games","dependencies":{"express":"4.17.1"}}'},
        )
        valid_files = {
            'models/game.js': "const mongoose = require('mongoose');\nmodule.exports = mongoose.model('Game', new mongoose.Schema({ gameId: Number }));\n",
            'routes/gameRoutes.js': "const express = require('express');\nconst router = express.Router();\nrouter.get('/list', (_req, res) => res.json([]));\nmodule.exports = router;\n",
        }
        good = json.dumps([{'type': 'code', 'language': 'javascript', 'files': valid_files, 'approach': 'Schema and routes.'}])
        bad = json.dumps([{'type': 'code', 'language': 'javascript', 'files': {'app.js': 'function bad( {'}, 'approach': 'Broken.'}])
        generator = AsyncMock(side_effect=[bad, good])
        reviewer = AsyncMock(return_value='{"verdict":"pass","issues":[]}')
        with patch.object(main, 'TEXT_MODELS', ['fixture-model']), patch.object(main, 'try_groq', generator), patch.object(main, 'try_independent_code_review', reviewer):
            res = await main.solve_questions(main.PageContent(
                text=ctx.problem_text, url=ctx.page_url, practice_type='code', coding_context=ctx, review_before_submit=True,
            ))
        self.assertTrue(res['code_reviewed'])
        self.assertEqual(generator.await_count, 2)
        self.assertIn('"files":', generator.await_args.args[0][-1]['content'])
        self.assertEqual(json.loads(res['results'])[0]['files'], valid_files)

    def test_tsx_and_css_files_validate_inside_typescript_multi_file_project(self):
        ctx = context(
            language='typescript',
            language_label='TypeScript',
            language_source='model',
            editor_language='typescript',
            starter_code='',
            existing_code='',
            answer_format='multiple_files',
            editor_kind='sandpack',
            active_file='src/App.tsx',
            project_files=['index.html', 'src/App.tsx', 'src/App.css', 'package.json'],
        )
        files = {
            'src/App.tsx': "export default function App() {\n  const props = { role: 'main' };\n  return <div {...props}>Hello</div>;\n}\n",
            'src/App.css': ".box { color: #222; }\n",
        }
        payload = json.dumps([{'type': 'code', 'language': 'typescript', 'files': files, 'approach': 'React TSX component and CSS.'}])
        validated = json.loads(main.validate_code_results(payload, 'typescript', True, ctx.starter_code, coding_context=ctx))
        self.assertEqual(validated[0]['files'], files)
        self.assertEqual(validated[0]['language'], 'typescript')

    async def test_ccbp_backend_mvc_and_fs_prompts_preserve_target_files_and_exports(self):
        mvc_ctx = context(
            problem_title='News Portal Authorization System',
            problem_text='Leave server.js and models/User.js unmodified. Implement middlewares/roleAuthorization.js and routes/articleRoutes.js.',
            language='javascript',
            language_label='Node.js',
            language_source='syntax',
            confidence='inferred',
            editor_language=None,
            starter_code='',
            existing_code='',
            answer_format='multiple_files',
            editor_kind='none',
            extraction_complete=False,
        )
        mvc_files = {
            'middlewares/roleAuthorization.js': "const authorizeRoles = (...roles) => (req, res, next) => {\n  if (!req.user) return res.status(401).json({ message: 'Unauthorized: No user information found' });\n  if (!roles.includes(req.user.role)) return res.status(403).json({ message: 'Forbidden: You do not have permission to perform this action' });\n  next();\n};\nmodule.exports = { authorizeRoles };\n",
            'routes/articleRoutes.js': "const express = require('express');\nconst router = express.Router();\nmodule.exports = router;\n",
        }
        generator = AsyncMock(return_value=json.dumps([{'type': 'code', 'language': 'javascript', 'files': mvc_files, 'approach': 'Role middleware and router.'}]))
        reviewer = AsyncMock(return_value='{"verdict":"pass","issues":[]}')
        with patch.object(main, 'TEXT_MODELS', ['fixture-model']), patch.object(main, 'try_groq', generator), patch.object(main, 'try_independent_code_review', reviewer):
            res = await main.solve_questions(main.PageContent(
                text=mvc_ctx.problem_text, url=mvc_ctx.page_url, practice_type='code', coding_context=mvc_ctx, review_before_submit=True,
            ))
        prompt_text = generator.await_args.args[0][0]['content']
        self.assertIn('module.exports', prompt_text)
        self.assertIn('bcryptjs', prompt_text)
        self.assertIn('MONGODB_URL', prompt_text)
        self.assertIn('require.main === module', prompt_text)
        self.assertIn('Mongoose 5 vs 7', prompt_text)
        self.assertIn('findByIdAndUpdate', prompt_text)
        self.assertIn('ValidationError', prompt_text)
        self.assertIn('ONLY when explicitly unmodified', prompt_text)
        self.assertEqual(json.loads(res['results'])[0]['files'], mvc_files)

        single_fs_prompt = main.build_system_prompt(
            'code',
            'javascript',
            coding_context=context(
                problem_title='Read, Transform, and Write Data',
                problem_text='Write a Node.js script to read research_paper.txt and write uppercase_output.txt.',
                language='javascript',
                language_label='Node.js',
                language_source='syntax',
                confidence='inferred',
                editor_language=None,
                starter_code='',
                existing_code='',
                answer_format='full_program',
                editor_kind='monaco',
                extraction_complete=True,
                active_file='index.js',
                project_files=['package.json', 'index.js', 'research_paper.txt'],
            ),
        )
        self.assertIn('index.js', single_fs_prompt)
        self.assertIn('fs.stat', single_fs_prompt)
        self.assertIn('stream.Transform', single_fs_prompt)
        self.assertIn('without module.exports', single_fs_prompt)

    async def test_vision_multi_file_nodejs_preserves_source_completeness_and_files_schema(self):
        ctx = context(
            problem_title='User Management',
            problem_text='API Overview: User Authentication System. Leave server.js and models/User.js unmodified. Implement controllers/authController.js, routes/authRoutes.js, and middlewares/authenticateToken.js. ccbp submit NJSCPQQI13',
            language='javascript',
            language_label='Node.js',
            language_source='syntax',
            confidence='inferred',
            editor_language=None,
            starter_code='',
            existing_code='',
            answer_format='multiple_files',
            editor_kind='none',
            extraction_complete=False,
        )
        mvc_files = {
            'controllers/authController.js': "const User = require('../models/User');\nconst registerUser = async (req, res) => res.status(201).json({});\nmodule.exports = { registerUser };\n",
            'routes/authRoutes.js': "const express = require('express');\nconst router = express.Router();\nmodule.exports = router;\n",
            'middlewares/authenticateToken.js': "const authenticateToken = (req, res, next) => next();\nmodule.exports = authenticateToken;\n",
        }
        calls = []
        def complete(**kwargs):
            calls.append(kwargs)
            content = json.dumps([{'type': 'code', 'language': 'javascript', 'files': mvc_files, 'approach': 'JWT auth controller, router, and middleware.'}]) if len(calls) == 1 else '{"verdict":"pass","issues":[]}'
            return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=content))])
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=complete)))
        buffer = BytesIO(); Image.new('RGB', (2, 2)).save(buffer, format='PNG')
        encoded = 'data:image/png;base64,' + base64.b64encode(buffer.getvalue()).decode()
        with patch.object(main, 'VISION_MODELS', ['fixture-vision']), patch.object(main, 'get_groq_client', return_value=client), patch.object(main, '_groq_clients', [client]):
            res = await main.solve_vision(main.VisionContent(
                image=encoded, text=ctx.problem_text, url=ctx.page_url, coding_context=ctx, verify_answer=True,
            ))
        self.assertTrue(res['code_reviewed'])
        self.assertEqual(calls[0]['max_completion_tokens'], 6144)
        self.assertEqual(calls[1]['max_completion_tokens'], main.VISION_MAX_TOKENS)
        self.assertIn('SOURCE COMPLETENESS', calls[0]['messages'][0]['content'])
        self.assertIn('scrolled offscreen when it is fully present in the extracted problem text', calls[1]['messages'][1]['content'][0]['text'])
        self.assertEqual(json.loads(res['results'])[0]['files'], mvc_files)

    def test_todo_sql_table_not_rejected_and_synthetic_app_prefix_stripped_and_deduped(self):
        todo_sql_js = "const sql = `CREATE TABLE IF NOT EXISTS todo (id INTEGER, todo TEXT); SELECT * FROM todo WHERE status = ?;`;\nmodule.exports = sql;\n"
        main.validate_code_completeness(todo_sql_js, language='javascript')
        with self.assertRaises(ValueError):
            main.validate_code_completeness("const x = 1;\n// TODO: finish\n", language='javascript')
        with self.assertRaises(ValueError):
            main.validate_code_completeness("const x = 1;\n// todo: finish\n", language='javascript')

        app_prefixed = json.dumps([{
            'type': 'code',
            'language': 'javascript',
            'files': {
                'app/server.js': "const express = require('express'); module.exports = express();",
                'app/.env': "PORT=3000\nMONGODB_URL=mongodb+srv://username:password@cluster.mongodb.net/employee_db\n",
                'app/models/Employee.js': "const mongoose = require('mongoose'); module.exports = mongoose.model('Employee', new mongoose.Schema({}));",
            },
            'approach': 'Root layout.',
        }])
        mvc_ctx = context(
            language='javascript', language_label='Node.js', language_source='syntax', confidence='inferred',
            editor_language=None, starter_code='', existing_code='', answer_format='multiple_files',
            editor_kind='none', extraction_complete=False,
        )
        normalized = json.loads(main.validate_code_results(app_prefixed, 'javascript', True, '', coding_context=mvc_ctx))
        self.assertEqual(sorted(normalized[0]['files'].keys()), ['.env', 'models/Employee.js', 'server.js'])

        deduped = main.context_instructions(mvc_ctx, include_problem_text=False)
        self.assertIn('"problem_text_included_above": true', deduped)
        self.assertNotIn(mvc_ctx.problem_text, deduped)

    def test_sql_clause_order_and_stream_chunk_prompts(self):
        multi_prompt = main._multiple_files_prompt('javascript')
        single_prompt = main.build_system_prompt('code', 'javascript')
        review_prompt = main.build_code_review_prompt('[]', 'javascript')
        self.assertIn('WHERE ... GROUP BY ... HAVING', multi_prompt)
        self.assertIn('last whitespace', multi_prompt)
        self.assertIn('mongodb-memory-server', multi_prompt)
        self.assertIn('WHERE ... GROUP BY ... HAVING', single_prompt)
        self.assertIn('last whitespace', single_prompt)
        self.assertIn('WHERE before GROUP BY before HAVING', review_prompt)
        self.assertIn('Transform', review_prompt)

    async def test_vision_code_review_recovers_from_invalid_json_and_cropped_screenshot_using_extracted_context(self):
        starter = 'class Solution:\n    def findKthLargest(self, nums: List[int], k: int) -> int:\n        pass\n'
        solution = 'import heapq\nclass Solution:\n    def findKthLargest(self, nums: List[int], k: int) -> int:\n        return heapq.nlargest(k, nums)[-1]\n'
        ctx = context(
            page_url='https://leetcode.com/problems/kth-largest-element-in-an-array/',
            problem_title='Kth Largest Element in an Array',
            problem_text='Given an integer array nums and an integer k, return the kth largest element in the array. Example 1: nums = [3,2,1,5,6,4], k = 2 Output: 5.',
            language='python',
            language_label='Python3',
            language_source='selected',
            confidence='certain',
            editor_language='python',
            starter_code=starter,
            existing_code=starter,
            answer_format='class_method',
            editor_kind='monaco',
            extraction_complete=True,
        )
        gen_payload = json.dumps([{
            'type': 'code', 'language': 'python', 'title': 'Solution',
            'code': solution, 'approach': 'Min-heap / nlargest.', 'time_complexity': 'O(n log k)', 'space_complexity': 'O(k)',
        }])
        buffer = BytesIO(); Image.new('RGB', (2, 2)).save(buffer, format='PNG')
        encoded = 'data:image/png;base64,' + base64.b64encode(buffer.getvalue()).decode()

        # 1. Malformed json_object response from vision reviewer recovers via unforced retry
        calls = []
        def complete_json_retry(**kwargs):
            calls.append(kwargs)
            if len(calls) == 1:
                content = gen_payload
            elif len(calls) == 2:
                content = 'not json verdict'
            else:
                content = '{"verdict":"pass","issues":[]}'
            return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=content))])
        client1 = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=complete_json_retry)))
        with patch.object(main, 'VISION_MODELS', ['qwen/qwen3.8-27b']), patch.object(main, 'get_groq_client', return_value=client1), patch.object(main, '_groq_clients', [client1]):
            res = await main.solve_vision(main.VisionContent(
                image=encoded, text=ctx.problem_text, url=ctx.page_url, coding_context=ctx, verify_answer=True,
            ))
        self.assertTrue(res['code_reviewed'])
        self.assertEqual(calls[1]['response_format'], {'type': 'json_object'})
        self.assertNotIn('response_format', calls[2])

        # 2. Cropped screenshot rejection in vision review falls back cleanly to independent text code review
        vision_calls = []
        def complete_cropped(**kwargs):
            vision_calls.append(kwargs)
            content = gen_payload if len(vision_calls) in {1, 3, 5} else '{"verdict":"fail","issues":["The top of the problem description is scrolled offscreen in the screenshot."]}'
            return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=content))])
        client2 = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=complete_cropped)))
        text_reviewer = AsyncMock(return_value='{"verdict":"pass","issues":[]}')
        with patch.object(main, 'VISION_MODELS', ['qwen/qwen3.8-27b']), patch.object(main, 'get_groq_client', return_value=client2), patch.object(main, '_groq_clients', [client2]), \
             patch.object(main, 'try_independent_code_review', text_reviewer):
            res2 = await main.solve_vision(main.VisionContent(
                image=encoded, text=ctx.problem_text, url=ctx.page_url, coding_context=ctx, verify_answer=True,
            ))
        self.assertTrue(res2['code_reviewed'])
        self.assertEqual(len(vision_calls), 2)
        self.assertEqual(vision_calls[1]['max_completion_tokens'], main.VISION_MAX_TOKENS)
        text_reviewer.assert_awaited_once()

        # 3. Screenshot-only scan (no extracted text) with unconfirmed review still returns HTTP 422 with clear reason
        def complete_unconfirmed(**kwargs):
            content = gen_payload if not kwargs.get('response_format') else '{"verdict":"fail","issues":["The constraints are cropped in the screenshot."]}'
            return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=content))])
        client3 = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=complete_unconfirmed)))
        with patch.object(main, 'VISION_MODELS', ['qwen/qwen3.8-27b']), patch.object(main, 'get_groq_client', return_value=client3), patch.object(main, '_groq_clients', [client3]):
            with self.assertRaises(main.HTTPException) as caught:
                await main.solve_vision(main.VisionContent(
                    image=encoded, text='', url=ctx.page_url, practice_type='code', language='python', verify_answer=True,
                ))
        self.assertEqual(caught.exception.status_code, 422)
        self.assertEqual(caught.exception.detail['reason'], 'unreadable_evidence')

    async def test_vision_fallback_repair_preserves_429_instead_of_wrapping_as_422(self):
        starter = 'class Solution:\n    def findKthLargest(self, nums: List[int], k: int) -> int:\n        pass\n'
        solution = 'import heapq\nclass Solution:\n    def findKthLargest(self, nums: List[int], k: int) -> int:\n        return heapq.nlargest(k, nums)[-1]\n'
        ctx = context(
            page_url='https://leetcode.com/problems/kth-largest-element-in-an-array/',
            problem_title='Kth Largest Element',
            problem_text='Return the kth largest element in nums.',
            language='python',
            language_label='Python3',
            language_source='syntax',
            confidence='inferred',
            editor_language=None,
            starter_code='',
            existing_code='',
            answer_format='class_method',
            editor_kind='none',
            extraction_complete=False,
        )
        gen_payload = json.dumps([{
            'type': 'code', 'language': 'python', 'title': 'Solution',
            'code': solution, 'approach': 'Min-heap.', 'time_complexity': 'O(n log k)', 'space_complexity': 'O(k)',
        }])
        buffer = BytesIO(); Image.new('RGB', (2, 2)).save(buffer, format='PNG')
        encoded = 'data:image/png;base64,' + base64.b64encode(buffer.getvalue()).decode()

        class RateLimit(Exception):
            status_code = 429
            response = SimpleNamespace(headers={'retry-after': '6'})

        calls = 0
        def complete(**kwargs):
            nonlocal calls
            calls += 1
            if calls == 1:
                return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=gen_payload))])
            if calls == 2:
                return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content='{"verdict":"fail","issues":["Need edge-case check."]}'))])
            raise RateLimit('Rate limit reached. Please try again in 6s.')

        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=complete)))
        with patch.object(main, 'VISION_MODELS', ['qwen/qwen3.8-27b']), \
             patch.object(main.gemini_client, 'is_configured', return_value=False), \
             patch.object(main, '_vision_key_cooldowns', {}), \
             patch.object(main, '_groq_key_index', 0), \
             patch.object(main, 'get_groq_client', return_value=client), \
             patch.object(main, '_groq_clients', [client]):
            with self.assertRaises(main.HTTPException) as caught:
                await main.solve_vision(main.VisionContent(
                    image=encoded, text=ctx.problem_text, url=ctx.page_url, coding_context=ctx, verify_answer=True,
                ))
        self.assertEqual(caught.exception.status_code, 429)
        self.assertEqual(caught.exception.detail['code'], 'vision_rate_limited')
        self.assertEqual(caught.exception.detail['retry_after_seconds'], 6)
        self.assertEqual(caught.exception.headers, {'Retry-After': '6'})

        # Even when initial review raised ValueError and fallback text review requested a repair that hit 429,
        # the route must still return HTTP 429 vision_rate_limited rather than HTTP 422.
        calls2 = 0
        def complete_fallback_rl(**kwargs):
            nonlocal calls2
            calls2 += 1
            if calls2 == 1:
                return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=gen_payload))])
            if calls2 <= 3:
                return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content='not json'))])
            raise RateLimit('Rate limit reached. Please try again in 5s.')

        client2 = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=complete_fallback_rl)))
        text_reviewer = AsyncMock(side_effect=['{"verdict":"fail","issues":["Missing empty check."]}', '{"verdict":"pass","issues":[]}'])
        with patch.object(main, 'VISION_MODELS', ['qwen/qwen3.8-27b']), \
             patch.object(main.gemini_client, 'is_configured', return_value=False), \
             patch.object(main, '_vision_key_cooldowns', {}), \
             patch.object(main, '_groq_key_index', 0), \
             patch.object(main, 'get_groq_client', return_value=client2), \
             patch.object(main, '_groq_clients', [client2]), \
             patch.object(main, 'try_independent_code_review', text_reviewer):
            # First fallback text review hits RateLimit inside vision_reviewer's ValueError -> text review path:
            # verify direct repair-stage fallback too by forcing first review_and_correct_code to raise ValueError.
            with patch.object(main, 'review_and_correct_code', side_effect=[ValueError('unconfirmed'), main.VisionRateLimitError(5)]):
                with self.assertRaises(main.HTTPException) as caught2:
                    await main.solve_vision(main.VisionContent(
                        image=encoded, text=ctx.problem_text, url=ctx.page_url, coding_context=ctx, verify_answer=True,
                    ))
        self.assertEqual(caught2.exception.status_code, 429)
        self.assertEqual(caught2.exception.detail['code'], 'vision_rate_limited')
        self.assertEqual(caught2.exception.detail['retry_after_seconds'], 5)

    async def test_complete_coding_context_recovers_from_vision_rate_limit_during_review_and_repair(self):
        starter = 'class Solution:\n    def findKthLargest(self, nums: List[int], k: int) -> int:\n        pass\n'
        draft = 'class Solution:\n    def findKthLargest(self, nums: List[int], k: int) -> int:\n        return sorted(nums)[0]\n'
        fixed = 'import heapq\nclass Solution:\n    def findKthLargest(self, nums: List[int], k: int) -> int:\n        return heapq.nlargest(k, nums)[-1]\n'
        ctx = context(
            page_url='https://leetcode.com/problems/kth-largest-element-in-an-array/',
            problem_title='Kth Largest Element in an Array',
            problem_text='Given nums and k, return the kth largest element.',
            language='python',
            language_label='Python3',
            language_source='selected',
            confidence='certain',
            editor_language='python',
            starter_code=starter,
            existing_code=starter,
            answer_format='class_method',
            editor_kind='monaco',
            extraction_complete=True,
        )
        draft_payload = json.dumps([{'type': 'code', 'language': 'python', 'title': 'Solution', 'code': draft, 'approach': 'Draft.', 'time_complexity': 'O(n log n)', 'space_complexity': 'O(n)'}])
        fixed_payload = json.dumps([{'type': 'code', 'language': 'python', 'title': 'Solution', 'code': fixed, 'approach': 'Heap.', 'time_complexity': 'O(n log k)', 'space_complexity': 'O(k)'}])
        buffer = BytesIO(); Image.new('RGB', (2, 2)).save(buffer, format='PNG')
        encoded = 'data:image/png;base64,' + base64.b64encode(buffer.getvalue()).decode()

        class RateLimit(Exception):
            status_code = 429
            response = SimpleNamespace(headers={'retry-after': '8'})

        calls = 0
        def complete(**kwargs):
            nonlocal calls
            calls += 1
            if calls == 1:
                return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=draft_payload))])
            raise RateLimit('Rate limit reached. Please try again in 8s.')

        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=complete)))
        text_reviewer = AsyncMock(side_effect=[
            '{"verdict":"fail","issues":["Returns smallest element instead of kth largest."]}',
            '{"verdict":"pass","issues":[]}',
        ])
        text_generator = AsyncMock(return_value=fixed_payload)
        with patch.object(main, 'VISION_MODELS', ['qwen/qwen3.8-27b']), \
             patch.object(main, 'TEXT_MODELS', ['openai/gpt-oss-120b']), \
             patch.object(main, '_vision_key_cooldowns', {}), \
             patch.object(main, '_groq_key_index', 0), \
             patch.object(main, '_groq_disabled_until', 0.0), \
             patch.object(main, 'get_groq_client', return_value=client), \
             patch.object(main, '_groq_clients', [client]), \
             patch.object(main, 'try_independent_code_review', text_reviewer), \
             patch.object(main, 'try_groq', text_generator):
            res = await main.solve_vision(main.VisionContent(
                image=encoded, text=ctx.problem_text, url=ctx.page_url, coding_context=ctx, verify_answer=True,
            ))
        self.assertTrue(res['code_reviewed'])
        self.assertIn('heapq.nlargest', json.loads(res['results'])[0]['code'])
        self.assertEqual(text_reviewer.await_count, 2)
        text_generator.assert_awaited_once()

        # If text reviewer also fails while vision reviewer is rate-limited, preserve HTTP 429 instead of 422/502.
        with patch.object(main, 'VISION_MODELS', ['qwen/qwen3.8-27b']), \
             patch.object(main, '_vision_key_cooldowns', {}), \
             patch.object(main, '_groq_key_index', 0), \
             patch.object(main, 'get_groq_client', return_value=client), \
             patch.object(main, '_groq_clients', [client]), \
             patch.object(main.gemini_client, 'is_configured', return_value=False), \
             patch.object(main, 'try_independent_code_review', AsyncMock(side_effect=RuntimeError('text reviewer down'))):
            calls = 0
            with self.assertRaises(main.HTTPException) as caught:
                await main.solve_vision(main.VisionContent(
                    image=encoded, text=ctx.problem_text, url=ctx.page_url, coding_context=ctx, verify_answer=True,
                ))
        self.assertEqual(caught.exception.status_code, 429)
        self.assertEqual(caught.exception.detail['code'], 'vision_rate_limited')

    def test_terminal_commands_and_setup_note_for_missing_files_and_ccbp(self):
        ctx = context(
            problem_title='Board Game Collection',
            problem_text='Implement models/game.js and routes/gameRoutes.js. Run npm install. ccbp submit NJSCPGAME1',
            language='javascript',
            language_label='JavaScript',
            language_source='selected',
            confidence='certain',
            editor_language='javascript',
            starter_code='',
            existing_code='',
            answer_format='multiple_files',
            editor_kind='sandpack',
            extraction_complete=True,
            active_file='server.js',
            project_files=['server.js', 'db.js', 'package.json'],
            workspace_files={'package.json': '{"dependencies":{"express":"^4.18.2","mongoose":"^7.8.7"}}'},
        )
        payload = json.dumps([{
            'type': 'code',
            'language': 'javascript',
            'title': 'Solution',
            'files': {
                'models/game.js': 'const mongoose = require("mongoose");\nmodule.exports = mongoose.model("Game", new mongoose.Schema({}));\n',
                'routes/gameRoutes.js': 'const express = require("express");\nmodule.exports = express.Router();\n',
            },
            'commands': ['node server.js'],
            'approach': 'Define Mongoose model and Express router.',
            'time_complexity': 'N/A',
            'space_complexity': 'N/A',
        }])
        validated = json.loads(main.validate_code_results(payload, 'javascript', True, '', coding_context=ctx))
        out = main.response_context(
            main.PageContent(text=ctx.problem_text, url=ctx.page_url, practice_type='code', language='javascript', coding_context=ctx),
            {'results': json.dumps(validated), 'provider': 'fixture'},
        )
        item = json.loads(out['results'])[0]
        self.assertIn('mkdir -p models routes && touch models/game.js routes/gameRoutes.js', item['commands'])
        self.assertIn('npm install', item['commands'])
        self.assertIn('node server.js', item['commands'])
        self.assertIn('ccbp submit NJSCPGAME1', item['commands'])
        self.assertIn('Create missing workspace files', item['setup_note'])

        # When every target file already exists in project_files, do not emit mkdir/touch
        existing_ctx = context(
            problem_title='Movies',
            problem_text='Edit app.js. ccbp submit NJSCPMOV1',
            language='javascript',
            language_label='Node.js',
            language_source='selected',
            confidence='certain',
            editor_language='javascript',
            starter_code='',
            existing_code='',
            answer_format='multiple_files',
            editor_kind='monaco',
            extraction_complete=True,
            active_file='app.js',
            project_files=['app.js', 'package.json'],
            workspace_files={'package.json': '{"dependencies":{"express":"4.17.1"}}'},
        )
        existing_payload = json.dumps([{
            'type': 'code',
            'language': 'javascript',
            'title': 'Solution',
            'files': {'app.js': 'const express = require("express");\nmodule.exports = express();\n'},
            'approach': 'Express app.',
        }])
        out2 = main.response_context(
            main.PageContent(text=existing_ctx.problem_text, url=existing_ctx.page_url, practice_type='code', language='javascript', coding_context=existing_ctx),
            {'results': existing_payload, 'provider': 'fixture'},
        )
        item2 = json.loads(out2['results'])[0]
        self.assertFalse(any('touch ' in c for c in item2['commands']))
        self.assertEqual(item2['commands'], ['npm install', 'node app.js', 'ccbp submit NJSCPMOV1'])

        with self.assertRaises(ValueError):
            main.validate_code_results(json.dumps([{
                'type': 'code', 'language': 'javascript', 'files': {'app.js': 'const x = 1;'},
                'commands': 'npm install', 'approach': 'Bad commands type.',
            }]), 'javascript', True, '', coding_context=existing_ctx)

    def test_validate_node_backend_files_guards_wiring_and_mongoose_errors(self):
        ctx = context(
            problem_title='Book Library Management System',
            problem_text='Export the Express app instance from server.js using module.exports = app. POST /books, GET /books/:id, PUT /books/:id, DELETE /books/:id.',
            language='javascript',
            language_label='Node.js',
            language_source='selected',
            confidence='certain',
            editor_language='javascript',
            starter_code='',
            existing_code='',
            answer_format='multiple_files',
            editor_kind='monaco',
            extraction_complete=True,
            project_files=['package.json', 'server.js', 'models/Book.js', 'controllers/bookController.js', 'routes/bookRoutes.js'],
        )
        good_model = (
            "const mongoose = require('mongoose');\n"
            "const bookSchema = new mongoose.Schema({\n"
            "  bookId: { type: String, required: true, unique: true },\n"
            "  title: { type: String, required: true },\n"
            "  isbn: { type: String, required: true, unique: true },\n"
            "});\n"
            "module.exports = mongoose.model('Book', bookSchema);\n"
        )
        good_ctrl = (
            "const mongoose = require('mongoose');\n"
            "const Book = require('../models/Book');\n"
            "const buildIdQuery = (id) => (mongoose.Types.ObjectId.isValid(id) ? { $or: [{ _id: id }, { bookId: id }] } : { bookId: id });\n"
            "const createBook = async (req, res) => {\n"
            "  try { const doc = await Book.create(req.body); return res.status(201).json(doc); }\n"
            "  catch (err) {\n"
            "    if (err.name === 'ValidationError' || err.code === 11000) return res.status(400).json({ message: err.message });\n"
            "    return res.status(500).json({ message: err.message });\n"
            "  }\n"
            "};\n"
            "const updateBook = async (req, res) => {\n"
            "  try {\n"
            "    const { id } = req.params;\n"
            "    const updated = await Book.findOneAndUpdate(buildIdQuery(id), req.body, { new: true, runValidators: true });\n"
            "    if (!updated) return res.status(404).json({ message: 'Book not found' });\n"
            "    return res.status(200).json(updated);\n"
            "  } catch (err) {\n"
            "    if (err.name === 'ValidationError' || err.code === 11000) return res.status(400).json({ message: err.message });\n"
            "    return res.status(500).json({ message: err.message });\n"
            "  }\n"
            "};\n"
            "module.exports = { createBook, updateBook };\n"
        )
        good_routes = (
            "const express = require('express');\n"
            "const { createBook, updateBook } = require('../controllers/bookController');\n"
            "const router = express.Router();\n"
            "router.post('/', createBook);\n"
            "router.put('/:id', updateBook);\n"
            "module.exports = router;\n"
        )
        good_server = (
            "const express = require('express');\n"
            "const bookRoutes = require('./routes/bookRoutes');\n"
            "const app = express();\n"
            "app.use(express.json());\n"
            "app.use('/books', bookRoutes);\n"
            "if (require.main === module) { app.listen(3000); }\n"
            "module.exports = app;\n"
        )
        valid_payload = json.dumps([{
            'type': 'code',
            'language': 'javascript',
            'files': {
                'models/Book.js': good_model,
                'controllers/bookController.js': good_ctrl,
                'routes/bookRoutes.js': good_routes,
                'server.js': good_server,
            },
            'approach': 'Complete Book MVC library API.',
        }])
        validated = json.loads(main.validate_code_results(valid_payload, 'javascript', True, '', coding_context=ctx))
        self.assertIn('server.js', validated[0]['files'])

        bad_cases = [
            ('missing server.js', {'models/Book.js': good_model, 'controllers/bookController.js': good_ctrl, 'routes/bookRoutes.js': good_routes}),
            ('missing export', {'models/Book.js': good_model, 'controllers/bookController.js': good_ctrl, 'routes/bookRoutes.js': good_routes, 'server.js': "const express = require('express'); const app = express(); app.listen(3000);"}),
            ('unguarded listen', {'models/Book.js': good_model, 'controllers/bookController.js': good_ctrl, 'routes/bookRoutes.js': good_routes, 'server.js': "const express = require('express'); const app = express(); app.listen(3000); module.exports = app;"}),
            ('process.exit on import', {'models/Book.js': good_model, 'controllers/bookController.js': good_ctrl, 'routes/bookRoutes.js': good_routes, 'server.js': "const express = require('express'); const app = express(); if (!process.env.MONGODB_URL) process.exit(1); module.exports = app;"}),
            ('double mount', {'models/Book.js': good_model, 'controllers/bookController.js': good_ctrl, 'routes/bookRoutes.js': good_routes.replace("'/'", "'/books'").replace("'/:id'", "'/books/:id'"), 'server.js': good_server}),
            ('param mismatch', {'models/Book.js': good_model, 'controllers/bookController.js': good_ctrl.replace('const { id } = req.params;', 'const { bookId } = req.params;'), 'routes/bookRoutes.js': good_routes, 'server.js': good_server}),
            ('500 catch only', {'models/Book.js': good_model, 'controllers/bookController.js': good_ctrl.replace("    if (err.name === 'ValidationError' || err.code === 11000) return res.status(400).json({ message: err.message });\n", ''), 'routes/bookRoutes.js': good_routes, 'server.js': good_server}),
            ('missing runValidators', {'models/Book.js': good_model, 'controllers/bookController.js': good_ctrl.replace('{ new: true, runValidators: true }', '{ new: true }'), 'routes/bookRoutes.js': good_routes, 'server.js': good_server}),
            ('bare findById with domain id', {'models/Book.js': good_model, 'controllers/bookController.js': good_ctrl.replace('findOneAndUpdate(buildIdQuery(id),', 'findByIdAndUpdate(id,').replace('const buildIdQuery = (id) => (mongoose.Types.ObjectId.isValid(id) ? { $or: [{ _id: id }, { bookId: id }] } : { bookId: id });\n', ''), 'routes/bookRoutes.js': good_routes, 'server.js': good_server}),
            ('cross-file export mismatch', {'models/Book.js': good_model, 'controllers/bookController.js': good_ctrl, 'routes/bookRoutes.js': good_routes.replace('updateBook }', 'missingBook }'), 'server.js': good_server}),
            ('middleware object passed as callback', {'models/Book.js': good_model, 'controllers/bookController.js': good_ctrl, 'middlewares/auth.js': 'const auth = (_req, _res, next) => next();\nmodule.exports = { auth };\n', 'routes/bookRoutes.js': "const express = require('express');\nconst auth = require('../middlewares/auth');\nconst { createBook } = require('../controllers/bookController');\nconst router = express.Router();\nrouter.post('/', auth, createBook);\nmodule.exports = router;\n", 'server.js': good_server}),
            ('route shadowing', {'models/Book.js': good_model, 'controllers/bookController.js': good_ctrl, 'routes/bookRoutes.js': "const express = require('express');\nconst { createBook, updateBook } = require('../controllers/bookController');\nconst router = express.Router();\nrouter.get('/:id', createBook);\nrouter.get('/stats', updateBook);\nrouter.put('/:id', updateBook);\nmodule.exports = router;\n", 'server.js': good_server}),
        ]
        for label, bad_map in bad_cases:
            with self.subTest(label=label), self.assertRaises(ValueError):
                main.validate_code_results(
                    json.dumps([{'type': 'code', 'language': 'javascript', 'files': bad_map, 'approach': 'Bad MVC.'}]),
                    'javascript', True, '', coding_context=ctx,
                )

        m7_ctx = context(
            problem_title='Product Management',
            problem_text='Export Express app from server.js.',
            language='javascript', language_label='Node.js', language_source='selected', confidence='certain',
            editor_language='javascript', starter_code='', existing_code='', answer_format='multiple_files',
            editor_kind='monaco', extraction_complete=True,
            workspace_files={'package.json': '{"dependencies":{"express":"^4.18.2","mongoose":"^7.8.7"}}'},
        )
        with self.assertRaises(ValueError):
            main.validate_code_results(json.dumps([{
                'type': 'code', 'language': 'javascript',
                'files': {'server.js': "const express = require('express');\nconst mongoose = require('mongoose');\nmongoose.connect(process.env.MONGODB_URL, { useNewUrlParser: true });\nconst app = express();\nmodule.exports = app;\n"},
                'approach': 'Bad mongoose 7 option.',
            }]), 'javascript', True, '', coding_context=m7_ctx)

        single_ctx = context(
            problem_title='Covid-19 India Portal',
            problem_text='Create app.js APIs and export with module.exports = app. ccbp submit NJSCPIKNGV',
            language='javascript', language_label='Node.js', language_source='selected', confidence='certain',
            editor_language='javascript', starter_code='', existing_code='', answer_format='full_program',
            editor_kind='monaco', extraction_complete=True, active_file='app.js',
        )
        good_single = (
            "const express = require('express');\nconst bcrypt = require('bcrypt');\n"
            "const app = express();\napp.use(express.json());\n"
            "const authenticateToken = (req, res, next) => next();\n"
            "app.post('/login/', async (req, res) => {\n"
            "  const { password } = req.body;\n"
            "  const ok = await bcrypt.compare(password, 'hash');\n"
            "  res.send({ ok });\n"
            "});\n"
            "app.get('/states/', authenticateToken, (_req, res) => res.send([]));\n"
            "module.exports = app;\n"
        )
        self.assertEqual(
            json.loads(main.validate_code_results(
                json.dumps([{'type': 'code', 'language': 'javascript', 'title': 'App', 'approach': 'SQLite API', 'time_complexity': 'O(1)', 'space_complexity': 'O(1)', 'code': good_single}]),
                'javascript', True, '', coding_context=single_ctx,
            ))[0]['language'],
            'javascript',
        )
        for bad_single in (
            good_single.replace('app.use(express.json());\n', ''),
            good_single.replace('module.exports = app;\n', ''),
            good_single.replace('module.exports = app;\n', 'app.listen(3000);\nmodule.exports = app;\n'),
            "const express = require('express');\nconst app = express();\napp.use(authenticateToken);\napp.post('/login/', (_req, res) => res.send('ok'));\nmodule.exports = app;\n",
            good_single.replace("const ok = await bcrypt.compare(password, 'hash');", "const ok = user.password === password;"),
            "const express = require('express');\nconst app = express();\napp.get('/players/:id', (_req, res) => res.send('id'));\napp.get('/players/stats', (_req, res) => res.send('stats'));\nmodule.exports = app;\n",
            "const express = require('express');\nconst app = express();\napp.get('/all', async (_req, res) => { await db.run('SELECT * FROM todo'); res.send([]); });\nmodule.exports = app;\n",
            "const express = require('express');\nconst { open } = require('sqlite');\nconst app = express();\nlet db = null;\n(async () => { db = await open({ filename: 'data.db' }); })();\nmodule.exports = app;\n",
            "const express = require('express');\nconst bodyParser = require('body-parser');\nconst app = express();\napp.use(bodyParser.json());\nmodule.exports = app;\n",
        ):
            with self.subTest(bad_single=bad_single[:48]), self.assertRaises(ValueError):
                main.validate_code_results(
                    json.dumps([{'type': 'code', 'language': 'javascript', 'title': 'Bad', 'approach': 'Bad', 'time_complexity': 'O(1)', 'space_complexity': 'O(1)', 'code': bad_single}]),
                    'javascript', True, '', coding_context=single_ctx,
                )

        good_sqlite = (
            "const express = require('express');\nconst path = require('path');\n"
            "const { open } = require('sqlite');\nconst sqlite3 = require('sqlite3');\n"
            "const app = express();\napp.use(express.json());\n"
            "let db = null;\nconst dbPromise = open({ filename: path.join(__dirname, 'data.db'), driver: sqlite3.Database });\n"
            "app.use(async (_req, _res, next) => { if (!db) db = await dbPromise; next(); });\n"
            "app.get('/states/', async (_req, res) => res.send(await db.all('SELECT * FROM state')));\n"
            "module.exports = app;\n"
        )
        self.assertEqual(
            json.loads(main.validate_code_results(
                json.dumps([{'type': 'code', 'language': 'javascript', 'title': 'SQLite', 'approach': 'SQLite', 'time_complexity': 'O(1)', 'space_complexity': 'O(1)', 'code': good_sqlite}]),
                'javascript', True, '', coding_context=single_ctx,
            ))[0]['language'],
            'javascript',
        )
        es6_stream = (
            "const { Transform } = require('stream');\n"
            "class WordReplacer extends Transform {\n"
            "  constructor() { super(); this.buf = ''; }\n"
            "  _transform(c, _e, cb) { cb(); }\n"
            "}\n"
            "module.exports = { WordReplacer };\n"
        )
        self.assertIsNone(main.code_language_mismatch(es6_stream, 'javascript'))
        self.assertEqual(main.code_language_mismatch('public class Main { public static void main(String[] args) { System.out.println(1); } }', 'javascript'), 'java')

    def test_cpp_gnu_aliases_and_dsa_syllabus_guidance(self):
        for label in ('GNU C++17', 'GCC C++ 20', 'G++', 'C++ 17 (GCC 11)', 'c_cpp'):
            self.assertEqual(normalize_language(label), 'cpp', label)
        prompt = main.build_system_prompt('code', 'cpp')
        self.assertIn('SYLLABUS ALIGNMENT', prompt)
        self.assertIn('Monotonic Stack', prompt)
        self.assertIn('Floyd cycle', prompt)
        self.assertIn('AVL balance factor', prompt)
        self.assertIn('Heap Sort', prompt)
        ollama_msgs = main.build_ollama_code_messages('Find next greater element', 'https://assessment.topin.tech/coding/exam/1/2', 'cpp')
        self.assertIn('SYLLABUS ALIGNMENT', ollama_msgs[0]['content'])

    async def test_vision_code_empty_result_recovers_via_text_solver_without_422(self):
        buffer = BytesIO()
        Image.new('RGB', (4, 4)).save(buffer, format='PNG')
        encoded = 'data:image/png;base64,' + base64.b64encode(buffer.getvalue()).decode()
        empty_completion = SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop', message=SimpleNamespace(content='[]'))])
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=lambda **_kw: empty_completion)))
        cpp_answer = answer('cpp', '#include <bits/stdc++.h>\nusing namespace std;\nint main(){return 0;}')
        text_fallback = AsyncMock(return_value=cpp_answer)
        with patch.object(main, 'VISION_MODELS', ['fixture-vision']), \
                patch.object(main, 'TEXT_MODELS', ['openai/gpt-oss-120b']), \
                patch.object(main, 'get_groq_client', return_value=client), \
                patch.object(main, '_groq_clients', [client]), \
                patch.object(main, 'try_groq_resilient', text_fallback), \
                patch.object(main, 'try_independent_code_review', AsyncMock(return_value='{"verdict":"pass","issues":[],"corrected_code":""}')):
            result = await main.solve_vision(main.VisionContent(
                image=encoded,
                text='Given an integer array of size N, compute prefix sums in O(N) time.',
                url='https://assessment.topin.tech/coding/exam/1/2',
                practice_type='code',
                language='cpp',
                verify_answer=True,
            ))
        self.assertEqual(result['language'], 'cpp')
        text_fallback.assert_awaited()
        self.assertEqual(text_fallback.await_args.kwargs['_reasoning_effort'], 'low')

    async def test_vision_code_with_full_text_uses_text_reviewer_without_images(self):
        buffer = BytesIO()
        Image.new('RGB', (64, 64), 'white').save(buffer, format='PNG')
        encoded = 'data:image/png;base64,' + base64.b64encode(buffer.getvalue()).decode()
        cpp_answer = answer('cpp', '#include <bits/stdc++.h>\nusing namespace std;\nint main(){return 0;}')
        code_completion = SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop', message=SimpleNamespace(content=cpp_answer))])
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=lambda **_kw: code_completion)))
        reviewer = AsyncMock(return_value='{"verdict":"pass","issues":[]}')
        with patch.object(main, 'VISION_MODELS', ['fixture-vision']), \
                patch.object(main, 'get_groq_client', return_value=client), \
                patch.object(main, '_groq_clients', [client]), \
                patch.object(main, 'try_independent_code_review', reviewer):
            result = await main.solve_vision(main.VisionContent(
                image=encoded,
                text='Given an integer array of size N, compute the prefix sum array and answer Q range sum queries [L, R] in O(1) time per query.',
                url='https://assessment.topin.tech/coding/exam/1/2',
                practice_type='code',
                language='cpp',
                verify_answer=True,
            ))
        self.assertEqual(result['language'], 'cpp')
        self.assertTrue(result['code_reviewed'])
        reviewer.assert_awaited_once()
        review_msgs = reviewer.await_args.args[0]
        self.assertIsInstance(review_msgs[1]['content'], str)
        self.assertNotIn('attached original screenshots', review_msgs[1]['content'])


if __name__ == '__main__': unittest.main()
