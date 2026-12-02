const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {createHash,webcrypto} = require('node:crypto');
const id = '11111111-2222-4333-8444-555555555555';
const origin = 'https://learning.ccbp.in';
const url = `${origin}/question/${id}`;

test('IDE lookup focuses only the matching workspace for the requesting question', async () => {
    const updates = [];
    let listener;
    const chrome = {runtime:{id:'assistant',onInstalled:{addListener(){}},onMessage:{addListener(fn){listener=fn;}}},
        alarms:{create(){},onAlarm:{addListener(){}}},
        tabs:{query:async query=>{
            assert.equal(query.windowId,5);
            return [{id:1,url:`${origin}/ide/OLD?q_id=other`},
                {id:2,url:`https://example.test/ide/WRONG?q_id=${id}`},
                {id:3,url:`${origin}/ide/WORKSPACE?q_id=${id}`}];
        },update:async (tabId,options)=>updates.push([tabId,options.active])}};
    const ctx = vm.createContext({chrome,URL,importScripts(){}});
    vm.runInContext(fs.readFileSync(`${__dirname}/background.js`,'utf8'),ctx);
    const ask = sender => new Promise(resolve=>listener({action:'focusOnlineIde'},sender,resolve));
    const sender = {id:'assistant',url,tab:{id:9,windowId:5,url}};
    assert.equal((await ask(sender)).found,true);
    assert.equal((await ask({...sender,frameId:2})).ok,false);
    assert.deepEqual(updates,[[3,true]]);
});

for (const existing of [true,false]) test(`IDE Start ${existing ? 'reuses the existing tab' : 'opens the portal IDE once'} and inspects the target before generation`, async () => {
    let clicks=0;
    let finishInitialLookup;
    const initialLookup = new Promise(resolve => { finishInitialLookup = resolve; });
    let firstLookup = true;
    const requests=[],displayed=[];
    const automation={runId:0};
    const question={title:'Cricket Team',text:'Implement API 1 and API 5.',workspace:'EXAMPLE5A1',targetFile:'app.js',button:{click(){clicks++;}}};
    const actions=[];
    const ctx=vm.createContext({location:{href:url},document:{},automation,crypto:webcrypto,TextEncoder,getAutomationContext:()=>({}),window:{BrowserAssistantCoding:{getOnlineIdeQuestion:()=>question}},
        setTimeout:fn=>fn(),updateAutomationUI(){},waitWhilePaused:async()=>true,
        safeSendMessage:async message=>{
            actions.push(message.action);
            if (firstLookup) { firstLookup = false; await initialLookup; }
            if(message.action==='inspectOnlineIde')return {ok:true,targetFile:'app.js',source:''};
            return {ok:true,found:existing || clicks>0};
        },
        apiRequest:async(path,method,body)=>{
            requests.push({path,method,body});
            assert.equal(actions.at(-1),'inspectOnlineIde');
            return {ok:true,data:{results:JSON.stringify([{type:'code',language:'javascript',code:'module.exports = app'}])}};
        },stopAutomation(state){automation.state=state;automation.runId++;},displayResults:result=>displayed.push(result)});
    const source=fs.readFileSync(`${__dirname}/content.js`,'utf8');
    vm.runInContext(source.slice(source.indexOf('    async function runOnlineIdeAutomation('),source.indexOf('    async function startPracticeAutomation(')),ctx);
    const run = ctx.runOnlineIdeAutomation(question);
    assert.equal(requests.length,0,'No answer request starts before the correct IDE file is inspected');
    finishInitialLookup();
    await run;
    assert.equal(clicks,existing ? 0 : 1);
    assert.equal(requests.length,1);
    assert.equal(requests[0].body.language,'javascript');
    assert.match(requests[0].body.text,/API 5/);
    assert.equal(automation.state,'CODE_READY');
    assert.equal(displayed[0][0].title,'app.js');
});

