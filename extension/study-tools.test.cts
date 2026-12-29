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

test('readAskPageText scans the whole body and same-origin frames while excluding hidden, private, and assistant text', () => {
    const {document} = parseHTML(`<html><body>
      <header>Quiz 4 Header Prompt</header>
      <main><p>Main question body</p><p style="display:none">Hidden answer key</p>
      <div data-private>Private token</div><input type="password" value="secret">
      <div id="assistant-root">Assistant output</div></main>
      <aside>Sidebar hint: use binary search</aside>
      <pre>def f():\n    return 1</pre>
      <iframe id="same"></iframe>
    </body></html>`);
    const frameDoc = parseHTML('<html><body><p>Embedded question text</p></body></html>').document;
    document.querySelector('#same').contentDocument = frameDoc;
    const start = content.indexOf('    function readAskPageText(');
    const end = content.indexOf('    // ── Panel open/close helpers', start);
    const context = vm.createContext({
        document,
        window: {getSelection: () => ({toString: () => 'Selected prompt text'})},
        NodeFilter: {SHOW_TEXT: 4},
        getComputedStyle: element => ({
            display: element.getAttribute?.('style')?.includes('display:none') ? 'none' : 'block',
            visibility: 'visible', opacity: '1',
        }),
    });
    vm.runInContext(content.slice(start, end), context);
    const text = context.readAskPageText();
    assert.match(text, /\[SELECTED TEXT\]\nSelected prompt text/);
    assert.match(text, /Quiz 4 Header Prompt/);
    assert.match(text, /Main question body/);
    assert.match(text, /Sidebar hint: use binary search/);
    assert.match(text, /def f\(\):\n    return 1/);
    assert.match(text, /\[EMBEDDED FRAME\]\nEmbedded question text/);
    assert.doesNotMatch(text, /Hidden answer key|Private token|Assistant output|secret/);
});

test('Ask scans the full page, recognizes returned question, and renders inert output', async () => {
    const {document} = parseHTML('<html><body><input id="assistant-question-input" value="Explain this"><div id="assistant-results"></div></body></html>');
    let sent;
    const start = content.indexOf('    async function askQuestion()');
    const end = content.indexOf('    // ── Helpers', start);
    const context = vm.createContext({
        document,
        location: {href: 'https://example.test/page'},
        customQuestionText: 'Explain this',
        isScanning: false,
        readAskPageText: () => 'Q2. What is a stack? A. FIFO B. LIFO',
        setLoading() {},
        updateScanControls() {},
        showError(message) {throw Error(message);},
        apiRequest: async (path, method, body) => {
            sent = {path, method, body};
            return {
                ok: true,
                data: {
                    answer: '<script>unsafe</script>',
                    recognized_question: '<img src=x onerror=alert(1)>Q2. What is a stack?',
                    uncertain: false,
                    provider: 'groq',
                    model: 'test',
                },
            };
        },
    });
    vm.runInContext(content.slice(start, end), context);
    await context.askQuestion();
    assert.equal(sent.path, '/ask');
    assert.equal(sent.body.question, 'Explain this');
    assert.equal(sent.body.page_text, 'Q2. What is a stack? A. FIFO B. LIFO');
    assert.equal(sent.body.url, 'https://example.test/page');
    assert.match(document.querySelector('#assistant-results').textContent, /Recognized question: <img src=x onerror=alert\(1\)>Q2\. What is a stack\?/);
    assert.match(document.querySelector('#assistant-results').textContent, /Scanned page \(36 chars\)/);
    assert.match(document.querySelector('#assistant-results').textContent, /<script>unsafe<\/script>/);
    assert.equal(document.querySelectorAll('#assistant-results script, #assistant-results img').length, 0);
});

