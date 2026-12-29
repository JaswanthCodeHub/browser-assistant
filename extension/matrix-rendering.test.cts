const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {parseHTML} = require('linkedom');

const A = [[4,-1,3],[2,5,0],[-2,1,6]];
const B = [[1,2,-1],[0,-3,4],[5,1,2]];
const OPTIONS = [[[5,1,2],[2,2,4],[3,2,8]], [[3,1,2],[2,-8,4],[-7,2,4]], A,
    [[3,-3,4],[2,8,-4],[-7,0,4]]];
const tex = rows => '\\begin{bmatrix}' + rows.map(row=>row.join('&')).join('\\\\') + '\\end{bmatrix}';
const table = rows => '<mrow><mo>[</mo><mtable>' + rows.map(row=>'<mtr>' + row.map(value=>
    `<mtd>${value<0?'<mo>−</mo>':''}<mn>${Math.abs(value)}</mn></mtd>`).join('') + '</mtr>').join('') + '</mtable><mo>]</mo></mrow>';
function rendered(content) {
    return `<mjx-container><mjx-math aria-hidden="true">duplicate flattened visual copy</mjx-math>
        <mjx-assistive-mml><math>${content}</math></mjx-assistive-mml></mjx-container>`;
}
function html(mode, a=A, options=OPTIONS) {
    const question = mode==='raw' ? `\\(A=${tex(a)},B=${tex(B)}\\)`
        : rendered(`<mrow><mi>A</mi><mo>=</mo>${table(a)}<mo>,</mo><mi>B</mi><mo>=</mo>${table(B)}</mrow>`);
    return `<main><div id="exam-question-wrapper-id">If ${question} Find A - B.</div>
        ${options.map((rows,index)=>`<label><input type="radio" name="matrix" value="${index}">
            ${mode==='raw' ? '\\['+tex(rows)+'\\]' : rendered(table(rows))}</label>`).join('')}<button>Submit</button></main>`;
}
function fixture(markup) {
    const {document,window} = parseHTML(`<html><body>${markup}</body></html>`);
    window.HTMLElement.prototype.getClientRects=function(){return this.hidden||this.closest('[hidden]')?[]:[{}];};
    vm.runInContext(fs.readFileSync(`${__dirname}/automation-policy.js`,'utf8'),vm.createContext({window,URL}));
    return {document,adapter:window.BrowserAssistantAutomationPolicy.getAdapter('semantic-mcq')};
}
function same(before, after) {
    const content=fs.readFileSync(`${__dirname}/content.js`,'utf8');
    const start=content.indexOf('    function normalizeAutomationText(');
    const stop=content.indexOf('    function getAuthorizedQuestion(',start);
    const context=vm.createContext({});
    vm.runInContext(content.slice(start,stop),context);
    return context.hasSameQuestionOptions(before,after);
}

test('two matrices in one MathML block retain labels, signs and every row',()=>{
    const {document,adapter}=fixture(html('rendered'));
    const question=adapter.getQuestion(document);
    assert.ok(question.text.includes(`A=${JSON.stringify(A)},B=${JSON.stringify(B)}`));
    assert.ok(!question.text.includes('duplicate'));
    assert.deepEqual(Array.from(question.options,option=>option.text),OPTIONS.map(rows=>JSON.stringify(rows)));
});

test('raw TeX and rendered MathML have the same question and option identity',()=>{
    const {document,adapter}=fixture(html('raw'));
    const before=adapter.getQuestion(document);
    document.body.innerHTML=html('rendered');
    const after=adapter.getQuestion(document);
    assert.equal(before.identityText,after.identityText);
    assert.deepEqual(Array.from(before.options,option=>option.identityText),Array.from(after.options,option=>option.identityText));
    assert.equal(same(before,after),true);
});

test('changing a matrix cell or option order still invalidates the pending answer',()=>{
    const {document,adapter}=fixture(html('rendered'));
    const before=adapter.getQuestion(document);
    const changed=A.map(row=>row.slice());changed[0][1]=1;
    document.body.innerHTML=html('rendered',changed);
    assert.equal(same(before,adapter.getQuestion(document)),false);
    document.body.innerHTML=html('rendered',A,[OPTIONS[1],OPTIONS[0],...OPTIONS.slice(2)]);
    assert.equal(same(before,adapter.getQuestion(document)),false);
});

