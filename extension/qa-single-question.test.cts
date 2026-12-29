const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {parseHTML}=require('linkedom');

const source=fs.readFileSync(`${__dirname}/content.js`,'utf8');

function createQuestionHarness(options={type:'mcq'}){
    const {document,HTMLElement,HTMLInputElement,HTMLTextAreaElement,HTMLSelectElement,Event}=parseHTML(`<!doctype html><body>
        <main id="generic-question-container">
            <p id="q-text">What is 6 + 7?</p>
            <label><input type="radio" name="opt" value="11"> 11</label>
            <label><input type="radio" name="opt" value="13"> 13</label>
            <button id="submit-btn" type="button">Submit</button>
        </main>
    </body>`);
    let submits=0,writes=0,questionIndex=0,ordered=false;
    let eventOrder=['Event C','Event A','Event B'];
    const radioNodes=[...document.querySelectorAll('input[type="radio"]')];
    for(const node of radioNodes){
        node.getClientRects=()=>[{width:10,height:10}];
        node.addEventListener('click',()=>{
            for(const r of radioNodes) r.checked=r===node;
        });
    }
    const submitBtn=document.getElementById('submit-btn');
    submitBtn.getClientRects=()=>[{width:40,height:20}];
    submitBtn.isConnected=true;
    submitBtn.addEventListener('click',()=>{
        submits++;
        questionIndex++;
    });

    const automation={state:'IDLE',running:false,paused:false,runId:0,processed:new Set(),completed:0,error:'',currentSignature:''};
    let editorValue='// starter';
    const pageLocation={origin:'https://example.test',hostname:'example.test',pathname:'/practice',href:'https://example.test/practice'};
    const ctx=vm.createContext({
        automation,
        directRun:null,directRunStarting:false,
        document,window:{location:pageLocation,BrowserAssistantCoding:{getSubmit:()=>submitBtn},BrowserAssistantAnswerRequests:{
            run:async({request})=>request(),
        }},
        location:pageLocation,
        navigator:{},HTMLElement,HTMLInputElement,HTMLTextAreaElement,HTMLSelectElement,Event,
        Set,Promise,Date,Math,JSON,String,Number,Boolean,Array,Error,URL,Blob,
        backendVersion:'2.9.45',extensionVersion:'2.9.45',selectedTab:'qa',selectedMode:'auto',
        customQuestionText:'',AUTOMATION_RESUME:null,AUTO_RESUME_KEY:'autoResume',CODING_BATCH_KEY:'codingBatch',
        getAutomationContext:()=>({mode:'FULL',target:{id:'local-practice',authorized:true,capabilities:{detect:true,read:true,fill:true,select:true,click:true,navigate:true,validate:true,submit:true}},page:{type:'practice',authorized:true},authorizationVerified:true}),
        getAutomationAdapter:()=>({
            id:'practice-fixture',
            isComplete:()=>false,
            getSubmit:()=>submitBtn,
            applyOrder:async(_doc,_question,indexes)=>{
                if(options.type!=='ordering') return false;
                eventOrder=indexes.map(index=>eventOrder[index]);
                ordered=true;
                return true;
            },
        }),
        automationPolicy:{canExecute:()=>true},
        getAuthorizedQuestion:()=>{
            if(options.type==='ordering') return {
                type:'ordering',text:questionIndex===0?'Jumble these events into the order they happened.':'Next ordering question',
                options:eventOrder.map((text,index)=>({index,text})),
                signature:`ordering:${questionIndex}:${eventOrder.join('|')}`,
            };
            if(options.type==='code'){
                return {type:'code',title:'Two Sum',language:'python',text:'Solve Two Sum',editorSelector:'.ace_editor',signature:`code:q${questionIndex}`};
            }
            const label=questionIndex===0?'What is 6 + 7?':'What is 8 + 9?';
            const opts=questionIndex===0?['11','13']:['16','17'];
            return {
                type:'mcq',
                selectionType:'single',
                text:label,
                options:opts.map((text,index)=>({
                    index,text,
                    input:radioNodes[index],
                    control:radioNodes[index],
                    isSelected:()=>radioNodes[index].checked,
                })),
                signature:`mcq:${questionIndex}:${label}`,
            };
        },
        answerIndexesFromResult:(results,q)=>{
            const ans=results[0]?.answer||'';
            const match=/Option\s+([A-Z])/i.exec(ans);
            if(match) return [match[1].toUpperCase().charCodeAt(0)-65];
            return [q.options.findIndex(o=>ans.includes(o.text))].filter(i=>i>=0);
        },
        hasSameQuestionOptions:(a,b)=>Boolean(a&&b&&a.signature===b.signature),
        selectionMatches:(q,idxs)=>q.options.every((o,i)=>o.isSelected()===idxs.includes(i)),
        isPortalLoginPage:()=>false,
        questionDetectionError:()=>'Not found',
        updateAutomationUI(){},
        async checkServer(){},
        showAutomationNotice(){},
        safeSendMessage:async(msg)=>{
            if(msg.action==='codingEditor'&&msg.operation==='read') return {ok:true,value:editorValue};
            if(msg.action==='codingEditor'&&msg.operation==='write'){editorValue=msg.value;writes++;return {ok:true};}
            return {ok:false};
        },
        apiRequest:async(_path,_method,body)=>{
            if(options.type==='ordering') return {ok:true,data:{answer_verified:true,
                results:JSON.stringify([{type:'mcq',answer:[2,3,1]}])}};
            if(body.practice_type==='code'){
                return {ok:true,data:{code_reviewed:true,results:JSON.stringify([{type:'code',language:'python',code:'def solve():\n    return 42\n'}])}};
            }
            const answer=questionIndex===0?'Option B: 13':'Option B: 17';
            return {ok:true,data:{answer_verified:true,results:JSON.stringify([{type:'mcq',answer}])}};
        },
        setTimeout:fn=>{fn();return 1;},clearTimeout(){},
        crypto:{randomUUID:()=>'uuid-1'},
        sessionStorage:{getItem:()=>null,setItem(){},removeItem(){}},
    });
    const pauseStart=source.indexOf('    function pauseOrResumeAutomation(');
    vm.runInContext(source.slice(pauseStart,source.indexOf('    async function waitForCourseAction(',pauseStart)),ctx);
    const runCodingStart=source.indexOf('    async function runCodingAutomation(');
    vm.runInContext(source.slice(runCodingStart,source.indexOf('    function safeSendMessage(',runCodingStart)),ctx);
    const toggleStart=source.indexOf('    function toggleDirectAutomation(');
    vm.runInContext(source.slice(toggleStart,source.indexOf('    function handleAutomationShortcut(',toggleStart)),ctx);
    const qaStart=source.indexOf('    function qaControlMarkup(');
    vm.runInContext(source.slice(qaStart,source.indexOf('    function buildQuestionDiagnostic(',qaStart)),ctx);

    return {ctx,automation,radioNodes,submits:()=>submits,writes:()=>writes,editorValue:()=>editorValue,
        ordered:()=>ordered,eventOrder:()=>eventOrder};
}

