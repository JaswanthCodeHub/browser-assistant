const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync(`${__dirname}/content.js`,'utf8');
function harness(activeElement={}){
    let listener,starts=0,updates=0;
    const automation={running:false,paused:false};
    const ctx=vm.createContext({automation,selectedTab:'auto',isHidden:true,isCollapsed:true,panelToken:'',root:{style:{display:'none'}},
        window:{},lifecycle:{signal:{}},document:{activeElement,querySelector:()=>null,addEventListener:(_event,fn)=>{listener=fn;}},
        chrome:{runtime:{id:'test-extension',onMessage:{addListener(){}}}},
        location:{origin:'https://example.test',pathname:'/practice'},crypto:{randomUUID:()=>'run-1'},
        directRun:null,directRunStarting:false,
        getAutomationContext:()=>({mode:'FULL',target:{id:'local-practice'}}),
        getAutomationAdapter:()=>({getStartPractice:()=>true}),
        getAuthorizedQuestion:()=>null,automationPolicy:{canExecute:()=>true},
        sessionStorage:{setItem(){},removeItem(){}},
        showAutomationNotice(){},saveDirectRun(){},updateDirectRun(){},finishDirectRun(){},
        HTMLInputElement:class{},HTMLTextAreaElement:class{},HTMLSelectElement:class{},
        render(){},updateAutomationUI(){updates++;},
        startPracticeAutomation:async()=>{starts++;automation.running=true;},
        stopAutomation:state=>{automation.running=false;automation.state=state;}});
    const pauseStart=source.indexOf('    function pauseOrResumeAutomation(');
    vm.runInContext(source.slice(pauseStart,source.indexOf('    function stopAutomation(',pauseStart)),ctx);
    const start=source.indexOf('    function toggleDirectAutomation(');
    vm.runInContext(source.slice(start,source.indexOf('    // ── Vision scan',start)),ctx);
    const key=(overrides={})=>{
        const e={key:'A',code:'KeyA',altKey:true,shiftKey:false,composedPath:()=>[],preventDefault(){this.prevented=true;},stopPropagation(){this.stopped=true;},...overrides};
        listener(e);return e;
    };
    return {ctx,automation,key,starts:()=>starts,updates:()=>updates};
}
test('Alt A starts once without changing the closed panel, then pauses and resumes the same run',()=>{
    const h=harness();const e=h.key();
    assert.equal(h.starts(),1);assert.equal(h.ctx.selectedTab,'auto');assert.equal(h.ctx.root.style.display,'none');
    assert.equal(h.ctx.isHidden,true);assert.equal(h.ctx.isCollapsed,true);assert.equal(e.prevented,true);
    h.key();assert.equal(h.automation.paused,true);assert.equal(h.automation.state,'PAUSED');
    h.key();assert.equal(h.automation.paused,false);assert.equal(h.automation.state,'DETECTING');
    assert.equal(h.starts(),1);
});
test('automation shortcut ignores a code editor focus',()=>{
    const h=harness({isContentEditable:true});h.key();assert.equal(h.starts(),0);
});
test('Alt+A starts a supported website without a confirmation dialog or startup notice',()=>{
    const h=harness();
    h.ctx.getAutomationContext=()=>({mode:'FULL',target:{id:'website:https://example.test'}});
    h.ctx.getAuthorizedQuestion=()=>({type:'mcq'});
    h.ctx.window.confirm=()=>assert.fail('Alt+A must not display a confirmation dialog');
    h.ctx.showAutomationNotice=()=>assert.fail('Alt+A must not display a startup notice');
    h.key();
    assert.equal(h.starts(),1);
});
test('held keys, composition and extra or missing modifiers do not toggle automation',()=>{
    const h=harness();
    for(const event of [{repeat:true},{isComposing:true},{ctrlKey:true},{metaKey:true},{altKey:false},
        {key:'B',code:'KeyB'},{defaultPrevented:true}]){
        assert.equal(h.key(event).prevented,undefined);
    }
    assert.equal(h.starts(),0);
});
test('the shortcut pauses and resumes an active journal without starting a second request',()=>{
    const h=harness();let paused=false,toggles=0;
    h.ctx.window.BrowserAssistantJournal={matches:()=>true,getState:()=>({running:true}),pause:()=>{paused=!paused;toggles++;}};
    h.key();assert.equal(paused,true);h.key();assert.equal(paused,false);
    assert.equal(toggles,2);assert.equal(h.starts(),0);
});
test('shortcut start failures produce an error state rather than an unhandled rejection',async()=>{
    const h=harness();h.ctx.startPracticeAutomation=async()=>{throw Error('Cannot start on this page');};
    h.key();await Promise.resolve();await Promise.resolve();
    assert.equal(h.automation.state,'ERROR');assert.equal(h.automation.error,'Cannot start on this page');
});

test('legacy Alt Shift A remains available',()=>{
    const h=harness();h.key({shiftKey:true});assert.equal(h.starts(),1);
    h.key({shiftKey:true});assert.equal(h.automation.paused,true);
});
test('Shift+4 triggers Answer and submit and Shift+3 triggers Select without submitting',()=>{
    const h=harness();
    const e4=h.key({key:'$',code:'Digit4',altKey:false,shiftKey:true});
    assert.equal(e4.prevented,true);
    assert.equal(h.starts(),1);
    assert.equal(h.automation.singleQuestion,true);
    assert.equal(h.automation.selectOnly,false);

    h.automation.running=false;
    const e3=h.key({key:'#',code:'Digit3',altKey:false,shiftKey:true});
    assert.equal(e3.prevented,true);
    assert.equal(h.starts(),2);
    assert.equal(h.automation.singleQuestion,true);
    assert.equal(h.automation.selectOnly,true);

    h.automation.running=false;
    h.key();
    assert.equal(h.starts(),3);
    assert.equal(h.automation.singleQuestion,false);
    assert.equal(h.automation.selectOnly,false);
});
test('Shift+3 and Shift+4 allow typing # and $ in text inputs, reject bare 3/4, but work on radio focus',()=>{
    const hText=harness();
    const textInput=new hText.ctx.HTMLInputElement();
    textInput.type='text';
    hText.ctx.document.activeElement=textInput;
    assert.equal(hText.key({key:'#',code:'Digit3',altKey:false,shiftKey:true}).prevented,undefined);
    assert.equal(hText.key({key:'$',code:'Digit4',altKey:false,shiftKey:true}).prevented,undefined);
    assert.equal(hText.starts(),0);

    const h=harness();
    for(const event of [
        {key:'3',code:'Digit3',altKey:false,shiftKey:false},
        {key:'4',code:'Digit4',altKey:false,shiftKey:false},
        {key:'#',code:'Digit3',altKey:false,shiftKey:true,ctrlKey:true},
        {key:'$',code:'Digit4',altKey:true,shiftKey:true},
        {key:'#',code:'Digit3',altKey:false,shiftKey:true,metaKey:true},
    ]){
        assert.equal(h.key(event).prevented,undefined);
    }
    assert.equal(h.starts(),0);

    const radio=new h.ctx.HTMLInputElement();
    radio.type='radio';
    const hRadio=harness(radio);
    assert.equal(hRadio.key({key:'#',code:'Digit3',altKey:false,shiftKey:true}).prevented,true);
    assert.equal(hRadio.starts(),1);
    assert.equal(hRadio.automation.selectOnly,true);
});
