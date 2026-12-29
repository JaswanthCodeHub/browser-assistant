const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {parseHTML}=require('linkedom');
const content=fs.readFileSync(`${__dirname}/content.js`,'utf8');

function background(activeId=7){
    let listener,captures=0,fetches=0;
    const chrome={alarms:{create(){},onAlarm:{addListener(){}}},runtime:{id:'ours',onInstalled:{addListener(){}},
        onMessage:{addListener(fn){listener=fn;}},getManifest:()=>({version:'test'})},
        tabs:{query:async()=>[{id:activeId}],captureVisibleTab(windowId,options,done){captures++;assert.equal(windowId,3);done('data:image/png;base64,fixture');}}};
    const ctx=vm.createContext({chrome,URL,importScripts(){},AbortSignal:{timeout:()=>({})},console,
        fetch:async()=>{fetches++;return {ok:true,status:200,text:async()=>'{"status":"ok"}'};}});
    vm.runInContext(fs.readFileSync(`${__dirname}/background.js`,'utf8'),ctx);
    const sender={id:'ours',url:'https://example.test',tab:{id:7,windowId:3,url:'https://example.test'}};
    const send=(request,from=sender)=>new Promise(resolve=>listener(request,from,resolve));
    return {send,sender,captures:()=>captures,fetches:()=>fetches};
}
test('screenshots are bound to the requesting active tab and window',async()=>{
    const h=background();assert.match((await h.send({action:'captureVisibleTab'})).dataUrl,/image\/png/);
    assert.equal(h.captures(),1);
    const other=background(99);assert.match((await other.send({action:'captureVisibleTab'})).error,/no longer active/);
    assert.equal(other.captures(),0);
});
test('untrusted messages and unexpected API methods cannot reach local APIs or screenshots',async()=>{
    const h=background();
    for(const request of [{action:'apiRequest',path:'/health',method:'DELETE'},
        {action:'apiRequest',path:'/missing',method:'POST'},null]){
        assert.ok((await h.send(request)).error);
    }
    assert.ok((await h.send({action:'captureVisibleTab'},{...h.sender,id:'other'})).error);
    assert.ok((await h.send({action:'apiRequest',path:'/health',method:'GET'},{...h.sender,id:'other'})).error);
    assert.equal(h.fetches(),0);assert.equal(h.captures(),0);
    assert.equal((await h.send({action:'apiRequest',path:'/health',method:'GET'},{id:'ours'})).ok,true);
});
test('a stationary collapsed-badge pointer press opens the panel despite root pointer capture',()=>{
    const {document,window}=parseHTML('<html><body><div id="root"><button class="assistant-tab collapsed"></button></div></body></html>');
    const root=document.querySelector('#root');const badge=root.querySelector('button');
    root.getBoundingClientRect=()=>({left:20,top:20});root.setPointerCapture=()=>{};
    let opens=0;
    const ctx=vm.createContext({root,window,dragState:{dragging:false},suppressNextClick:false,
        lifecycle:{signal:undefined},localStorage:{setItem(){}},setTimeout(){},setPanelPosition(){},openPanel(){opens++;},
        scheduleSurfaceTones(){}});
    const start=content.indexOf('    function initDrag()');
    vm.runInContext(content.slice(start,content.indexOf('    initDrag();',start)),ctx);ctx.initDrag();
    const event=(type,target,x)=>{const e=new window.Event(type,{bubbles:true,cancelable:true});e.clientX=x;e.clientY=20;e.pointerId=1;target.dispatchEvent(e);};
    event('pointerdown',badge,20);event('pointerup',root,20);
    assert.equal(opens,1);
    event('pointerdown',badge,20);event('pointermove',root,35);event('pointerup',root,35);
    assert.equal(opens,1);assert.equal(ctx.suppressNextClick,true);
    event('pointerdown',badge,20);event('pointercancel',root,20);
    assert.equal(opens,1);
});
test('answer rendering escapes untrusted markup and code copy preserves the exact source',async()=>{
    const {document}=parseHTML('<html><body><div id="results"></div></body></html>');
    let copied='', pasted=null;
    const ctx=vm.createContext({
        document,location:{origin:'https://learning.ccbp.in'},
        navigator:{clipboard:{writeText:async value=>{copied=value;}}},
        safeSendMessage:async msg=>{pasted=msg;return {ok:true,editor:'monaco'};},
        setTimeout(){},console,
    });
    let start=content.indexOf('    function renderFullResults(');
    vm.runInContext(content.slice(start,content.indexOf('    async function resumeAuthorizedQaAfterNavigation(',start)),ctx);
    const source='<script>alert("code")</script>';
    ctx.renderFullResults(document.querySelector('#results'),[
        {type:'mcq',question:'<img src=x onerror=alert(1)>',answer:'Option A: <b>safe</b>',reasoning:'<script>bad()</script>'},
        {type:'code',language:'javascript',code:source,title:'<b>Title</b>'}],'<img src=x>');
    assert.equal(document.querySelectorAll('img,script').length,0);
    assert.ok(document.querySelector('#results').textContent.includes(source));
    await document.querySelector('#copy-btn-1').onclick();assert.equal(copied,source);
    await document.querySelector('#paste-btn-1').onclick();
    assert.equal(pasted.action,'pasteEditorCode');assert.equal(pasted.code,source);
});
test('Vision overview responses render as a general question and answer',()=>{
    const {document}=parseHTML('<div id="results"></div>');
    const container=document.querySelector('#results');
    const ctx=vm.createContext({document});
    const start=content.indexOf('    function renderFullResults(');
    vm.runInContext(content.slice(start,content.indexOf('    function formatLanguageName(',start)),ctx);
    ctx.renderFullResults(container,[{
        type:'overview',title:'Model Parallelism Challenge',summary:'Choose the split.\nBuild a <notebook>.',
    }],'groq-vision');
    assert.equal(container.querySelector('.assistant-question-text').textContent,'Model Parallelism Challenge');
    assert.equal(container.querySelector('.assistant-answer-text').textContent,'Choose the split.\nBuild a <notebook>.');
    assert.equal(container.querySelector('notebook'),null);
    assert.equal(container.querySelector('.assistant-reasoning-text'),null);
});
test('Text Scan keeps long coding statements and excludes hidden executable data from its fallback',()=>{
    const {document,window}=parseHTML(`<html><head><title>Coding</title></head><body><main>CODING PRACTICE ${'x'.repeat(13000)} FINAL_INPUT_SENTINEL</main><script>PRIVATE_SCRIPT_SENTINEL</script><style>PRIVATE_STYLE_SENTINEL</style><div id="assistant-root">PRIVATE_ASSISTANT_SENTINEL</div></body></html>`);
    const ctx=vm.createContext({document,window,selectedMode:'code',console});
    let start=content.indexOf('    function extractSmartText(');
    vm.runInContext(content.slice(start,content.indexOf('    function openPanel(',start)),ctx);
    start=content.indexOf('    function detectPracticeType(');
    vm.runInContext(content.slice(start,content.indexOf('    function selectTab(',start)),ctx);
    assert.match(ctx.extractSmartText(),/FINAL_INPUT_SENTINEL/);
    assert.doesNotMatch(ctx.cleanBodyText(60000),/PRIVATE_/);
});
test('Text Scan recovers on the same tab after the backend starts',async()=>{
    const {document}=parseHTML('<div id="assistant-root"><span class="status-dot offline"></span></div>');
    const results=[],errors=[];
    let online=false;
    const ctx=vm.createContext({
        root:document.getElementById('assistant-root'),document,serverOnline:false,isScanning:false,isCollapsed:false,
        window:{},console:{log(){},error(){}},render(){},setLoading(){},updateScanControls(){},
        detectPracticeType:()=> 'auto',extractSmartText:()=> 'What is six plus seven?',
        prepareVisionQuestionContext:async()=>({url:'http://127.0.0.1:8000/practice'}),
        assertVisionQuestionCurrent:async()=>{},assertVerifiedScanAnswers(){},
        safeSendMessage:async()=>{
            if(!online)return {error:'Local server is offline.'};
            return {ok:true,status:200,data:{results:'[{"type":"mcq","answer":"13"}]'}};
        },
        displayResults:value=>results.push(value),showError:error=>errors.push(error),
    });
    const api=content.indexOf('    async function apiRequest(');
    vm.runInContext(content.slice(api,content.indexOf('    async function saveScanHistory(',api)),ctx);
    const status=content.indexOf('    // ── Server health check');
    vm.runInContext(content.slice(status,content.indexOf('    // Check once on load',status)),ctx);
    const general=content.indexOf('    function buildGeneralScanText(');
    vm.runInContext(content.slice(general,content.indexOf('    // ── Panel open/close helpers',general)),ctx);
    const scan=content.indexOf('    async function scanPage(');
    vm.runInContext(content.slice(scan,content.indexOf('    // ── Helpers',scan)),ctx);
    await ctx.scanPage();
    assert.match(errors[0],/offline/i);
    online=true;
    await ctx.scanPage();
    assert.equal(results[0]?.[0].answer,'13');
    assert.equal(ctx.serverOnline,true);
    assert.equal(ctx.root.querySelector('.status-dot').getAttribute('title'),'Server online');
});

