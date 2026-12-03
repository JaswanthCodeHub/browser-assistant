const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const {chromium}=require('playwright');
const root=path.resolve(__dirname,'..');
const html=`<main><section><p>Complete the second sentence using the given word so it means the same.</p>
<p>1. The teacher rejected my answer because it was incomplete.</p><p>TURNED</p><p>My answer ______ because it was incomplete.</p>
<p>2. We could not enter the hall because it was full.</p><p>ABLE</p><p>We ______ enter the hall because it was full.</p>
<p>3. Priya did not remember to bring her notebook.</p><p>FORGOT</p><p>Priya ______ her notebook.</p></section>
<section>${[1,2,3].map(n=>`<p>Write the answer for sentence (${n}).</p><textarea id="a${n}" placeholder="Enter your answer"></textarea>`).join('')}<button id="submit">Submit</button></section></main>`;
test('three-field keyword transformation fills all verified phrases before one shared submission',async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.ASSISTANT_TEST_CHROME||(fs.existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')?'C:/Program Files/Google/Chrome/Application/chrome.exe':undefined)});
 try{console.log('Chrome '+browser.version()+'; synthetic practice and mocked providers only.');
 for(const valid of [true,false]){const page=await browser.newPage();try{
 await page.route('**/*',r=>r.fulfill({contentType:'text/html',body:html}));await page.goto('https://learning.ccbp.in/default-question/practice/keyword/test');
 await page.addScriptTag({path:path.join(root,'extension/automation-policy.js')});
 await page.evaluate(valid=>{window.qa={valid,requests:[],fills:[],submits:0};window.automationPolicy=BrowserAssistantAutomationPolicy;window.automation={running:true,runId:1,targetId:'test'};window.getAutomationContext=()=>({target:{id:'test'}});window.waitWhilePaused=async()=>true;window.updateAutomationUI=()=>{};
 const adapter=BrowserAssistantAutomationPolicy.getAdapter('semantic-mcq');window.getAuthorizedQuestion=()=>({...adapter.getQuestion(document),signature:'test'});window.fillPracticeField=(field,value)=>{qa.fills.push(field.id);field.value=value;};window.waitForQuestionSubmit=async()=>({button:document.querySelector('#submit')});
 window.apiRequest=async(_p,_m,body)=>{qa.requests.push(body);return {ok:true,data:{answer_agreement:qa.valid||qa.requests.length!==3,answer_verified:true,results:JSON.stringify([{type:'mcq',answer:['was turned down','were not able to','forgot to bring'][qa.requests.length-1]}])}};};window.BrowserAssistantAnswerRequests={run:({request})=>request()};},valid);
 await page.evaluate(()=>{window.automationPolicy={canExecute:()=>true};});
 const source=fs.readFileSync(path.join(root,'extension/content.js'),'utf8');await page.addScriptTag({content:source.slice(source.indexOf('    function linkedAnswerMatches('),source.indexOf('    function fillPracticeField('))+source.slice(source.indexOf('    async function solveCompoundQuestion('),source.indexOf('    async function startPracticeAutomation('))});
 const state=await page.evaluate(async()=>{let error;try{const q=getAuthorizedQuestion();const result=await solveCompoundQuestion(q,1,{});if(result?.button){qa.submits++;result.button.click();}}catch(e){error=e.message;}return {...qa,error,values:[...document.querySelectorAll('textarea')].map(x=>x.value)};});
 assert.equal(state.requests.length,3);assert.ok(state.requests.every(x=>x.require_answer_agreement));
 if(valid){assert.deepEqual(state.values,['was turned down','were not able to','forgot to bring']);assert.equal(state.submits,1);assert.deepEqual(state.fills,['a1','a2','a3']);}
 else{assert.deepEqual(state.values,['','','']);assert.equal(state.submits,0);}
 }finally{await page.close();}}
 }finally{await browser.close();}
});
