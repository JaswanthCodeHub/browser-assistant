const {test}=require('node:test');
const assert=require('node:assert/strict');
const {parseHTML}=require('linkedom');
const fs=require('node:fs');
const vm=require('node:vm');
const passage=`Complete the second sentence using the given word so it means the same.
1. The teacher rejected my answer because it was incomplete.
TURNED
My answer __________ because it was incomplete.
2. We could not enter the hall because it was full.
ABLE
We __________ enter the hall because it was full.
3. Priya did not remember to bring her notebook.
FORGOT
Priya __________ her notebook.`;
const html=`<main><section id="passage">${passage.split('\n').map(line=>`<p>${line}</p>`).join('')}</section><section id="answers">${[1,2,3].map(n=>`<p>Write the answer for sentence (${n}).</p><textarea placeholder="Enter your answer" id="a${n}"></textarea>`).join('')}<button>Submit</button></section></main>`;
function fixture(){const {document,window}=parseHTML(`<html><body>${html}</body></html>`);window.HTMLElement.prototype.getClientRects=()=>[{}];vm.runInContext(fs.readFileSync(`${__dirname}/automation-policy.js`,'utf8'),vm.createContext({window,document,URL}));return {document,detect:()=>window.BrowserAssistantAutomationPolicy.getAdapter('semantic-mcq').getQuestion(document)};}
test('three keyword transformations bind each numbered prompt to its corresponding field',()=>{
 const h=fixture(),q=h.detect();assert.equal(q.type,'compound-short-answer');assert.equal(q.compoundQuestions.length,3);
 assert.deepEqual(Array.from(q.compoundQuestions,x=>x.requiredWord),['TURNED','ABLE','FORGOT']);
 q.compoundQuestions.forEach((x,i)=>{assert.equal(x.input,h.document.querySelector(`#a${i+1}`));assert.equal(x.unboundedKeyword,true);});
 assert.match(q.compoundContext,/My answer __________/);assert.equal(q.compoundSubmit,h.document.querySelector('button'));
});
test('incomplete fields or duplicate numbered headings cannot become a partial group',()=>{
 for(const change of [d=>d.querySelector('#a3').remove(),d=>d.querySelector('#answers p').textContent='Write the answer for sentence (2).']){const h=fixture();change(h.document);assert.equal(h.detect(),null);}
});
module.exports={html};