test('ambiguous IDE target pauses without generating or writing code',async()=>{
    let requests=0,writes=0;
    const automation={runId:0};
    const ctx=vm.createContext({location:{href:url},automation,crypto:webcrypto,TextEncoder,
        getAutomationContext:()=>({}),setTimeout:fn=>fn(),updateAutomationUI(){},waitWhilePaused:async()=>true,
        safeSendMessage:async message=>{
            if(message.action==='focusOnlineIde')return {ok:true,found:true};
            if(message.action==='inspectOnlineIde')return {ok:false,error:'Multiple JavaScript files are available. Select the required file.'};
            writes++;return {ok:false};
        },apiRequest:async()=>{requests++;},stopAutomation(state){automation.state=state;automation.runId++;}});
    const source=fs.readFileSync(`${__dirname}/content.js`,'utf8');
    vm.runInContext(source.slice(source.indexOf('    async function runOnlineIdeAutomation('),source.indexOf('    async function startPracticeAutomation(')),ctx);
    await ctx.runOnlineIdeAutomation({title:'Read Directory',text:'Read docs.',workspace:'NJSCP1NORB'});
    assert.equal(automation.state,'ERROR');assert.match(automation.error,/Multiple JavaScript files/);
    assert.equal(requests,0);assert.equal(writes,0);
});

test('multiple explicitly required files stop before opening an IDE or generating code',async()=>{
    const automation={runId:0};
    let actions=0,requests=0;
    const ctx=vm.createContext({location:{href:url},automation,
        updateAutomationUI(){},safeSendMessage:async()=>{actions++;},apiRequest:async()=>{requests++;},
        stopAutomation(state){automation.state=state;automation.runId++;}});
    const source=fs.readFileSync(`${__dirname}/content.js`,'utf8');
    vm.runInContext(source.slice(source.indexOf('    async function runOnlineIdeAutomation('),source.indexOf('    async function startPracticeAutomation(')),ctx);
    await ctx.runOnlineIdeAutomation({title:'Two scripts',text:'Write first.js and edit second.js.',workspace:'NJSCP1NORB',targetFileAmbiguous:true});
    assert.equal(automation.state,'ERROR');assert.match(automation.error,/several JavaScript files/);
    assert.equal(actions,0);assert.equal(requests,0);
});

test('unsupported explicitly required IDE path stops before opening or generating code',async()=>{
    const automation={runId:0};
    let actions=0,requests=0;
    const ctx=vm.createContext({location:{href:url},automation,
        updateAutomationUI(){},safeSendMessage:async()=>{actions++;},apiRequest:async()=>{requests++;},
        stopAutomation(state){automation.state=state;automation.runId++;}});
    const source=fs.readFileSync(`${__dirname}/content.js`,'utf8');
    vm.runInContext(source.slice(source.indexOf('    async function runOnlineIdeAutomation('),source.indexOf('    async function startPracticeAutomation(')),ctx);
    await ctx.runOnlineIdeAutomation({title:'Nested script',text:'Write src/index.js using Node.js.',workspace:'NJSCP1NORB',targetFileUnsupported:true});
    assert.equal(automation.state,'ERROR');assert.match(automation.error,/nested path or unsupported JavaScript filename/);
    assert.equal(actions,0);assert.equal(requests,0);
});

for(const inspected of [{ok:true,targetFile:'other.js',source:''},{ok:true,targetFile:'script.js\n',source:''},{ok:true,alreadyPassed:true}])test(`IDE inspection safely handles ${inspected.alreadyPassed?'an already passed workspace':'a conflicting target '+JSON.stringify(inspected.targetFile)}`,async()=>{
    let requests=0,writes=0;
    const automation={runId:0};
    const ctx=vm.createContext({location:{href:url},automation,crypto:webcrypto,TextEncoder,
        setTimeout:fn=>fn(),updateAutomationUI(){},waitWhilePaused:async()=>true,
        safeSendMessage:async message=>{
            if(message.action==='focusOnlineIde')return {ok:true,found:true};
            if(message.action==='inspectOnlineIde')return inspected;
            writes++;return {ok:false};
        },apiRequest:async()=>{requests++;},stopAutomation(state){automation.state=state;automation.runId++;}});
    const source=fs.readFileSync(`${__dirname}/content.js`,'utf8');
    vm.runInContext(source.slice(source.indexOf('    async function runOnlineIdeAutomation('),source.indexOf('    async function startPracticeAutomation(')),ctx);
    await ctx.runOnlineIdeAutomation({title:'Script',text:'Write script.js.',workspace:'NJSCP1NORB',targetFile:'script.js'});
    assert.equal(automation.state,inspected.alreadyPassed?'ALREADY_SOLVED':'ERROR');
    assert.equal(requests,0);assert.equal(writes,0);
});

