const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {parseHTML} = require('linkedom');

const content = fs.readFileSync(`${__dirname}/content.js`, 'utf8');

test('summary reader excludes hidden and private page text', () => {
    const {document} = parseHTML(`<html><body><main>
      <p>Visible explanation</p><p style="display:none">Hidden answer key</p>
      <div data-private>Private account note</div><nav>Navigation text</nav>
      <div id="assistant-root">Assistant output</div>
    </main></body></html>`);
    const start = content.indexOf('    function readSummaryPageText()');
    const end = content.indexOf('    // ── Panel open/close helpers', start);
    const context = vm.createContext({document, NodeFilter: {SHOW_TEXT: 4}, getComputedStyle: element => ({
        display: element.getAttribute('style')?.includes('display:none') ? 'none' : 'block',
        visibility: 'visible', opacity: '1',
    })});
    vm.runInContext(content.slice(start, end), context);
    const text = context.readSummaryPageText();
    assert.match(text, /Visible explanation/);
    assert.doesNotMatch(text, /Hidden answer key|Private account note|Navigation text|Assistant output/);
});

test('general scans preserve a typed question within the backend text limit', () => {
    const start = content.indexOf('    function buildGeneralScanText(');
    const end = content.indexOf('    // ── Panel open/close helpers', start);
    const context = vm.createContext({});
    vm.runInContext(content.slice(start, end), context);
    const question = 'Why do these events occur in this order?';
    const text = context.buildGeneralScanText(question, 'p'.repeat(60000));
    assert.equal(text.length, 60000);
    assert.ok(text.startsWith(`[USER QUESTION]\n${question}\n\n[FULL PAGE CONTENT]\n`));
    assert.ok(text.endsWith('p'));
});

test('full-page Vision captures no more than the backend five-image limit', async () => {
    const start = content.indexOf('    async function captureFullPageScreenshots(');
    const end = content.indexOf('    async function visionScan(', start);
    const window = {innerHeight: 800, scrollX: 0, scrollY: 0,
        scrollTo({top}) {this.scrollY = top;}};
    const document = {documentElement: {scrollHeight: 10000, clientHeight: 800}};
    const context = vm.createContext({window, document, panelToken: true,
        setLoading() {}, setTimeout(fn) {fn();},
        safeSendMessage: async () => ({dataUrl: `image-${window.scrollY}`})});
    vm.runInContext(content.slice(start, end), context);
    const images = await context.captureFullPageScreenshots('https://example.test');
    assert.equal(images.length, 5);
    assert.equal(window.scrollY, 0);
});

test('panel exposes direct questions and scans without webpage summary control', () => {
    assert.ok(content.includes('assistant-scan-btn'));
    assert.ok(content.includes('assistant-vision-btn'));
    assert.ok(content.includes('assistant-ask-btn'));
    assert.ok(!content.includes('assistant-summary-btn'));
    assert.ok(!content.includes('assistant-practice-generate-btn'));
    assert.ok(!content.includes('/practice/generate'));
});

test('Ask sends only the typed question and renders an inert answer', async () => {
    const {document} = parseHTML('<html><body><input id="assistant-question-input" value="What is a stack?"><div id="assistant-results"></div></body></html>');
    let sent;
    const start = content.indexOf('    async function askQuestion()');
    const end = content.indexOf('    // ── Helpers', start);
    const context = vm.createContext({document, customQuestionText: 'What is a stack?', isScanning: false,
        setLoading() {}, updateScanControls() {}, showError(message) {throw Error(message);},
        apiRequest: async (path, method, body) => {
            sent = {path, method, body};
            return {ok: true, data: {answer: '<script>unsafe</script>', uncertain: false, provider: 'groq', model: 'test'}};
        }});
    vm.runInContext(content.slice(start, end), context);
    await context.askQuestion();
    assert.equal(sent.path, '/ask');
    assert.equal(sent.body.question, 'What is a stack?');
    assert.equal(Object.keys(sent.body).length, 1);
    assert.match(document.querySelector('#assistant-results').textContent, /<script>unsafe<\/script>/);
    assert.equal(document.querySelectorAll('#assistant-results script').length, 0);
});

test('background allows direct questions and rejects practice and unknown routes', async () => {
    let listener;
    const called = [];
    const chrome = {runtime: {id: 'ours', onInstalled: {addListener() {}}, onMessage: {addListener(fn) {listener = fn;}}},
        alarms: {create() {}, onAlarm: {addListener() {}}}, tabs: {query: async () => []}};
    const context = vm.createContext({chrome, URL, importScripts() {}, console,
        AbortSignal: {timeout: () => ({})}, fetch: async (url) => {
            called.push(url);
            return {ok: true, status: 200, text: async () => '{}'};
        }});
    vm.runInContext(fs.readFileSync(`${__dirname}/background.js`, 'utf8'), context);
    const sender = {id: 'ours', url: 'https://example.test', tab: {id: 1, windowId: 1, url: 'https://example.test'}};
    const send = request => new Promise(resolve => listener(request, sender, resolve));
    assert.equal((await send({action: 'apiRequest', path: '/ask', method: 'POST', body: {question: 'x'}})).ok, true);
    assert.match((await send({action: 'apiRequest', path: '/summarize', method: 'POST', body: {text: 'x'}})).error, /Blocked/);
    assert.match((await send({action: 'apiRequest', path: '/practice/generate', method: 'POST', body: {topic: 'x'}})).error, /Blocked/);
    assert.match((await send({action: 'apiRequest', path: '/unknown', method: 'POST'})).error, /Blocked/);
    assert.equal(called.length, 1);
});
