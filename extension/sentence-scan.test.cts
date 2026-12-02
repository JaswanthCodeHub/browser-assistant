const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {parseHTML} = require('linkedom');

const content = fs.readFileSync(`${__dirname}/content.js`, 'utf8');
const fragments = 'available / or / are / either / teachers / the / the / principal';
function section(start, end) {
    const from = content.indexOf(start);
    const to = content.indexOf(end, from);
    assert.ok(from >= 0 && to > from, start);
    return content.slice(from, to);
}

function fixture(instruction = 'Instruction: Rearrange the jumbled sentence.', parts = fragments) {
    const {document, window} = parseHTML(`<html><body><main><div id="generic-question-container">
        <div id="generic-question-wrapper-id"><p>${instruction}</p><p id="parts">${parts}</p></div>
        <div><textarea placeholder="Enter your answer"></textarea><button>SUBMIT</button>
        <button>SKIP</button><span role="timer">Try again in 9 seconds</span></div>
        </div></main></body></html>`);
    window.HTMLElement.prototype.getClientRects = () => [{}];
    const location = {origin: 'https://learning.ccbp.in', pathname: '/default-question/practice/fixture/question',
        href: 'https://learning.ccbp.in/default-question/practice/fixture/question'};
    window.location = location;
    const ctx = vm.createContext({window, document, URL});
    vm.runInContext(fs.readFileSync(`${__dirname}/automation-policy.js`, 'utf8'), ctx);
    const adapter = window.BrowserAssistantAutomationPolicy.getAdapter('semantic-mcq');
    vm.runInContext(section('    function mcqTextWithFullSnippets(', '    async function readMcqSnippetSnapshot('), ctx);
    return {document, ctx, detect: () => adapter.getQuestion(document)};
}

test('slash-fragment textarea exercise remains a typed sentence question without invented options', () => {
    const h = fixture();
    const question = h.detect();
    assert.equal(question.type, 'short-answer');
    assert.equal(question.options.length, 0);
    assert.equal(question.input, h.document.querySelector('textarea'));
    assert.match(question.text, /Rearrange the jumbled sentence\./);
    assert.ok(question.text.includes(fragments));
    assert.equal((question.text.match(/\bthe\b/g) || []).length, 3); // instruction + duplicate supplied fragment
    assert.doesNotMatch(question.text, /Try again|SKIP/);
    assert.match(h.ctx.shortAnswerInstruction(question), /^Question format: Sentence rearrangement\./);
});

test('sentence instruction and input changes are preserved instead of treating slash chunks as choices', () => {
    const h = fixture('Unscramble the following sentence.', 'near the park / lives / my uncle');
    const before = h.detect();
    assert.equal(before.type, 'short-answer');
    assert.equal(before.options.length, 0);
    assert.ok(before.text.includes('near the park / lives / my uncle'));
    assert.match(h.ctx.shortAnswerInstruction(before), /^Question format: Sentence rearrangement\./);
    h.document.querySelector('#parts').textContent = 'near the school / lives / my uncle';
    const after = h.detect();
    assert.notEqual(before.text, after.text);
    assert.ok(after.text.includes('near the school / lives / my uncle'));
});

test('ordinary exact-value textarea prompts keep their existing free-response format', () => {
    const h = fixture('What is the initial front index?', '-1');
    const question = h.detect();
    assert.equal(question.type, 'short-answer');
    assert.doesNotMatch(h.ctx.shortAnswerInstruction(question), /Sentence rearrangement/);
    assert.match(h.ctx.shortAnswerInstruction(question), /Free response/);
});