test('coding Text Scan sends the identified problem and starter and requires review', async()=>{
    const codingQuestion={text:'Read n.\nSample Input 1\n3\nSample Output 1\n6',language:'python',editorSelector:'#code',signature:'one'};
    const context={url:'https://example.test/coding',question:null,codingQuestion};
    const requests=[], shown=[], errors=[];
    let reviewed=false;
    const ctx=vm.createContext({
        isScanning:false,isCollapsed:false,window:{},console:{log(){},error(){}},render(){},setLoading(){},updateScanControls(){},
        detectPracticeType:()=> 'auto',prepareVisionQuestionContext:async()=>context,assertVisionQuestionCurrent:async()=>{},
        getAuthorizedQuestion:()=>codingQuestion,assertVerifiedScanAnswers(){},
        safeSendMessage:async({operation,selector})=>{assert.equal(operation,'read');assert.equal(selector,'#code');return {ok:true,value:'def solve(n):\n    pass'};},
        apiRequest:async(_path,_method,body)=>{
            requests.push(body);
            return {ok:true,data:{code_reviewed:reviewed,results:'[{"type":"code","code":"print(6)"}]'}};
        },
        displayResults:value=>shown.push(value),showError:error=>errors.push(error),
    });
    const scan=content.indexOf('    async function scanPage(');
    vm.runInContext(content.slice(scan,content.indexOf('    // ── Helpers',scan)),ctx);
    await ctx.scanPage();
    assert.match(errors[0],/could not be verified/);
    reviewed=true;
    await ctx.scanPage();
    assert.equal(shown[0][0].code,'print(6)');
    for (const request of requests) {
        assert.equal(request.text,`${codingQuestion.text}\nCurrent code:\ndef solve(n):\n    pass`);
        assert.equal(request.starter_code,'def solve(n):\n    pass');
        assert.equal(request.review_before_submit,true);
    }
});
test('Stop cancels automation even when site session storage is unavailable',()=>{
    const automation={runId:1,running:true,paused:true,batch:{},pendingNavigation:true};
    const ctx=vm.createContext({window:{},automation,sessionStorage:{removeItem(){throw Error('Storage blocked');}},updateAutomationUI(){}});
    const start=content.indexOf('    function stopAutomation(');
    vm.runInContext(content.slice(start,content.indexOf('    async function waitWhilePaused(',start)),ctx);
    ctx.stopAutomation();assert.equal(automation.running,false);assert.equal(automation.runId,2);
    assert.equal(automation.state,'STOPPED');assert.equal(automation.batch,null);
});
for(const fails of [false,true])test(`bounded API keepalive is cleaned up after ${fails?'failure':'success'}`,async()=>{
    let listener,pulse,finish,pings=0,cleared=0,fetches=0;
    const ctx=vm.createContext({URL,console,importScripts(){},AbortSignal:{timeout:()=>({})},
        setInterval(fn,ms){assert.equal(ms,25000);pulse=fn;return 42;},clearInterval(id){assert.equal(id,42);cleared++;},
        setTimeout(fn){fn();},
        fetch:()=>++fetches>1 ? Promise.reject(Error('offline')) : new Promise((resolve,reject)=>{finish=()=>fails?reject(Error('offline')):resolve({ok:true,status:200,text:async()=>'{"results":"[]"}'});}),
        chrome:{alarms:{create(){},onAlarm:{addListener(){}}},runtime:{id:'ours',getPlatformInfo(done){pings++;done();},
            onInstalled:{addListener(){}},onMessage:{addListener(fn){listener=fn;}}}}});
    vm.runInContext(fs.readFileSync(`${__dirname}/background.js`,'utf8'),ctx);
    const response=new Promise(resolve=>listener({action:'apiRequest',path:'/solve',method:'POST',body:{}},{id:'ours'},resolve));
    await Promise.resolve();
    pulse();assert.equal(pings,1);finish();await response;
    for(let i=0;i<5;i++)await Promise.resolve();
    assert.equal(cleared,1);
    assert.equal(fetches,fails?2:1);
});
