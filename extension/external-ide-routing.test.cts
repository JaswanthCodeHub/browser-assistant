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
