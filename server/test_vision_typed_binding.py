import json
import unittest
from unittest.mock import AsyncMock
from vision_images import cross_check_visual_answers, VisionUnconfirmedError

class TypedBindingTests(unittest.IsolatedAsyncioTestCase):
    async def test_typed_labels_are_rejected_before_verifier(self):
        complete=AsyncMock()
        with self.assertRaises(VisionUnconfirmedError):
            await cross_check_visual_answers([],json.dumps([{'type':'mcq','answer':'Option A: -1'}]),'test',complete,
                question_text='Read the initial index.\nFree response: return only the exact value.',require_agreement=True)
        complete.assert_not_awaited()

    async def test_signed_case_sensitive_typed_values_remain_exact(self):
        text='Read the exact output.\nFree response: return only the exact value.'
        for primary,check,valid in [('-1','-1',True),('-1','1',False),('NULL','null',False),('a  b','a b',False)]:
            with self.subTest(primary=primary,check=check):
                complete=AsyncMock(return_value=json.dumps({'readable':True,'answers':[{'id':1,'answer':check}]}))
                result=json.dumps([{'type':'mcq','answer':primary}])
                if valid:
                    self.assertEqual(await cross_check_visual_answers([],result,'test',complete,question_text=text,require_agreement=True),result)
                    self.assertNotIn('Option B',complete.await_args.args[0][0]['content'])
                else:
                    with self.assertRaises(VisionUnconfirmedError):
                        await cross_check_visual_answers([],result,'test',complete,question_text=text,require_agreement=True)

    async def test_complete_offscreen_code_context_reaches_checker_without_primary_answer(self):
        text='What happens if the left result is null?\nComplete code snippets:\nl = lca(root->left,p,q)\nr = lca(root->right,p,q)\nif(!l) return r\nreturn root\nSelect one answer.\nA. Return the left result\nB. Return the right result'
        complete=AsyncMock(return_value=json.dumps({'readable':True,'answers':[{'id':1,'answer':'Option B: Return the right result'}]}))
        await cross_check_visual_answers([{'role':'system','content':'Solve'},{'role':'user','content':text}],json.dumps([{'type':'mcq','answer':'Option B: Return the right result','reasoning':'PRIMARY_PRIVATE_REASON'}]),'test',complete,question_text=text,require_agreement=True)
        self.assertIn('offscreen',complete.await_args.args[0][0]['content'])
        self.assertIn(text,complete.await_args.args[0][1]['content'])
        self.assertNotIn('PRIMARY_PRIVATE_REASON',str(complete.await_args.args[0]))
