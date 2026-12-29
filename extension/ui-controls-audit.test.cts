const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {parseHTML} = require('linkedom');

const content = fs.readFileSync(`${__dirname}/content.js`, 'utf8');
const journalSource = fs.readFileSync(`${__dirname}/journal-automation.js`, 'utf8');

test('escapeHtml escapes double and single quotes for attribute safety', () => {
    const {document} = parseHTML('<!doctype html><body></body>');
    const ctx = vm.createContext({document});
    const start = content.indexOf('    function escapeHtml(');
    vm.runInContext(content.slice(start, content.indexOf('    function formatLanguageName(', start)), ctx);
    const escaped = ctx.escapeHtml(`a "quoted" & 'single' <tag>`);
    assert.equal(escaped, 'a &quot;quoted&quot; &amp; &#39;single&#39; &lt;tag&gt;');
});

test('renderFullResults omits hardcoded light-mode color on theory text and tags summary controls', () => {
    const {document} = parseHTML('<!doctype html><body><div id="results"></div></body></html>');
    const container = document.querySelector('#results');
    const ctx = vm.createContext({document});
    const start = content.indexOf('    function renderFullResults(');
    vm.runInContext(content.slice(start, content.indexOf('    function formatLanguageName(', start)), ctx);
    ctx.renderFullResults(container, [{
        type: 'theory',
        question: 'Explain TCP vs UDP',
        answer: 'TCP is connection-oriented.',
        reasoning: 'Because of the handshake.',
    }], 'groq');
    const theoryBody = container.querySelector('.assistant-theory-text');
    assert.ok(theoryBody);
    assert.doesNotMatch(theoryBody.getAttribute('style') || '', /#202124|color\s*:/i);
    const summary = container.querySelector('details.assistant-reasoning summary');
    assert.equal(summary.getAttribute('data-panel-control'), 'reasoning-0');
});

test('apiRequest marks server offline on Backend is offline errors', async () => {
    let status = true;
    const ctx = vm.createContext({
        setServerStatus(online) { status = online; },
        safeSendMessage: async () => ({error: 'Backend is offline. Check the configured server.'}),
    });
    const start = content.indexOf('    async function apiRequest(');
    vm.runInContext(content.slice(start, content.indexOf('    async function saveScanHistory(', start)), ctx);
    await assert.rejects(ctx.apiRequest('/solve', 'POST', {}), /Backend is offline/);
    assert.equal(status, false);
});

test('askQuestion renders answer even if customQuestionText drifted or QA tab was active', async () => {
    const {document} = parseHTML('<!doctype html><body><div id="assistant-root"><div id="assistant-qa-panel"></div></div></body></html>');
    let renders = 0;
    const ctx = vm.createContext({
        document,
        customQuestionText: 'stale value',
        isScanning: false,
        isCollapsed: false,
        selectedTab: 'qa',
        selectedMode: 'auto',
        render() {
            renders++;
            const root = document.getElementById('assistant-root');
            root.innerHTML = '<input id="assistant-question-input" value="Fresh question?"><div id="assistant-results"></div>';
        },
        setLoading() {},
        updateScanControls() {},
        showError(msg) { throw new Error(msg); },
        apiRequest: async () => ({ok: true, data: {answer: 'Fresh answer.', provider: 'groq', model: 'test', uncertain: false}}),
    });
    const start = content.indexOf('    async function askQuestion(');
    vm.runInContext(content.slice(start, content.indexOf('    // ── Helpers', start)), ctx);
    ctx.customQuestionText = 'Fresh question?';
    await ctx.askQuestion();
    assert.equal(renders, 1);
    assert.match(document.querySelector('#assistant-results').textContent, /Fresh answer\./);
    assert.equal(ctx.isScanning, false);
});

test('extractSmartText deduplicates nested question and main containers', () => {
    const {document, window} = parseHTML(`<!doctype html><body><main>
        <div class="question-wrapper">
            <div class="question">What is 2 + 2? Please pick the exact option from below and verify carefully before submitting your answer to this problem.</div>
        </div>
        <aside>Sidebar unrelated text that is long enough to be skipped</aside>
    </main></body></html>`);
    const ctx = vm.createContext({document, window, selectedMode: 'mcq', console});
    const start = content.indexOf('    function extractSmartText(');
    vm.runInContext(content.slice(start, content.indexOf('    function openPanel(', start)), ctx);
    const detectStart = content.indexOf('    function detectPracticeType(');
    vm.runInContext(content.slice(detectStart, content.indexOf('    function selectTab(', detectStart)), ctx);
    const extracted = ctx.extractSmartText();
    const occurrences = extracted.split('What is 2 + 2?').length - 1;
    assert.equal(occurrences, 1, `Expected single occurrence, got ${occurrences} in: ${extracted}`);
    assert.doesNotMatch(extracted, /Sidebar unrelated/);
});

test('toggleDirectAutomation resets singleQuestion/selectOnly and catches button start errors', async () => {
    const automation = {
        running: false, paused: false, runId: 0, processed: new Set(),
        completed: 0, error: '', singleQuestion: true, selectOnly: true, state: 'IDLE',
    };
    const notices = [];
    const ctx = vm.createContext({
        automation,
        directRun: null,
        directRunStarting: false,
        window: {},
        location: {origin: 'https://learning.ccbp.in', pathname: '/practice/1'},
        document: {querySelector: () => null},
        crypto: {randomUUID: () => 'run-uuid'},
        getAutomationContext: () => ({mode: 'FULL', target: {id: 'ccbp-learning-practice'}}),
        getAutomationAdapter: () => ({getStartPractice: () => null, isWaitingForInstructor: () => false}),
        getAuthorizedQuestion: () => ({type: 'mcq', options: [{}, {}]}),
        automationPolicy: {canExecute: () => true},
        saveDirectRun() {},
        updateDirectRun() {},
        updateAutomationUI() {},
        showAutomationNotice(msg) { notices.push(msg); },
        startPracticeAutomation: async () => { throw new Error('Start boom'); },
        stopAutomation(reason) { automation.running = false; automation.state = reason; },
    });
    const start = content.indexOf('    function toggleDirectAutomation(');
    vm.runInContext(content.slice(start, content.indexOf('    function handleAutomationShortcut(', start)), ctx);
    ctx.toggleDirectAutomation(true);
    assert.equal(automation.singleQuestion, false);
    assert.equal(automation.selectOnly, false);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(automation.state, 'ERROR');
    assert.equal(automation.error, 'Start boom');
    assert.deepEqual(notices, []);
});

test('assistant-journal-ready re-renders QA Control even when panel is already open on another tab', () => {
    let handler = null;
    let renders = 0;
    let opens = 0;
    const lifecycle = {signal: {}};
    const document = {addEventListener: (event, fn) => { if (event === 'assistant-journal-ready') handler = fn; }};
    const ctx = vm.createContext({
        document,
        lifecycle,
        selectedTab: 'auto',
        isCollapsed: false,
        isHidden: false,
        window: {BrowserAssistantJournal: {matches: () => true}},
        render() { renders++; },
        openPanel() { opens++; },
    });
    const start = content.indexOf("    document.addEventListener('assistant-journal-ready'");
    vm.runInContext(content.slice(start, content.indexOf('    function getAutomationContext(', start)), ctx);
    handler({type: 'assistant-journal-ready'});
    assert.equal(ctx.selectedTab, 'qa');
    assert.equal(renders, 1);
    assert.equal(opens, 0);
});

test('journal-automation attaches stable data-panel-control IDs and throttles unchanged notify()', () => {
    const {document, window} = parseHTML('<!doctype html><html><body></body></html>');
    window.HTMLElement.prototype.getClientRects = () => [{}];
    let updates = 0;
    let tick = null;
    document.addEventListener('assistant-journal-update', () => { updates++; });
    const globals = {
        document,
        location: {origin: 'https://sidus.net', pathname: '/modules/reflective-journal/test-1'},
        Event: window.Event,
        HTMLElement: window.HTMLElement,
        sessionStorage: {getItem: () => null, setItem() {}, removeItem() {}},
        setInterval: (fn, ms) => { if (ms === 1000 && !tick) tick = fn; return 1; },
        clearInterval() {},
        setTimeout: fn => { fn(); return 1; },
        chrome: {runtime: {getManifest: () => ({version: '2.9.65'})}},
    };
    globals.window = globals;
    vm.runInNewContext(journalSource, globals);
    assert.ok(document.querySelector('#assistant-journal select[data-panel-control="journal-subject"]'));
    assert.ok(document.querySelector('#assistant-journal select[data-panel-control="journal-number"]'));
    assert.ok(document.querySelector('#assistant-journal textarea[data-panel-control="journal-notes"]'));
    assert.ok(document.querySelector('#assistant-journal button[data-panel-control="journal-submit"]'));
    assert.equal(typeof tick, 'function');
    const before = updates;
    tick();
    tick();
    assert.equal(updates, before, '1s poll tick with unchanged state must not re-emit assistant-journal-update');
});

test('question-visuals caches positive health check per apiRequest', async () => {
    const {document, window} = parseHTML('<!doctype html><body></body></html>');
    const ctx = vm.createContext({document, window, URL, location: {href: 'https://example.test'}});
    vm.runInContext(fs.readFileSync(`${__dirname}/question-visuals.js`, 'utf8'), ctx);
    let calls = 0;
    const api = async () => {
        calls++;
        return {ok: true, data: {vision_question_context: true, vision_batching: true}};
    };
    await ctx.window.BrowserAssistantQuestionVisuals.requireBackend(api, 1);
    await ctx.window.BrowserAssistantQuestionVisuals.requireBackend(api, 5);
    assert.equal(calls, 1);
});
