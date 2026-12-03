import json
import unittest
from unittest.mock import AsyncMock
from vision_images import reading_response_constraints,cross_check_text_answers,VisionUnconfirmedError

class KeywordTransformTests(unittest.IsolatedAsyncioTestCase):
    async def test_keyword_phrase_without_stated_word_limit_and_missing_keyword(self):
        text='Complete the second sentence using the given word so it means the same.\nQuestion format: phrase including the given word ABLE.'
        self.assertEqual(reading_response_constraints(text),(1,100,'ABLE'))
        self.assertEqual(reading_response_constraints('Q\nQuestion format: 2 to 5 words including the given word ABLE.'),(2,5,'ABLE'))
        answer='would not have been able to'
        provider=AsyncMock(return_value=json.dumps({'readable':True,'answers':[{'id':1,'answer':answer}]}))
        result=await cross_check_text_answers([{'role':'system','content':'Solve'},{'role':'user','content':text}],json.dumps([{'type':'mcq','answer':answer}]),provider,question_text=text,require_agreement=True)
        self.assertEqual(json.loads(result)[0]['answer'],answer)
        self.assertIn('only the missing phrase',provider.await_args.args[0][0]['content'])
        with self.assertRaises(VisionUnconfirmedError):
            await cross_check_text_answers([],json.dumps([{'type':'mcq','answer':'could not'}]),AsyncMock(return_value='{}'),question_text=text,require_agreement=True)
