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

test('classroom single-choice agreement gate in real Chromium', {timeout: 60_000}, async () => {
    const browser = await chromium.launch({
        executablePath: process.env.ASSISTANT_TEST_CHROME || (fs.existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
            ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined),
        headless: true,
    });
    try {
        console.log(`Browser QA: ${browser.version()}; synthetic HTML and mocked model responses only.`);
        for (const agreement of [undefined, false, true]) {
            const page = await browser.newPage();
            try {
                // Fulfill every request locally: never open a live portal/exam.
                await page.route('**/*', route => route.fulfill({contentType: 'text/html', body: `<!doctype html>
                    <html><body><main>
                    <div id="exam-question-wrapper-id">What is the result of 2 + 2?</div>
                    <fieldset><legend>What is the result of 2 + 2?</legend>
                    <label><input type="radio" name="answer" value="four">4</label>
                    <label><input type="radio" name="answer" value="five">5</label>
                    </fieldset><button id="submit" type="button">Submit</button>
                    </main></body></html>`}));
                await page.goto('https://learning.ccbp.in/primitive-coding/quiz/synthetic/question');
                await page.addScriptTag({path: path.join(root, 'extension/automation-policy.js')});
                await page.evaluate(value => {
                    globalThis.chrome = {runtime: {id: 'mock-classroom-browser-test'}};
                    globalThis.automation = {running: false, runId: 0, processed: new Set()};
                    globalThis.automationPolicy = window.BrowserAssistantAutomationPolicy;
                    globalThis.qa = {clicks: 0, submits: 0, requests: [], agreement: value};
                    document.querySelectorAll('input[type="radio"]').forEach(node => node.addEventListener('click', () => qa.clicks++));
                    document.querySelector('#submit').addEventListener('click', () => qa.submits++);
                    globalThis.getAutomationContext = () => ({mode: 'FULL', authorizationVerified: true,
                        target: {id: 'ccbp-learning-practice', authorized: true, capabilities: {detect: true, read: true, select: true, validate: true, click: true, submit: true}},
                        page: {authorized: true}});
                    globalThis.getAutomationAdapter = () => automationPolicy.getAdapter('semantic-mcq');
                    globalThis.updateAutomationUI = () => {};
                    globalThis.waitWhilePaused = async () => automation.running;
                    globalThis.requestPracticeAnswer = async (_question, _runId, _path, body) => {
                        qa.requests.push(body);
                        return {data: {answer_verified: true, answer_agreement: qa.agreement,
                            results: JSON.stringify([{type: 'mcq', answer: 'Option A: 4'}])}};
                    };
                    globalThis.stopAutomation = state => {automation.running = false; automation.state = state;};
                    globalThis.waitForOptionSelection = async () => getAuthorizedQuestion();
                    globalThis.waitForQuestionSubmit = async () => ({button: document.querySelector('#submit')});
                    globalThis.submitPracticeAnswer = async (_question, button) => {
                        button.click(); automation.completed++; automation.running = false; automation.state = 'COMPLETED'; return true;
                    };
                }, agreement);
                await page.addScriptTag({content: [
                    section('    function normalizeAutomationText(', '    const AUTO_RESUME_KEY'),
                    section('    function isClassQuizRoute(', '    let lastObservedAutomationUrl'),
                    section('    function answerIndexesFromResult(', '    function updateAutomationUI('),
                    section('    async function startPracticeAutomation(', '    async function readMcqSnippetSnapshot('),
                ].join('\n')});
                const result = await page.evaluate(async () => {
                    await startPracticeAutomation();
                    return {clicks: qa.clicks, submits: qa.submits, strict: qa.requests[0]?.require_answer_agreement,
                        calls: qa.requests.length, state: automation.state, error: automation.error,
                        selected: [...document.querySelectorAll('input[type="radio"]')].map(node => node.checked)};
                });
                assert.equal(result.calls, 1);
                assert.equal(result.strict, true);
                assert.equal(result.clicks, agreement === true ? 1 : 0);
                assert.equal(result.submits, agreement === true ? 1 : 0);
                assert.deepEqual(result.selected, agreement === true ? [true, false] : [false, false]);
                assert.equal(result.state, agreement === true ? 'COMPLETED' : 'PAUSED');
                if (agreement !== true) assert.match(result.error, /independent agreement before selection/);
                console.log(`agreement=${agreement}: ${result.state}; radio clicks=${result.clicks}; submits=${result.submits}`);
            } finally {
                await page.close();
            }
        }
    } finally {
        await browser.close();
    }
});