test('QA Control markup exposes Answer and submit, Select only, and keyboard shortcuts list',()=>{
    const h=createQuestionHarness();
    const html=h.ctx.qaControlMarkup();
    assert.match(html,/id="assistant-auto-answer-submit-btn"/);
    assert.match(html,/id="assistant-auto-select-only-btn"/);
    assert.match(html,/Keyboard Shortcuts/);
    assert.match(html,/Alt \+ A[\s\S]*Start \/ Pause \/ Resume/);
    assert.match(html,/Shift \+ 4[\s\S]*Answer and submit/);
    assert.match(html,/Shift \+ 3[\s\S]*Select without submitting/);
});

test('QA Control recognizes jumbled event and chronology prompts as ordering questions',()=>{
    for(const prompt of ['Jumble these events into the sequence they happened.',
        'Complete the jumbling of these events into the right sequence.',
        'Arrange the following events chronologically.']){
        const {document,window}=parseHTML(`<html><body><section><p>${prompt}</p><div data-rbd-droppable-id="events"><div data-rbd-draggable-id="a">Event A</div><div data-rbd-draggable-id="b">Event B</div><div data-rbd-draggable-id="c">Event C</div></div><button>Submit</button></section></body></html>`);
        window.HTMLElement.prototype.getClientRects=()=>[{}];
        const context=vm.createContext({window,URL,setTimeout:fn=>fn(),KeyboardEvent:window.Event});
        vm.runInContext(fs.readFileSync(`${__dirname}/automation-policy.js`,'utf8'),context);
        const adapter=window.BrowserAssistantAutomationPolicy.getAdapter('semantic-mcq');
        const question=adapter.getQuestion(document);
        assert.equal(question?.type,'ordering',prompt);
        assert.equal(question.options.length,3);
    }
});

test('Shift+3 (Select without submitting) selects MCQ option without clicking Submit',async()=>{
    const h=createQuestionHarness({type:'mcq'});
    h.ctx.runSingleQuestionAutomation(false);
    await new Promise(r=>setTimeout(r,20));
    assert.equal(h.automation.error,'');
    assert.equal(h.radioNodes[1].checked,true);
    assert.equal(h.submits(),0);
    assert.equal(h.automation.state,'SELECTED');
    assert.equal(h.automation.running,false);
    assert.equal(h.automation.completed,0);
});

test('Shift+4 (Answer and submit) answers and submits only the current single question',async()=>{
    const h=createQuestionHarness({type:'mcq'});
    h.ctx.runSingleQuestionAutomation(true);
    await new Promise(r=>setTimeout(r,20));
    assert.equal(h.automation.error,'');
    assert.equal(h.radioNodes[1].checked,true);
    assert.equal(h.submits(),1);
    assert.equal(h.automation.state,'COMPLETED');
    assert.equal(h.automation.running,false);
    assert.equal(h.automation.completed,1);
});

test('Shift+3 (Select without submitting) fills coding editor without clicking Submit',async()=>{
    const h=createQuestionHarness({type:'code'});
    h.ctx.runSingleQuestionAutomation(false);
    await new Promise(r=>setTimeout(r,20));
    assert.equal(h.automation.error,'');
    assert.equal(h.writes(),1);
    assert.equal(h.editorValue(),'def solve():\n    return 42\n');
    assert.equal(h.submits(),0);
    assert.equal(h.automation.state,'SELECTED');
    assert.equal(h.automation.running,false);
});

test('QA Select only applies a verified jumbled event order without submitting',async()=>{
    const h=createQuestionHarness({type:'ordering'});
    h.ctx.runSingleQuestionAutomation(false);
    await new Promise(r=>setTimeout(r,20));
    assert.equal(h.automation.error,'');
    assert.equal(h.ordered(),true);
    assert.deepEqual(h.eventOrder(),['Event A','Event B','Event C']);
    assert.equal(h.submits(),0);
    assert.equal(h.automation.state,'SELECTED');
});

test('QA Answer and submit submits one verified jumbled event order',async()=>{
    const h=createQuestionHarness({type:'ordering'});
    h.ctx.runSingleQuestionAutomation(true);
    await new Promise(r=>setTimeout(r,20));
    assert.equal(h.automation.error,'');
    assert.deepEqual(h.eventOrder(),['Event A','Event B','Event C']);
    assert.equal(h.submits(),1);
    assert.equal(h.automation.state,'COMPLETED');
});