function ideFixture({existingCode='',idle=true,allowPaste=true,saved=true,editorFolder='coding-practice-5a',firstVisibleLine='1',filename='app.js',files=[filename],modelApi=false,readOnly=false,modelUri=null}={}) {
    const workspace = 'EXAMPLE5A1';
    const token = '83e3d6bd-27c2-4a73-b74c-29c4b53f1ae4';
    const marker = `BA_RESULT_${token}`;
    const report = `${origin}/ide-coding-submission/${id}/bcc0709e-fea6-421e-a46b-fcb119910fe2`;
    const prompt = `nxtwave@${workspace}:~/nodejs/coding-practices/coding-practice-5a$`;
    const output = {children:[{textContent:idle ? prompt : 'Running Tests ...'}]};
    let command, enter=0, editorCode=existingCode, now=0;
    const events=[];
    const input = {getClientRects:()=>[{}],closest:()=>({querySelector:()=>output}),focus(){document.activeElement=input;},
        dispatchEvent(event){
            if(event.type==='paste') {
                events.push('terminal paste');
                command=event.clipboardData.value;
                output.children=[{textContent:prompt+command}];
            } else if(event.key==='Enter') {
                enter++;
                events.push('terminal enter');
                output.children=(saved
                    ? ['All test cases passed',`Open Submission URL : ${report}`,`${marker}:0`,prompt]
                    : [`BA_APP_JS_NOT_SAVED_${token}`,`${marker}:1`,prompt]).map(textContent=>({textContent}));
            }
        }};
    let opened=false;
    const fileNodes = files.map(name=>({getClientRects:()=>[{}],getAttribute:()=>name,click(){opened=true;events.push('open '+name);}}));
    const editorInput = {
        focus(){document.activeElement=editorInput;},
        dispatchEvent(event){
            assert.equal(event.type,'paste');
            assert.equal(event.composed,true,'editor paste reaches the IDE clipboard guard across shadow DOM');
            events.push('editor paste');
            if (allowPaste) editorCode=event.clipboardData.value;
        },
    };
    const rendered = {get textContent(){return editorCode;},querySelector:()=>({}),querySelectorAll:()=>[{}]};
    const editor = {getClientRects:()=>[{}],getAttribute:()=> `file:///home/work/code/${editorFolder}/${filename}`,
        querySelector:selector=>selector==='textarea.inputarea' ? editorInput : rendered,
        querySelectorAll:()=>[{textContent:firstVisibleLine}]};
    const document = {visibilityState:'visible',querySelectorAll(selector){
        if(selector.startsWith('.xterm')) return [input];
        if(selector==='div[title]') return fileNodes;
        if(selector===`div[title="${filename}"]`) return fileNodes.filter(file=>file.getAttribute('title')===filename);
        if(selector.startsWith('.monaco-editor')) return opened ? [editor] : [];
        return [];
    }};
    const model={getValue:()=>editorCode,getFullModelRange:()=>({}),uri:{toString:()=>modelUri || `file:///home/work/code/${editorFolder}/${filename}`}};
    const instance={getDomNode:()=>editor,getModel:()=>model,getOption:()=>readOnly,pushUndoStop(){events.push('undo boundary');},
        executeEdits(_source,edits){events.push('model edit');if(allowPaste)editorCode=edits[0].text;}};
    const mockWindow=modelApi?{monaco:{editor:{getEditors:()=>[instance],getModels:()=>[model],EditorOption:{readOnly:1}}}}:{};
    const ctx=vm.createContext({window:mockWindow,document,location:{origin:'https://ide.ccbp.in',pathname:`/playground/${workspace}`},
        TextEncoder,crypto:webcrypto,Date:{now:()=>now},setTimeout:(fn,ms)=>{now+=ms;fn();},
        DataTransfer:class{setData(type,value){this.value=value;}},
        ClipboardEvent:class{constructor(type,options){Object.assign(this,{type},options);}},
        KeyboardEvent:class{constructor(type,options){Object.assign(this,{type},options);}}});
    vm.runInContext(fs.readFileSync(`${__dirname}/editor-bridge.js`,'utf8'),ctx);
    const rawRun=(action,code,targetFile,expected)=>ctx.browserAssistantOnlineIde(action,workspace,id,token,code,targetFile,expected);
    const run=async(action,code,targetFile,expected)=>{
        if(action==='runOnlineIde' && targetFile===undefined && expected===undefined) {
            const inspected=await rawRun('inspectOnlineIde');
            if(!inspected.ok || inspected.alreadyPassed)return inspected;
            return rawRun(action,code,inspected.targetFile,inspected.source);
        }
        return rawRun(action,code,targetFile,expected);
    };
    return {run,rawRun,report,output,events,
        command:()=>command,entered:()=>enter,editorCode:()=>editorCode,changeCode:value=>{editorCode=value;}};
}

