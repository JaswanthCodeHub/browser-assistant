const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');

const root = path.resolve(__dirname, '..');
const content = fs.readFileSync(path.join(root, 'extension/content.js'), 'utf8');
function section(start, end) {
    const from = content.indexOf(start);
    const to = content.indexOf(end, from);
    assert.ok(from >= 0 && to > from, `Missing built function: ${start}`);
    return content.slice(from, to);
}

test('manual Text and Vision agreement gates in real Chromium', {timeout: 60_000}, async () => {
    const browser = await chromium.launch({
        executablePath: process.env.ASSISTANT_TEST_CHROME || (fs.existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
            ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined),
        headless: true,
    });
    try {
        console.log(`Browser QA: ${browser.version()}; synthetic HTML, fixture image and mocked model responses only.`);
        for (const mode of ['text', 'vision']) for (const agreement of [undefined, false, true]) {
            const page = await browser.newPage();
            try {
                await page.route('**/*', route => route.fulfill({contentType: 'text/html', body: `<!doctype html>
                    <html><body><main>
                    <div id="exam-question-wrapper-id"><p>What is the result of this program?</p>
                    <pre>answer = 2 + 2\nprint(answer) # INLINE_CONTEXT_SENTINEL</pre></div>
                    <fieldset><legend>What is the result of this program?</legend>
                    <label><input type="radio" name="answer" value="four">4</label>
                    <label><input type="radio" name="answer" value="five">5</label>
                    </fieldset><button id="submit" type="button">Submit</button>
                    </main></body></html>`}));
                await page.goto('https://learning.ccbp.in/primitive-coding/quiz/synthetic/question');
                await page.addScriptTag({path: path.join(root, 'extension/automation-policy.js')});
                await page.evaluate(value => {
                    globalThis.chrome = {runtime: {id: 'mock-manual-scan-browser-test'}};
                    globalThis.automationPolicy = window.BrowserAssistantAutomationPolicy;
                    globalThis.qa = {displayed: [], errors: [], requests: [], captures: 0, agreement: value};
                    globalThis.getAutomationContext = () => ({mode: 'FULL', authorizationVerified: true,
                        target: {id: 'ccbp-learning-practice', authorized: true, capabilities: {detect: true, read: true}},
                        page: {authorized: true}});
                    globalThis.getAutomationAdapter = () => automationPolicy.getAdapter('semantic-mcq');
                    window.BrowserAssistantQuestionVisuals = {nodes: () => []};
                    globalThis.root = document.createElement('div'); root.id = 'assistant-root'; document.body.append(root);
                    globalThis.journalCountdownBadge = null;
                    globalThis.panelToken = 'synthetic-browser-qa';
                    globalThis.selectedMode = 'mcq';
                    globalThis.isScanning = false; globalThis.isCollapsed = false;
                    globalThis.render = () => {};
                    globalThis.setLoading = () => {};
                    globalThis.updateScanControls = () => {};
                    globalThis.detectPracticeType = () => 'mcq';
                    globalThis.displayResults = results => qa.displayed.push(results);
                    globalThis.showError = message => qa.errors.push(message);
                    globalThis.safeSendMessage = async message => {
                        if (message.action !== 'captureVisibleTab') throw Error('Unexpected browser action');
                        qa.captures++;
                        // Static one-pixel PNG fixture; no screen capture occurs.
                        return {dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP1sAAAAASUVORK5CYII='};
                    };
                    globalThis.apiRequest = async (requestPath, _method, body) => {
                        qa.requests.push({path: requestPath, body});
                        return {ok: true, data: {answer_verified: true, answer_agreement: qa.agreement,
                            results: JSON.stringify([{type: 'mcq', answer: 'Option A: 4'}]), provider: 'mock'}};
                    };
                }, agreement);
                await page.addScriptTag({content: [
                    section('    function normalizeAutomationText(', '    const AUTO_RESUME_KEY'),
                    section('    function answerIndexesFromResult(', '    function updateAutomationUI('),
                    section('    function mcqTextWithFullSnippets(', '    async function readMcqSnippetSnapshot('),
                    section('    async function visionScan(', '    // ── Page text scan'),
                    section('    async function scanPage(', '    // ── Helpers'),
                ].join('\n')});
                const result = await page.evaluate(async mode => {
                    if (mode === 'text') await scanPage(); else await visionScan();
                    return {displayed: qa.displayed.length, errors: qa.errors, requests: qa.requests,
                        captures: qa.captures, selected: [...document.querySelectorAll('input[type="radio"]')].some(node => node.checked)};
                }, mode);
                assert.equal(result.requests.length, 1);
                assert.equal(result.requests[0].path, mode === 'text' ? '/solve' : '/solve-vision');
                assert.equal(result.requests[0].body.require_answer_agreement, true);
                assert.match(result.requests[0].body.text, /print\(answer\) # INLINE_CONTEXT_SENTINEL/);
                assert.equal(result.displayed, agreement === true ? 1 : 0);
                assert.equal(result.selected, false);
                assert.equal(result.captures, mode === 'vision' ? 1 : 0);
                if (agreement === true) assert.deepEqual(result.errors, []);
                else assert.match(result.errors[0], /independent.*agreement|agreement.*required/i);
                console.log(`${mode} agreement=${agreement}: displayed=${result.displayed}; selected=${result.selected}`);
            } finally {
                await page.close();
            }
        }
    } finally {
        await browser.close();
    }
});