test('canonicalizing a matrix question repeatedly is idempotent',()=>{
    const {document,adapter}=fixture(html('rendered'));
    const one=adapter.getQuestion(document),two=adapter.getQuestion(document);
    assert.equal(one.text,two.text);
    assert.equal(one.promptText,two.promptText);
    assert.equal(one.identityText,two.identityText);
});

test('CCBP MathJax CHTML keeps one matrix and one trailing expression',()=>{
    const math = (source, body) => `<span class="mjx-chtml MathJax_CHTML" role="presentation">
        <span class="mjx-math" aria-hidden="true">visual copy</span>
        <span class="MJX_Assistive_MathML" role="presentation"><math>${body}</math></span></span>
        <script type="math/tex">${source}</script>`;
    const prompt = `If ${math(`A=${tex(A)}`, `<mi>A</mi><mo>=</mo>${table(A)}`)} then find
        ${math('2A?', '<mn>2</mn><mi>A</mi><mo>?</mo>')}`;
    const markup = `<main><div id="generic-question-wrapper-id">${prompt}</div>
        ${OPTIONS.map((rows,index)=>`<label><input type="radio" name="matrix" value="${index}">
            ${math(tex(rows),table(rows))}</label>`).join('')}<button>Submit</button></main>`;
    const {document,adapter}=fixture(markup);
    const question=adapter.getQuestion(document);
    assert.equal(question.text.replace(/\s+/g,' ').trim(),'If A=[[4,-1,3],[2,5,0],[-2,1,6]] then find 2A?');
    assert.ok(!question.text.includes('visual copy'));
    assert.deepEqual(Array.from(question.options,option=>option.text),OPTIONS.map(rows=>JSON.stringify(rows)));
});

test('CCBP separate CHTML matrices produce one strict subtraction prompt',()=>{
    const wrap = (source, body) => `<span class="mjx-chtml MathJax_CHTML" role="presentation">
        <span class="mjx-math" aria-hidden="true">flattened copy</span>
        <span class="MJX_Assistive_MathML"><math>${body}</math></span></span>
        <script type="math/tex">${source}</script>`;
    const prompt = `If ${wrap(`A=${tex(A)}`,`<mi>A</mi><mo>=</mo>${table(A)}`)},
        ${wrap(`B=${tex(B)}`,`<mi>B</mi><mo>=</mo>${table(B)}`)} Find A − B.`;
    const markup = `<main><div id="generic-question-wrapper-id">${prompt}</div>
        ${OPTIONS.map((rows,index)=>`<label><input type="radio" name="matrix" value="${index}">
            ${wrap(tex(rows),table(rows))}</label>`).join('')}<button>Submit</button></main>`;
    const {document,adapter}=fixture(markup);
    const question=adapter.getQuestion(document);
    assert.equal(question.text.replace(/\s+/g,' ').replace(/\s+,/g,',').trim(),
        `If A=${JSON.stringify(A)}, B=${JSON.stringify(B)} Find A − B.`);
    assert.deepEqual(Array.from(question.options,option=>option.text),OPTIONS.map(rows=>JSON.stringify(rows)));
});

test('CCBP invisible MathJax space after a displayed matrix is omitted',()=>{
    const wrap = (rows, suffix='') => `<span class="mjx-chtml MathJax_CHTML" role="presentation">
        <span class="mjx-math" aria-hidden="true">visual matrix</span>
        <span class="MJX_Assistive_MathML"><math><mrow>${table(rows)}<mo>${suffix}</mo></mrow></math></span></span>
        <script type="math/tex">${tex(rows)}${suffix}</script>`;
    const markup = `<main><div id="generic-question-wrapper-id">If A=${wrap(A)},B=${wrap(B)} Find A − B.</div>
        ${OPTIONS.map((rows,index)=>`<label><input type="radio" name="matrix" value="${index}">
            ${wrap(rows,index ? '\u200B' : '')}</label>`).join('')}<button>Submit</button></main>`;
    const {document,adapter}=fixture(markup);
    const question=adapter.getQuestion(document);
    assert.deepEqual(Array.from(question.options,option=>option.text),OPTIONS.map(rows=>JSON.stringify(rows)));
    assert.equal(question.text.replace(/\s+/g,' ').replace(/\s*([=,])\s*/g,'$1').trim(),
        `If A=${JSON.stringify(A)},B=${JSON.stringify(B)} Find A − B.`);
});