test('Ask with empty input still scans the entire page to recognize the question', async () => {
    const {document} = parseHTML('<html><body><input id="assistant-question-input" value=""><div id="assistant-results"></div></body></html>');
    let sent;
    const start = content.indexOf('    async function askQuestion()');
    const end = content.indexOf('    // ── Helpers', start);
    const context = vm.createContext({
        document,
        location: {href: 'https://example.test/quiz'},
        customQuestionText: '',
        isScanning: false,
        readAskPageText: () => 'Which data structure uses LIFO?',
        setLoading() {},
        updateScanControls() {},
        showError(message) {throw Error(message);},
        apiRequest: async (path, method, body) => {
            sent = {path, method, body};
            return {
                ok: true,
                data: {
                    answer: 'Stack',
                    recognized_question: 'Which data structure uses LIFO?',
                    uncertain: false,
                    provider: 'groq',
                    model: 'test',
                },
            };
        },
    });
    vm.runInContext(content.slice(start, end), context);
    await context.askQuestion();
    assert.equal(sent.path, '/ask');
    assert.equal(sent.body.question, '');
    assert.equal(sent.body.page_text, 'Which data structure uses LIFO?');
    assert.match(document.querySelector('#assistant-results').textContent, /Which data structure uses LIFO\?/);
    assert.match(document.querySelector('#assistant-results').textContent, /Stack/);
});

