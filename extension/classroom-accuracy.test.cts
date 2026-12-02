const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync(`${__dirname}/content.js`,'utf8');
function load(ctx,start,end){vm.runInContext(source.slice(source.indexOf(start),source.indexOf(end,source.indexOf(start))),ctx);}

function runner({agreement,quiz=true,snippets=false,optionTexts=['First answer','Second answer'],failureCode}={}) {
    const pathname=`/primitive-coding/${quiz?'quiz':'practice'}/fixture/question`;
    const location={origin:'https://learning.ccbp.in',pathname,href:'https://learning.ccbp.in'+pathname};
    const automation={running:false,runId:0,processed:new Set()};
    const requests=[];
    let clicks=0,submits=0,snapshots=0;
    const options=optionTexts.map((text,index)=>({index,text,input:{click(){clicks++;}}}));
    const question={signature:'classroom-fixture',text:'What does this program print?',selectionType:'single',options};
    const fullCode='def f():\n    if True:\n        return "OFFSCREEN_TAIL"\nprint(f())';
    const adapter={id:'semantic-mcq',isComplete:()=>false};
    const ctx=vm.createContext({location,window:{location},document:{querySelector:()=>snippets?{}:null},automation,
        updateAutomationUI(){},getAutomationContext:()=>({mode:'FULL',target:{id:'ccbp-learning-practice'}}),
        getAutomationAdapter:()=>adapter,automationPolicy:{canExecute:()=>true},getAuthorizedQuestion:()=>question,
        normalizeAutomationText:value=>value.replace(/\s+/g,' ').trim(),waitWhilePaused:async()=>automation.running,
        readMcqSnippetSnapshot:async()=>{snapshots++;return {ok:true,sources:[fullCode],editorSources:[fullCode]};},
        requestPracticeAnswer:async(_question,_runId,path,body)=>{
            requests.push({path,body});
            if(failureCode)throw Object.assign(new Error('Independent solve disagreed'),{code:failureCode});
            return {data:{answer_verified:true,answer_agreement:agreement,
                results:JSON.stringify([{type:'mcq',answer:'Option A: '+optionTexts[0]}])}};
        },
        waitForOptionSelection:async()=>question,
        waitForQuestionSubmit:async()=>({button:{}}),
        submitPracticeAnswer:async()=>{submits++;automation.running=false;automation.state='COMPLETED';return true;},
        stopAutomation:state=>{automation.running=false;automation.state=state;},
    });
    load(ctx,'    function isClassQuizRoute(','    let lastObservedAutomationUrl');
    load(ctx,'    function hasSameQuestionOptions(','    function getAuthorizedQuestion(');
    load(ctx,'    function answerIndexesFromResult(','    function updateAutomationUI(');
    load(ctx,'    async function continueAfterUnverifiedQuestion(','    async function solveCompoundQuestion(');
    load(ctx,'    async function startPracticeAutomation(','    async function readMcqSnippetSnapshot(');
    return {ctx,automation,requests,fullCode,counts:()=>({clicks,submits,snapshots})};
}

for(const agreement of [undefined,false,true])test(`single-choice classroom automation requires agreement (${agreement})`,async()=>{
    const h=runner({agreement});await h.ctx.startPracticeAutomation();
    assert.equal(h.requests.length,1);
    assert.equal(h.requests[0].body.require_answer_agreement,true);
    if(agreement){assert.equal(h.counts().clicks,1);assert.equal(h.counts().submits,1);}
    else {
        assert.equal(h.automation.state,'PAUSED');
        assert.match(h.automation.error,/independent agreement before selection/);
        assert.equal(h.counts().clicks,0);assert.equal(h.counts().submits,0);
    }
});

test('ordinary single-choice practice keeps its existing verification behavior',async()=>{
    const h=runner({quiz:false});await h.ctx.startPracticeAutomation();
    assert.equal(h.requests[0].body.require_answer_agreement,false);
    assert.equal(h.counts().submits,1);
});

test('classroom quiz hydrates and rechecks full Ace models with line breaks before submitting',async()=>{
    const h=runner({agreement:true,snippets:true});await h.ctx.startPracticeAutomation();
    assert.equal(h.counts().snapshots,2);
    assert.match(h.requests[0].body.text,/Complete code snippets:/);
    assert.ok(h.requests[0].body.text.includes(h.fullCode));
    assert.equal(h.counts().submits,1);
});

test('multiline code options keep their indentation in the classroom request and exact answer mapping',async()=>{
    const optionTexts=['if True:\n    print("A")','if True:\nprint("A")'];
    const h=runner({agreement:true,snippets:true,optionTexts});await h.ctx.startPracticeAutomation();
    assert.ok(h.requests[0].body.text.includes('A. '+optionTexts[0]+'\nB. '+optionTexts[1]));
    assert.equal(h.counts().clicks,1);assert.equal(h.counts().submits,1);
});

for(const failureCode of ['answer_unconfirmed','vision_unconfirmed'])test(`classroom ${failureCode} pauses without skipping or selecting`,async()=>{
    const h=runner({failureCode});await h.ctx.startPracticeAutomation();
    assert.equal(h.automation.state,'PAUSED');assert.equal(h.automation.completed,0);
    assert.equal(h.automation.deferredQuestions.size,0);
    assert.match(h.automation.error,/no unconfirmed answer was submitted/);
    assert.equal(h.counts().clicks,0);assert.equal(h.counts().submits,0);
});

test('authorized question keeps code indentation while identity normalizes whitespace',()=>{
    const location={origin:'https://learning.ccbp.in',pathname:'/primitive-coding/quiz/a/b'};
    const raw={text:'What is printed?\ndef f():\n    return 7\nprint(f())',selectionType:'single',
        options:[{text:'if True:\n    print("A")'},{text:'if True:\nprint("A")'}]};
    const ctx=vm.createContext({window:{location},document:{},getAutomationContext:()=>({mode:'FULL'}),
        getAutomationAdapter:()=>({getQuestion:()=>raw}),automationPolicy:{canExecute:()=>true}});
    load(ctx,'    function normalizeAutomationText(','    const AUTO_RESUME_KEY');
    const question=ctx.getAuthorizedQuestion();
    assert.equal(question.text,raw.text);
    assert.equal(question.options[0].text,raw.options[0].text);
    assert.equal(question.options[1].text,raw.options[1].text);
    load(ctx,'    function answerIndexesFromResult(','    function updateAutomationUI(');
    assert.deepEqual(Array.from(ctx.answerIndexesFromResult([{answer:'Option B: '+raw.options[1].text}],question)),[1]);
    assert.deepEqual(Array.from(ctx.answerIndexesFromResult([{answer:'Option A: '+raw.options[1].text}],question)),[]);
    assert.ok(!question.signature.includes('\n'));
});
