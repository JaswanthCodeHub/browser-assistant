const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const content=fs.readFileSync(`${__dirname}/content.js`,'utf8');

function setup({changed=false,raw=false,code=false,mismatch=false,agreement=true,illustrated=true,inlineCode=false,rejection}={}) {
    const question={text:'Budget 4000: rent and entertainment combined?',identityText:'Budget 4000: rent and entertainment combined?',
        selectionType:'single',options:[{text:'1400'},{text:'2800 BELOW_VIEWPORT_SENTINEL'}]};
    if(inlineCode)question.text+='\nInline code: answer = 2 + 2\nif answer == 4:\n    print("INLINE_CODE_SENTINEL")';
    let current=question;
    const requests=[],errors=[],displayed=[],captures=[];
    const journalCountdownBadge={style:{visibility:''}};
    const ctx=vm.createContext({window:{BrowserAssistantQuestionVisuals:{
        nodes:()=>code||!illustrated?[]:[{}],fingerprint:()=> 'chart-unchanged',requireBackend:async()=>{},
        capture:async()=>({images:['data:image/png;base64,FULL_CHART','data:image/png;base64,FULL_LEGEND'],fingerprint:'chart-unchanged'})}},
        location:{href:'https://learning.ccbp.in/primitive-coding/practice/a/b',origin:'https://learning.ccbp.in'},
        document:{querySelector:()=>code?{}:null},root:{style:{visibility:''}},journalCountdownBadge,panelToken:'',selectedMode:'auto',isScanning:false,isCollapsed:false,
        getAuthorizedQuestion:()=>current,hasSameQuestionOptions:(before,after)=>before===after,
        render(){},setLoading(){},updateScanControls(){},detectPracticeType:()=> 'mcq',requestAnimationFrame:fn=>fn(),console:{error(){},log(){},info(){}},
        safeSendMessage:async request=>{captures.push(request.action);
            if(request.action==='captureVisibleTab')assert.equal(journalCountdownBadge.style.visibility,'hidden');
            return request.action==='mcqSnippets'
            ?{ok:true,sources:['SELECT * FROM book WHERE title LIKE "%harry%"; FULL_SQL_TAIL'],editorSources:['FULL_SQL_TAIL']}
            :{dataUrl:'data:image/png;base64,SCREEN'};},
        browserAssistantCacheMcqSnippets(){question.options[1].text='SELECT * FROM book FULL_SQL_TAIL';},
        apiRequest:async(path,method,body)=>{requests.push({path,method,body});if(changed)current={...question,text:'Different question'};
            if (requests.length === 1 && rejection) return {ok:false,status:422,data:{detail:rejection}};
            const answer=`Option ${mismatch?'A':'B'}: ${question.options[1].text}`;
            return {ok:true,data:{provider:'test [cross-checked]',answer_verified:true,
                ...(agreement==='missing'?{}:{answer_agreement:agreement}),
                results:raw?'Option B: 2800':JSON.stringify([{type:'mcq',answer}])}};},
        displayResults:(...args)=>displayed.push(args),showError:error=>errors.push(error),clearTimeout(){},
    });
    vm.runInContext(fs.readFileSync(`${__dirname}/answer-requests.js`,'utf8'),ctx);
    vm.runInContext(content.slice(content.indexOf('    function mcqTextWithFullSnippets('),content.indexOf('    async function readMcqSnippetSnapshot(')),ctx);
    vm.runInContext(content.slice(content.indexOf('    function answerIndexesFromResult('),content.indexOf('    function updateAutomationUI(')),ctx);
    vm.runInContext(content.slice(content.indexOf('    async function visionScan('),content.indexOf('    // ── Page text scan')),ctx);
    vm.runInContext(content.slice(content.indexOf('    async function scanPage('),content.indexOf('    // ── Helpers')),ctx);
    return {ctx,requests,errors,displayed,captures};
}

test('unreadable text tries Vision once for the same question', async()=>{
    const h=setup({illustrated:false,rejection:{code:'no_readable_question',message:'No readable text'}});
    await h.ctx.scanPage();
    assert.deepEqual(h.requests.map(request=>request.path),['/solve','/solve-vision']);
    assert.equal(h.requests[1].body.text,h.requests[0].body.text);
    assert.deepEqual(h.captures,['captureVisibleTab']);
    assert.equal(h.displayed.length,1);
    assert.equal(h.ctx.isScanning,false);
});

test('a changed question stops the unreadable-text fallback before capture', async()=>{
    const h=setup({illustrated:false,changed:true,rejection:{code:'no_readable_question',message:'No readable text'}});
    await h.ctx.scanPage();
    assert.equal(h.requests.length,1);
    assert.deepEqual(h.captures,[]);
    assert.match(h.errors[0],/Question or illustration changed/);
});

test('validation errors and unconfirmed answers remain visible without a fallback scan', async()=>{
    for (const [rejection, expected] of [
        [[{loc:['body','text'],msg:'Field required',input:{text:'PRIVATE_INPUT'}}], /text: Field required/],
        [{code:'answer_unconfirmed',message:'Review all displayed options'}, /Review all displayed options/],
    ]) {
        for (const illustrated of [false,true]) {
            const h=setup({illustrated,rejection});
            await h.ctx.scanPage();
            assert.equal(h.requests.length,1);
            assert.equal(h.displayed.length,0);
            assert.match(h.errors[0],expected);
            assert.doesNotMatch(h.errors[0],/PRIVATE_INPUT/);
        }
    }
});