test('IDE automation pastes source into app.js and only sends a saved-file check and grading command to the terminal', async () => {
    const ide = ideFixture();
    const source = 'const value = "$(echo test)";\nmodule.exports = value;';
    const result = await ide.run('runOnlineIde',source.replace('\n','\r\n'));
    assert.equal(result.started,true);
    assert.deepEqual(ide.events,['open app.js','open app.js','editor paste','terminal paste','terminal enter']);
    assert.equal(ide.editorCode(),source);
    assert.equal(ide.entered(),1);
    assert.doesNotMatch(ide.command(),/echo test|module\.exports|node -e|writeFile/);
    assert.ok(!ide.command().includes(Buffer.from(source).toString('base64')));
    assert.ok(ide.command().includes(createHash('sha256').update(source).digest('hex')));
    assert.match(ide.command(),/if .*sha256sum --check --status; then node --check app\.js && ccbp submit EXAMPLE5A1;/);
    assert.equal((await ide.run('onlineIdeStatus')).url,ide.report);
    assert.equal((await ide.run('onlineIdeStatus')).passed,true);
    ide.output.children.shift();
    assert.equal((await ide.run('onlineIdeStatus')).passed,false);
    assert.equal((await ide.run('runOnlineIde',source)).ok,false);
    assert.equal(ide.entered(),1);
});

test('IDE automation leaves existing or unconfirmed editor content and a busy terminal alone', async () => {
    for(const settings of [{existingCode:'const userCode = true'},{idle:false},{editorFolder:'other'},{firstVisibleLine:'12'}]) {
        const ide=ideFixture(settings);
        assert.equal((await ide.run('runOnlineIde','module.exports = 1')).ok,false);
        assert.equal(ide.editorCode(),settings.existingCode ?? '');
        assert.ok(!ide.events.includes('editor paste'));
        assert.equal(ide.command(),undefined);
        assert.equal(ide.entered(),0);
    }
});

test('a blocked editor paste never falls back to the terminal', async () => {
    const ide=ideFixture({allowPaste:false});
    const result=await ide.run('runOnlineIde','module.exports = 1');
    assert.match(result.error,/did not confirm the paste into app\.js/);
    assert.deepEqual(ide.events,['open app.js','open app.js','editor paste']);
    assert.equal(ide.editorCode(),'');
});

test('an unconfirmed autosave produces a save error instead of a grading result', async () => {
    const ide=ideFixture({saved:false});
    await ide.run('runOnlineIde','module.exports = 1');
    const result=await ide.run('onlineIdeStatus');
    assert.equal(result.saveUnconfirmed,true);
    assert.equal(result.passed,false);
    assert.equal(result.submitted,false);
});

test('IDE inspection discovers a unique script and does not send a terminal command', async () => {
    const ide=ideFixture({filename:'index.js'});
    const inspected=await ide.run('inspectOnlineIde');
    assert.equal(inspected.ok,true);assert.equal(inspected.targetFile,'index.js');assert.equal(inspected.source,'');
    assert.deepEqual(ide.events,['open index.js']);assert.equal(ide.entered(),0);assert.equal(ide.command(),undefined);
    const source='const fs = require("fs");\nconsole.log(fs.readdirSync("docs"));';
    assert.equal((await ide.run('runOnlineIde',source,inspected.targetFile,inspected.source)).started,true);
    assert.match(ide.command(),/node --check index\.js && ccbp submit EXAMPLE5A1/);
    assert.ok(ide.command().includes(createHash('sha256').update(source).digest('hex')));
    assert.doesNotMatch(ide.command(),/readdirSync|require\("fs"\)/);
});

test('ambiguous scripts require an explicit target and unsafe names are rejected', async () => {
    const ide=ideFixture({filename:'index.js',files:['index.js','main.js','test.js','webpack.config.js']});
    assert.match((await ide.run('inspectOnlineIde')).error,/Several JavaScript files/);
    assert.equal(ide.events.length,0);
    assert.equal((await ide.run('inspectOnlineIde',null,'index.js')).ok,true);
    for(const filename of ['../index.js','index.js;echo','-index.js','a/b.js','index.js\n']) {
        assert.equal((await ide.run('inspectOnlineIde',null,filename)).ok,false);
    }
    assert.equal(ide.entered(),0);
});

