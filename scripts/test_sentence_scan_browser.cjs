const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');

const root = path.resolve(__dirname, '..');
const content = fs.readFileSync(path.join(root, 'extension/content.js'), 'utf8');
const fragments = 'available / or / are / either / teachers / the / the / principal';
const answer = 'Either the principal or the teachers are available.';
function section(start, end) {
    const from = content.indexOf(start);
    const to = content.indexOf(end, from);
    assert.ok(from >= 0 && to > from, `Missing built function: ${start}`);
    return content.slice(from, to);
}

test('typed sentence Text and Vision scans preserve fragments and require agreement in actual Chrome', {timeout: 60_000}, async () => {
    const browser = await chromium.launch({headless: true,
        executablePath: process.env.ASSISTANT_TEST_CHROME || (fs.existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
            ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined)});
    try {
        console.log(`Sentence scan browser QA: ${browser.version()}; locally fulfilled question, fixture image and mocked providers only.`);
        for (const mode of ['text', 'vision']) for (const agreement of [undefined, false, true]) {
            const page = await browser.newPage();
            const network = [];
            const url = 'https://learning.ccbp.in/default-question/practice/synthetic/sentence';
            try {
                await page.route('**/*', route => {
                    network.push(route.request().url());
                    return route.fulfill({contentType: 'text/html', body: `<!doctype html><html><body><main>
                        <section id="generic-question-container">
                        <div id="generic-question-wrapper-id"><p>Instruction: Rearrange the jumbled sentence.</p>
                        <p id="parts">${fragments}</p></div>
                        <div><textarea placeholder="Enter your answer"></textarea><button id="submit">SUBMIT</button>
                        <button>SKIP</button><span role="timer">Try again in 9 seconds</span></div>
                        </section></main></body></html>`});
                });
                await page.goto(url);
                await page.addScriptTag({path: path.join(root, 'extension/automation-policy.js')});
                await page.evaluate(({agreement, answer}) => {
                    globalThis.chrome = {runtime: {id: 'synthetic-sentence-browser-test'}};
                    globalThis.automationPolicy = window.BrowserAssistantAutomationPolicy;
                    globalThis.qa = {agreement, answer, requests: [], displayed: [], errors: [], captures: 0, submits: 0};
                    document.querySelector('#submit').addEventListener('click', () => qa.submits++);
                    globalThis.getAutomationContext = () => ({mode: 'FULL', authorizationVerified: true,
                        target: {id: 'ccbp-learning-practice', authorized: true, capabilities: {detect: true, read: true}},
                        page: {authorized: true}});
                    globalThis.getAutomationAdapter = () => automationPolicy.getAdapter('semantic-mcq');
                    window.BrowserAssistantQuestionVisuals = {nodes: () => []};
                    globalThis.root = document.createElement('div'); root.id = 'assistant-root'; document.body.append(root);
                    globalThis.journalCountdownBadge = null;
                    globalThis.panelToken = 'synthetic-sentence-qa';
                    globalThis.selectedMode = 'auto'; globalThis.isScanning = false; globalThis.isCollapsed = false;
                    globalThis.render = () => {}; globalThis.setLoading = () => {}; globalThis.updateScanControls = () => {};
                    globalThis.detectPracticeType = () => 'auto';
                    globalThis.displayResults = results => qa.displayed.push(results);
                    globalThis.showError = error => qa.errors.push(error);
                    globalThis.safeSendMessage = async message => {
                        if (message.action !== 'captureVisibleTab') throw Error('Unexpected action: ' + message.action);
                        qa.captures++;
                        return {dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP1sAAAAASUVORK5CYII='};
                    };
                    globalThis.apiRequest = async (requestPath, _method, body) => {
                        qa.requests.push({path: requestPath, body});
                        return {ok: true, data: {answer_verified: true, answer_agreement: qa.agreement,
                            results: JSON.stringify([{type: 'mcq', answer: qa.answer}]), provider: 'mock'}};
                    };
                }, {agreement, answer});
                await page.addScriptTag({content: [
                    section('    function normalizeAutomationText(', '    const AUTO_RESUME_KEY'),
                    section('    function answerIndexesFromResult(', '    function updateAutomationUI('),
                    section('    function mcqTextWithFullSnippets(', '    async function readMcqSnippetSnapshot('),
                    section('    async function visionScan(', '    // ── Page text scan'),
                    section('    async function scanPage(', '    // ── Helpers'),
                ].join('\n')});
                const result = await page.evaluate(async mode => {
                    const question = getAuthorizedQuestion();
                    if (mode === 'text') await scanPage(); else await visionScan();
                    return {question: {type: question.type, options: question.options.length}, requests: qa.requests,
                        displayed: qa.displayed, errors: qa.errors, captures: qa.captures, submits: qa.submits,
                        field: document.querySelector('textarea').value};
                }, mode);
                assert.deepEqual(result.question, {type: 'short-answer', options: 0});
                assert.equal(result.requests.length, 1);
                assert.equal(result.requests[0].path, mode === 'text' ? '/solve' : '/solve-vision');
                assert.equal(result.requests[0].body.require_answer_agreement, true);
                assert.match(result.requests[0].body.text, /Question format: Sentence rearrangement\./);
                assert.ok(result.requests[0].body.text.includes(fragments));
                assert.equal(result.displayed.length, agreement === true ? 1 : 0);
                if (agreement === true) {
                    assert.equal(result.displayed[0][0].answer, answer);
                    assert.deepEqual(result.errors, []);
                } else assert.match(result.errors[0], /independent.*agreement|agreement.*required/i);
                assert.equal(result.captures, mode === 'vision' ? 1 : 0);
                assert.equal(result.field, '', 'manual scans must not fill the answer field');
                assert.equal(result.submits, 0, 'manual scans must not submit');
                assert.deepEqual(network, [url]);
                console.log(`${mode} agreement=${agreement}: displayed=${result.displayed.length}; field untouched; submissions=0`);
            } finally {await page.close();}
        }
    } finally {await browser.close();}
});
