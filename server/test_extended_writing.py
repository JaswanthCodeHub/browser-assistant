import json,unittest
from unittest.mock import AsyncMock,patch
import main
from vision_images import review_written_answer,writing_constraints,VisionUnconfirmedError,cross_check_visual_answers
TASK='Write your answer in 100–140 words in an appropriate style. Write an essay about physical activities, covering health, stress and teamwork.'
DRAFT=' '.join(['word']*120)
class WritingTests(unittest.IsolatedAsyncioTestCase):
 async def test_visual_writing_uses_candidate_review(self):
  reviewer=AsyncMock(return_value=json.dumps(dict(approved=True,requirements_met=True,style_ok=True,grammar_ok=True)))
  result=await cross_check_visual_answers([{'role':'user','content':TASK}],json.dumps([{'type':'mcq','answer':DRAFT}]),'vision',reviewer,question_text=TASK,require_agreement=True)
  self.assertEqual(json.loads(result)[0]['answer'],DRAFT)
  self.assertEqual(reviewer.await_args.args[1],'vision')
 async def test_bounds_and_uncertain_review(self):
  self.assertEqual(writing_constraints(TASK),(100,140))
  for text in ['short',' '.join(['word']*141)]:
   check=AsyncMock()
   with self.assertRaises(VisionUnconfirmedError):await review_written_answer([],json.dumps([{'type':'mcq','answer':text}]),check,TASK)
   check.assert_not_awaited()
  for verdict in ['{}','{"approved":true,"requirements_met":false,"style_ok":true,"grammar_ok":true}']:
   with self.assertRaises(VisionUnconfirmedError):await review_written_answer([],json.dumps([{'type':'mcq','answer':DRAFT}]),AsyncMock(return_value=verdict),TASK)
 async def test_route_reviews_candidate_instead_of_comparing_another_essay(self):
  provider=AsyncMock(side_effect=[json.dumps([{'type':'mcq','answer':DRAFT}]),json.dumps(dict(approved=True,requirements_met=True,style_ok=True,grammar_ok=True))])
  with patch.object(main,'try_groq',provider),patch.object(main,'TEXT_MODELS',['writer','reviewer']),patch.object(main,'_groq_disabled_until',0):
   result=await main.solve_questions(main.PageContent(text=TASK+'\nQuestion format: Extended writing.',url='https://example.test',practice_type='mcq',verify_answer=True,require_answer_agreement=True))
  self.assertTrue(result['answer_verified']);self.assertEqual(json.loads(result['results'])[0]['answer'],DRAFT)
  self.assertEqual([x.kwargs['model'] for x in provider.await_args_list],['writer','reviewer'])
  self.assertIn(DRAFT,provider.await_args_list[1].args[0][-1]['content'])
 async def test_reflective_essay_without_hyphenated_range_uses_writing_review(self):
  essay_task='Reflective Essay: Write a reflective essay on ethical AI adoption and student responsibility.'
  self.assertIsNotNone(writing_constraints(essay_task))
  self.assertIsNotNone(writing_constraints('Write at least 150 words reflecting on teamwork.'))
  self.assertIsNotNone(writing_constraints('Write in about 200 words about linear algebra applications.'))
  provider=AsyncMock(side_effect=[json.dumps([{'type':'mcq','answer':DRAFT}]),json.dumps(dict(approved=True,requirements_met=True,style_ok=True,grammar_ok=True))])
  with patch.object(main,'try_groq',provider),patch.object(main,'TEXT_MODELS',['writer','reviewer']),patch.object(main,'_groq_disabled_until',0):
   result=await main.solve_questions(main.PageContent(text=essay_task+'\nQuestion format: Extended writing.',url='https://sidus.net/modules/reflective-essay/1',practice_type='mcq',verify_answer=True,require_answer_agreement=True))
  self.assertTrue(result['answer_verified'])
  self.assertEqual(json.loads(result['results'])[0]['answer'],DRAFT)