test('inspected nonempty full models replace exact expected source with undo boundaries', async () => {
    const ide=ideFixture({filename:'main.js',modelApi:true,existingCode:'// starter\n'});
    const inspected=await ide.run('inspectOnlineIde');
    assert.equal(inspected.source,'// starter\n');
    assert.equal((await ide.run('runOnlineIde','console.log("done");','main.js',inspected.source)).started,true);
    assert.ok(ide.events.includes('model edit'));assert.equal(ide.events.filter(value=>value==='undo boundary').length,2);
    assert.equal(ide.editorCode(),'console.log("done");');
});

test('changed source, unreadable virtualized content, read-only models and uninspected targets are never overwritten', async () => {
    const changed=ideFixture({filename:'main.js',modelApi:true,existingCode:'// starter'});
    const inspected=await changed.run('inspectOnlineIde');changed.changeCode('// user edit');
    assert.equal((await changed.run('runOnlineIde','console.log(1);','main.js',inspected.source)).ok,false);
    assert.equal(changed.editorCode(),'// user edit');assert.equal(changed.command(),undefined);
    for(const settings of [{existingCode:'visible snippet'},{firstVisibleLine:'12'}]) {
        const ide=ideFixture({filename:'main.js',...settings});
        assert.equal((await ide.run('inspectOnlineIde')).ok,false);assert.equal(ide.command(),undefined);
    }
    const readonly=ideFixture({filename:'main.js',modelApi:true,readOnly:true,existingCode:'// starter'});
    const read=await readonly.run('inspectOnlineIde');
    assert.equal((await readonly.run('runOnlineIde','console.log(1);','main.js',read.source)).ok,false);
    assert.equal(readonly.editorCode(),'// starter');assert.equal(readonly.command(),undefined);
    const uninspected=ideFixture({filename:'main.js'});
    assert.equal((await uninspected.rawRun('runOnlineIde','console.log(1);','main.js','')).ok,false);
    assert.equal((await uninspected.rawRun('runOnlineIde','console.log(1);')).ok,false);
    assert.equal(uninspected.editorCode(),'');assert.equal(uninspected.command(),undefined);
});

test('inspection rejects mismatched model URIs and oversized starter bytes without editing', async () => {
    for(const settings of [{modelUri:'file:///home/work/code/another/main.js'},
                           {existingCode:'x'.repeat(12001)}, {existingCode:'₹'.repeat(4001)}]) {
        const ide=ideFixture({filename:'main.js',modelApi:true,...settings});
        const result=await ide.run('inspectOnlineIde');
        assert.equal(result.ok,false);assert.equal(ide.command(),undefined);assert.equal(ide.entered(),0);
        assert.ok(!ide.events.includes('model edit'));assert.ok(!ide.events.includes('editor paste'));
    }
});

test('a reviewed IDE solution is submitted once and only confirmed grading counts as completed', async () => {
    const automation={runId:0};
    const actions=[];
    const ctx=vm.createContext({location:{href:url},automation,crypto:webcrypto,TextEncoder,
        getAutomationContext:()=>({}),automationPolicy:{canExecute:()=>true},
        setTimeout:fn=>fn(),updateAutomationUI(){},waitWhilePaused:async()=>true,
        safeSendMessage:async message=>{
            actions.push(message.action);
            if(message.action==='focusOnlineIde') return {ok:true,found:true};
            if(message.action==='inspectOnlineIde') return {ok:true,targetFile:'index.js',source:'// starter'};
            if(message.action==='runOnlineIde') {
                assert.equal(message.targetFile,'index.js');assert.equal(message.expected,'// starter');
                return {ok:true,started:true};
            }
            return {ok:true,done:true,passed:true,submitted:true};
        },
        apiRequest:async(_path,_method,body)=>{
            assert.match(body.text,/verified target file.*index\.js/);assert.match(body.text,/Current code:\n\/\/ starter/);
            return {ok:true,data:{code_reviewed:true,results:JSON.stringify([{type:'code',code:'module.exports = app'}])}};
        },
        stopAutomation(state){automation.state=state;automation.runId++;}});
    const source=fs.readFileSync(`${__dirname}/content.js`,'utf8');
    vm.runInContext(source.slice(source.indexOf('    async function runOnlineIdeAutomation('),source.indexOf('    async function startPracticeAutomation(')),ctx);
    await ctx.runOnlineIdeAutomation({title:'Movies',text:'Write all seven API routes.',workspace:'EXAMPLE5A1'});
    assert.deepEqual(actions,['focusOnlineIde','inspectOnlineIde','runOnlineIde','onlineIdeStatus']);
    assert.equal(automation.state,'COMPLETED');
    assert.equal(automation.completed,1);
});