test('an illustrated text scan does not repeat a failed Vision request', async()=>{
    const h=setup({rejection:{code:'no_readable_question',message:'No readable question'}});
    await h.ctx.scanPage();
    assert.deepEqual(h.requests.map(request=>request.path),['/solve-vision']);
    assert.match(h.errors[0],/No readable question/);
});

test('manual Vision sends the complete chart and below-viewport options without a cropped screenshot',async()=>{
    const h=setup();await h.ctx.visionScan();
    assert.equal(h.errors.length,0);assert.equal(h.displayed.length,1);
    assert.equal(h.captures.length,0);
    assert.match(h.requests[0].body.text,/B\. 2800 BELOW_VIEWPORT_SENTINEL/);
    assert.equal(h.requests[0].body.image,'data:image/png;base64,FULL_CHART');
    assert.deepEqual(Array.from(h.requests[0].body.images),['data:image/png;base64,FULL_LEGEND']);
    assert.equal(h.requests[0].body.practice_type,'mcq');
    assert.equal(h.requests[0].body.verify_answer,true);
    assert.equal(h.requests[0].body.require_answer_agreement,true);
});

test('manual Vision does not display a stale result after the question changes',async()=>{
    const h=setup({changed:true});await h.ctx.visionScan();
    assert.equal(h.displayed.length,0);assert.match(h.errors[0],/Question or illustration changed/);
});

test('Vision never fabricates an answer by extracting a letter from malformed output',async()=>{
    const h=setup({raw:true});await h.ctx.visionScan();
    assert.equal(h.displayed.length,0);assert.match(h.errors[0],/invalid answer format/);
});

test('manual Vision withholds a result when its letter and displayed option conflict',async()=>{
    const h=setup({mismatch:true});await h.ctx.visionScan();
    assert.equal(h.displayed.length,0);assert.match(h.errors[0],/did not match the displayed options/);
});

test('manual Vision hydrates full code options before requesting an answer and rechecks them',async()=>{
    const h=setup({code:true});await h.ctx.visionScan();
    assert.equal(h.errors.length,0);assert.equal(h.displayed.length,1);
    assert.match(h.requests[0].body.text,/Complete code snippets:/);
    assert.match(h.requests[0].body.text,/B\. SELECT \* FROM book FULL_SQL_TAIL/);
    assert.equal(h.captures.filter(action=>action==='mcqSnippets').length,3);
    assert.equal(h.ctx.journalCountdownBadge.style.visibility,'');
});

for(const scan of ['Text Scan','Vision Scan','Text Scan with diagram'])for(const agreement of ['missing',false,true]) {
    test(`${scan} single-choice answer requires independent agreement (${agreement})`,async()=>{
        const h=setup({agreement,illustrated:scan!=='Text Scan'});
        if(scan==='Vision Scan')await h.ctx.visionScan();else await h.ctx.scanPage();
        assert.equal(h.requests.length,1);
        assert.equal(h.requests[0].path,scan==='Text Scan'?'/solve':'/solve-vision');
        assert.equal(h.requests[0].body.verify_answer,true);
        assert.equal(h.requests[0].body.require_answer_agreement,true);
        assert.equal(h.displayed.length,agreement===true?1:0);
        if(agreement===true)assert.equal(h.errors.length,0);
        else assert.match(h.errors[0],/independent.*agreement|agreement.*required/i);
    });
}

test('manual scan context retains inline/pre code when identity omits the snippet and no editor snapshot exists',async()=>{
    const h=setup({inlineCode:true,illustrated:false});
    const context=await h.ctx.prepareVisionQuestionContext();
    assert.match(context.text,/Inline code: answer = 2 \+ 2\nif answer == 4:\n    print\("INLINE_CODE_SENTINEL"\)/);
    assert.equal(h.captures.length,0);
    await h.ctx.scanPage();
    assert.equal(h.displayed.length,1);
    assert.match(h.requests[0].body.text,/INLINE_CODE_SENTINEL/);
});

test('manual scans keep inline inputs when a full editor snapshot is also attached',async()=>{
    const h=setup({inlineCode:true,code:true,illustrated:false});
    await h.ctx.scanPage();
    assert.equal(h.errors.length,0);assert.equal(h.displayed.length,1);
    assert.match(h.requests[0].body.text,/INLINE_CODE_SENTINEL/);
    assert.match(h.requests[0].body.text,/Complete code snippets:[\s\S]*FULL_SQL_TAIL/);
});

test('without a complete replacement snapshot the original question context is retained',()=>{
    const h=setup();
    const question={text:'What is printed?\nprint("ORIGINAL_SOURCE")',promptText:'What is printed?'};
    assert.equal(h.ctx.mcqTextWithFullSnippets(question,{sources:[]}),question.text);
    assert.equal(h.ctx.mcqTextWithFullSnippets(question,{sources:['print("FULL_SOURCE")']}),
        'What is printed?\nComplete code snippets:\nprint("FULL_SOURCE")');
});
