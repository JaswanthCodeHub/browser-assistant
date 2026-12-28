const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const id='11111111-2222-4333-8444-555555555555';
const token='83e3d6bd-27c2-4a73-b74c-29c4b53f1ae4';
const workspace='NJSCP1NORB';
const url=`https://learning.ccbp.in/question/${id}`;

function fixture({active=true,duplicate=false}={}) {
    let listener;const executions=[];
    const ide={id:3,active,url:`https://learning.ccbp.in/ide/${workspace}?q_id=${id}`};
    const chrome={runtime:{id:'assistant',onInstalled:{addListener(){}},onMessage:{addListener(fn){listener=fn;}}},
        alarms:{create(){},onAlarm:{addListener(){}}},tabs:{query:async()=>duplicate?[ide,{...ide,id:4}]:[ide]},
        scripting:{executeScript:async input=>{executions.push(input);return [{result:{ok:true,targetFile:'index.js',source:''}}];}}};
    const ctx=vm.createContext({chrome,URL,TextEncoder,importScripts(){},browserAssistantOnlineIde(){}});
    vm.runInContext(fs.readFileSync(`${__dirname}/background.js`,'utf8'),ctx);
    const ask=(message,override={})=>new Promise(resolve=>listener({workspace,token,...message},
        {id:'assistant',url,frameId:0,tab:{id:9,url,windowId:5},...override},resolve));
    return {ask,executions};
}

test('IDE inspection is bound to one active matching workspace and forwards optional filename',async()=>{
    const h=fixture();
    assert.equal((await h.ask({action:'inspectOnlineIde'})).targetFile,'index.js');
    assert.equal(h.executions.length,1);
    assert.deepEqual(Array.from(h.executions[0].args).slice(0,5),['inspectOnlineIde',workspace,id,token,null]);
    assert.equal((await h.ask({action:'inspectOnlineIde',workspace:'WRONG123'})).ok,false);
    assert.equal(h.executions.length,1);
    assert.equal((await h.ask({action:'inspectOnlineIde'}, {frameId:2})).ok,false);
});

test('IDE routing refuses ambiguous or inactive tabs before inspection',async()=>{
    for(const options of [{active:false},{duplicate:true}]) {
        const h=fixture(options);
        assert.equal((await h.ask({action:'inspectOnlineIde'})).ok,false);
        assert.equal(h.executions.length,0);
    }
});

test('IDE routing requires safe target and exact original-source field before running',async()=>{
    for(const targetFile of ['../index.js','index.js;echo x','a/b.js','index.ts','.hidden.js','a.js\n']) {
        const h=fixture();
        assert.equal((await h.ask({action:'runOnlineIde',targetFile,expected:'',code:'console.log(1)'})).ok,false);
        assert.equal(h.executions.length,0);
    }
    const h=fixture();
    assert.equal((await h.ask({action:'runOnlineIde',targetFile:'index.js',code:'console.log(1)'})).ok,false);
    assert.equal(h.executions.length,0);
    assert.equal((await h.ask({action:'runOnlineIde',targetFile:'index.js',expected:'// starter',code:'console.log(1)'})).ok,true);
    assert.deepEqual(Array.from(h.executions[0].args).slice(4),['console.log(1)','index.js','// starter']);
});

test('pasteEditorCode validates sender/input, routes across frames, and falls back to matching CCBP IDE tab', async () => {
    let listener;
    const executions = [];
    const activated = [];
    const tabsList = [
        {id: 9, active: true, url},
        {id: 3, active: false, url: `https://learning.ccbp.in/ide/${workspace}?q_id=${id}`},
    ];
    let mode = 'direct';
    const chrome = {
        runtime: {id: 'assistant', onInstalled: {addListener() {}}, onMessage: {addListener(fn) { listener = fn; }}},
        alarms: {create() {}, onAlarm: {addListener() {}}},
        tabs: {
            query: async () => tabsList,
            update: async (tabId, opts) => { activated.push([tabId, opts.active]); tabsList.find(t => t.id === tabId).active = true; },
        },
        scripting: {
            executeScript: async input => {
                executions.push(input);
                if (mode === 'direct') {
                    return input.target.tabId === 9 ? [{result: null}, {result: {ok: true, editor: 'monaco'}}] : [{result: null}];
                }
                if (mode === 'ide-tab') {
                    if (input.target.tabId === 9) return [{result: null}];
                    return tabsList.find(t => t.id === 3).active
                        ? [{result: null}, {result: {ok: true, editor: 'monaco', file: 'app.js'}}]
                        : [{result: null}, {result: {ok: false, needsActiveTab: true, error: 'Keep IDE active'}}];
                }
                return [{result: null}];
            },
        },
    };
    const ctx = vm.createContext({chrome, URL, TextEncoder, importScripts() {}, browserAssistantPasteEditor() {}, setTimeout: fn => fn()});
    vm.runInContext(fs.readFileSync(`${__dirname}/background.js`, 'utf8'), ctx);
    const send = (msg, override = {}) => new Promise(resolve => listener(msg, {
        id: 'assistant', url, frameId: 0, tab: {id: 9, windowId: 5, url}, ...override,
    }, resolve));

    // Security rejections
    assert.equal((await send({action: 'pasteEditorCode', code: 'x'}, {id: 'evil'})).ok, false);
    assert.equal((await send({action: 'pasteEditorCode', code: ''})).ok, false);
    assert.equal((await send({action: 'pasteEditorCode', code: 'x', targetFile: '../a.js'})).ok, false);
    assert.equal(executions.length, 0);

    // Direct frame match on sender tab
    const directRes = await send({action: 'pasteEditorCode', code: 'console.log(1);', targetFile: 'index.js', language: 'javascript'});
    assert.equal(directRes.ok, true);
    assert.equal(executions.length, 1);
    assert.equal(executions[0].target.allFrames, true);

    // Sibling CCBP Open IDE tab fallback activates background IDE tab when required
    mode = 'ide-tab';
    const ideRes = await send({action: 'pasteEditorCode', code: 'module.exports = app;', targetFile: 'app.js', language: 'javascript', workspace});
    assert.equal(ideRes.ok, true);
    assert.equal(ideRes.file, 'app.js');
    assert.deepEqual(activated, [[3, true]]);
});

test('codingEditor inspectAny scans allFrames when top frame has a cross-origin editor iframe', async () => {
    let listener;
    const frames = [];
    const chrome = {
        runtime: {id: 'assistant', onInstalled: {addListener() {}}, onMessage: {addListener(fn) { listener = fn; }}},
        alarms: {create() {}, onAlarm: {addListener() {}}},
        scripting: {
            executeScript: async input => {
                frames.push(input);
                return [
                    {result: {ok: false, error: 'Select one visible solution editor.'}},
                    {result: {ok: true, value: 'class Solution {}', language: 'cpp', kind: 'monaco', complete: true}},
                ];
            },
        },
    };
    const ctx = vm.createContext({
        chrome, URL, TextEncoder, importScripts() {},
        browserAssistantInspectEditor() {}, browserAssistantPasteEditor() {},
    });
    vm.runInContext(fs.readFileSync(`${__dirname}/background.js`, 'utf8'), ctx);
    const res = await new Promise(resolve => listener(
        {action: 'codingEditor', operation: 'inspectAny'},
        {id: 'assistant', url, frameId: 0, tab: {id: 9, windowId: 5, url}},
        resolve,
    ));
    assert.equal(res.ok, true);
    assert.equal(res.kind, 'monaco');
    assert.equal(res.language, 'cpp');
    assert.equal(frames[0].target.allFrames, true);
});