test('Ask shares screen safely, remembers multi-turn chat, and falls back to text when capture fails', async () => {
    const {document} = parseHTML(
        '<html><body><input id="assistant-question-input" value="What does this chart show?">'
        + '<input id="assistant-ask-share-screen" type="checkbox" checked>'
        + '<button id="assistant-ask-clear-btn" hidden>New chat</button>'
        + '<div id="assistant-results"></div></body></html>'
    );
    const shareCheckbox = document.querySelector('#assistant-ask-share-screen');
    shareCheckbox.checked = true;
    const calls = [];
    const root = {style: {visibility: 'visible'}};
    const visibilityDuringCapture = [];
    let captureOk = true;
    const start = content.indexOf('    async function askQuestion()');
    const end = content.indexOf('    // ── Helpers', start);
    const context = vm.createContext({
        document,
        root,
        location: {href: 'https://example.test/chart'},
        customQuestionText: 'What does this chart show?',
        askShareScreen: true,
        askConversation: [],
        isScanning: false,
        readAskPageText: () => 'Quarterly metrics chart',
        setLoading() {},
        updateScanControls() {},
        showError(message) {throw Error(message);},
        safeSendMessage: async req => {
            assert.equal(req.action, 'captureVisibleTab');
            visibilityDuringCapture.push(root.style.visibility);
            return captureOk ? {dataUrl: 'data:image/png;base64,aGVsbG8='} : {error: 'tab unfocused'};
        },
        apiRequest: async (path, method, body) => {
            calls.push({path, method, body});
            return {
                ok: true,
                data: {
                    answer: calls.length === 1 ? 'Revenue grew 20%.' : 'That is $120k total.',
                    recognized_question: calls.length === 1 ? 'Chart revenue growth?' : '',
                    screen_used: Boolean(body.image),
                    uncertain: false,
                    provider: calls.length === 1 ? 'groq' : 'gemini',
                    model: calls.length === 1 ? 'qwen/qwen3.8-27b' : 'gemini-3-flash-preview',
                },
            };
        },
    });
    vm.runInContext(content.slice(start, end), context);

    // Turn 1: captures screen while hiding panel, restores visibility, clears input, shows New chat
    await context.askQuestion();
    assert.deepEqual(visibilityDuringCapture, ['hidden']);
    assert.equal(root.style.visibility, 'visible');
    assert.equal(calls[0].body.image, 'data:image/png;base64,aGVsbG8=');
    assert.equal(calls[0].body.history, undefined);
    assert.equal(document.querySelector('#assistant-question-input').value, '');
    assert.equal(document.querySelector('#assistant-ask-clear-btn').hidden, false);
    assert.match(document.querySelector('#assistant-results').textContent, /Screen shared/);
    assert.match(document.querySelector('#assistant-results').textContent, /Revenue grew 20%\./);

    // Turn 2: follow-up sends prior conversation history and falls back cleanly when capture fails
    captureOk = false;
    document.querySelector('#assistant-question-input').value = 'How much is that in dollars?';
    await context.askQuestion();
    assert.equal(root.style.visibility, 'visible');
    assert.equal(calls[1].body.image, undefined);
    assert.deepEqual(JSON.parse(JSON.stringify(calls[1].body.history)), [
        {role: 'user', content: 'What does this chart show?'},
        {role: 'assistant', content: 'Revenue grew 20%.'},
    ]);
    assert.match(document.querySelector('#assistant-results').textContent, /Revenue grew 20%\./);
    assert.match(document.querySelector('#assistant-results').textContent, /That is \$120k total\./);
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

test('Ask remembers screen across tab navigation and merges previous page text on follow-up', async () => {
    const {document} = parseHTML(`<html><body>
      <input id="assistant-question-input" value="Fix the route">
      <input id="assistant-ask-share-screen" type="checkbox" checked>
      <button id="assistant-ask-clear-btn" hidden></button>
      <div id="assistant-ask-memory-status" hidden></div>
      <div id="assistant-results"></div>
    </body></html>`);
    document.title = 'IDE Tab';
    const root = {style: {visibility: 'visible'}};
    const saved = {};
    let sent;
    const helperStart = content.indexOf('    function formatAskMemoryLabel(');
    const helperEnd = content.indexOf('    try {\n        chrome.storage?.local?.get?.([\'assistantAskShareScreen\'', helperStart);
    const askStart = content.indexOf('    async function askQuestion()');
    const askEnd = content.indexOf('    // ── Helpers', askStart);
    const context = vm.createContext({
        document,
        root,
        location: {href: 'https://learning.ccbp.in/ide/NJSCPQQI13'},
        customQuestionText: 'Fix the route',
        isScanning: false,
        askShareScreen: true,
        askMemoryKey: 'assistantAskMemory',
        askRememberedContext: {
            url: 'https://learning.ccbp.in/question/3a027bb4',
            title: 'User Management',
            pageText: 'Predefined: server.js. Create controllers/authController.js and routes/authRoutes.js.',
            screenshotDataUrl: 'data:image/png;base64,REMEMBERED',
            capturedAt: 1000,
        },
        askConversation: [],
        chrome: {storage: {local: {set(obj) { Object.assign(saved, obj); }}}},
        readAskPageText: () => 'Terminal 0: nxtwave@NJSCPQQI13:~/user_authentication$',
        safeSendMessage: async () => ({error: 'tab unfocused'}),
        setLoading() {},
        updateScanControls() {},
        showAutomationNotice() {},
        showError(message) { throw Error(message); },
        apiRequest: async (path, method, body) => {
            sent = {path, method, body};
            return {
                ok: true,
                data: {
                    answer: 'Add POST /register in routes/authRoutes.js.',
                    recognized_question: 'Fix the route',
                    uncertain: false,
                    provider: 'gemini',
                    model: 'gemini-3-flash-preview',
                    screen_used: true,
                },
            };
        },
    });
    vm.runInContext(content.slice(helperStart, helperEnd) + '\n' + content.slice(askStart, askEnd), context);
    await context.askQuestion();
    assert.equal(sent.body.image, 'data:image/png;base64,REMEMBERED');
    assert.match(sent.body.page_text, /\[REMEMBERED PAGE: User Management/);
    assert.match(sent.body.page_text, /controllers\/authController\.js/);
    assert.match(sent.body.page_text, /\[CURRENT PAGE: https:\/\/learning\.ccbp\.in\/ide\/NJSCPQQI13\]/);
    assert.match(document.querySelector('#assistant-results').textContent, /Remembered screen/);
    assert.match(document.querySelector('#assistant-ask-memory-status').textContent, /Remembered: User Management · Screen attached/);
    assert.equal(document.querySelector('#assistant-ask-memory-status').hidden, false);
    assert.equal(saved.assistantAskMemory.thread.length, 2);
});
