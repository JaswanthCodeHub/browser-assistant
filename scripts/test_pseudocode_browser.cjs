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

const fullCode = `deletionBST(root, target)
{
    if (!root) return null
    if (target < root->data) {
        root->left = deletionBST(root->left, target)
        return root
    }
    else if (target > root->data) {
        root->right = deletionBST(root->right, target)
        return root
    }
    if (!root->left) {
        temp = root->right
        delete root
        return temp
    }
    else if (!root->right) {
        temp = root->left
        delete root
        return temp
    }
    // The decisive replacement branch is below the visible editor viewport.
    temp = root->left
    while (temp->right != null) temp = temp->right
    root->data = temp->data
    root->left = deletionBST(root->left, temp->data)
    return root // OFFSCREEN_PREDECESSOR_TAIL
}`;
const tree = 'root = 10 5 15 3 7 13 17 null null null null 11 14';
const options = [
    '10 5 13 3 7 14 17 11',
    '10 5 13 3 7 17 11 14',
    '10 5 17 3 7 13 11 14',
    '10 5 14 3 7 13 17 11',
];

test('pseudocode practice preserves full inputs and gates automatic selection in actual Chrome', {timeout: 60_000}, async () => {
    const browser = await chromium.launch({
        executablePath: process.env.ASSISTANT_TEST_CHROME || (fs.existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
            ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined),
        headless: true,
    });
    try {
        console.log(`Pseudocode browser QA: ${browser.version()}; synthetic split-pane HTML, full Ace model and mocked provider only.`);
        for (const route of ['primitive-coding', 'primitive-coding-review']) for (const agreement of [undefined, false, true]) {
            const page = await browser.newPage();
            const network = [];
            try {
                await page.route('**/*', incoming => {
                    network.push(incoming.request().url());
                    return incoming.fulfill({contentType: 'text/html', body: `<!doctype html><html><head><style>
                        main {display:flex; gap:20px} .question-pane {width:360px} pre {width:230px; overflow:auto}
                        .ace_editor {width:700px; height:400px} label {display:block; margin:14px}
                        </style></head><body><main>
                        <section class="question-pane">
                        <div id="generic-question-wrapper-id"><p>In the given pseudo-code, what will be the level order output if node <code id="target">15</code> is deleted in the given input?</p>
                        <pre id="input">${tree}</pre></div>
                        <fieldset>
                        ${options.map((text, index) => `<label><input type="radio" name="answer" value="${index}">${text}</label>`).join('')}
                        </fieldset><button id="submit">Submit</button></section>
                        <aside><div class="ace_editor"><div class="ace_gutter"><div class="ace_gutter-cell">1</div></div>
                        <div class="ace_line">deletionBST(root, target)</div><div class="ace_line">{</div>
                        <div class="ace_line">if (!root) return null</div></div></aside>
                        </main></body></html>`});
                });
                const url = `https://learning.ccbp.in/${route}/practice/synthetic/question`;
                await page.goto(url);
                await page.addScriptTag({path: path.join(root, 'extension/editor-bridge.js')});
                await page.addScriptTag({path: path.join(root, 'extension/automation-policy.js')});
                await page.evaluate(({agreement, fullCode, options}) => {
                    document.querySelector('.ace_editor').env = {editor: {getValue: () => fullCode}};
                    const real = window.BrowserAssistantAutomationPolicy.getAdapter('semantic-mcq');
                    const adapter = {id: real.id, getQuestion: doc => real.getQuestion(doc), isComplete: () => false};
                    globalThis.qa = {agreement, requests: [], clicks: 0, submits: 0, snapshots: 0, fullCode};
                    document.querySelectorAll('input[type="radio"]').forEach(input => input.addEventListener('click', () => qa.clicks++));
                    globalThis.automationPolicy = {canExecute: () => true};
                    globalThis.getAutomationAdapter = () => adapter;
                    globalThis.getAutomationContext = () => ({mode: 'FULL', target: {id: 'ccbp-learning-practice'}});
                    globalThis.automation = {runId: 0, running: false, processed: new Set()};
                    globalThis.updateAutomationUI = () => {
                        if (automation.state === 'WAITING_FOR_REVIEW' && !qa.reviewSeen) {
                            qa.reviewSeen = true;
                            qa.reviewError = automation.error;
                            stopAutomation('PAUSED');
                        }
                    };
                    globalThis.waitWhilePaused = async () => automation.running;
                    globalThis.stopAutomation = state => {automation.running = false; automation.runId++; automation.state = state;};
                    window.BrowserAssistantQuestionVisuals = {nodes: () => []};
                    globalThis.safeSendMessage = async message => {
                        if (message.action !== 'mcqSnippets') throw Error('Unexpected action: ' + message.action);
                        qa.snapshots++;
                        return browserAssistantReadMcqSnippets();
                    };
                    globalThis.requestPracticeAnswer = async (_question, _runId, requestPath, body) => {
                        qa.requests.push({path: requestPath, body});
                        return {data: {answer_verified: true, answer_agreement: qa.agreement,
                            results: JSON.stringify([{type: 'mcq', answer: 'Option D: ' + options[3]}])}};
                    };
                    globalThis.waitForOptionSelection = async () => getAuthorizedQuestion();
                    globalThis.waitForQuestionSubmit = async () => ({button: document.querySelector('#submit')});
                    globalThis.submitPracticeAnswer = async () => {
                        qa.submits++;
                        automation.running = false;
                        automation.state = 'COMPLETED';
                        return true;
                    };
                }, {agreement, fullCode, options});
                await page.addScriptTag({content: [
                    section('    function isClassQuizRoute(', '    let lastObservedAutomationUrl'),
                    section('    function normalizeAutomationText(', '    const AUTO_RESUME_KEY'),
                    section('    function answerIndexesFromResult(', '    function updateAutomationUI('),
                    section('    async function continueAfterUnverifiedQuestion(', '    async function solveCompoundQuestion('),
                    section('    async function startPracticeAutomation(', '    async function requestPracticeAnswer('),
                ].join('\n')});
                const result = await page.evaluate(async () => {
                    const initial = getAuthorizedQuestion();
                    if (!initial) throw Error('Synthetic question was not detected.');
                    const identity = initial.identityText;
                    await startPracticeAutomation();
                    document.querySelector('#target').textContent = '10';
                    const changed = getAuthorizedQuestion();
                    return {requests: qa.requests, snapshots: qa.snapshots, clicks: qa.clicks, submits: qa.submits,
                        state: automation.state, error: automation.error, identity,
                        changedIdentity: changed.identityText,
                        selected: [...document.querySelectorAll('input[type="radio"]')].map(input => input.checked),
                        viewport: document.querySelector('.ace_editor').textContent};
                });
                assert.equal(result.requests.length, 1);
                assert.equal(result.requests[0].path, '/solve');
                assert.equal(result.requests[0].body.require_answer_agreement, true);
                assert.match(result.requests[0].body.text, /node 15 is deleted/);
                assert.ok(result.requests[0].body.text.includes(tree), 'full horizontally clipped tree input is retained');
                assert.ok(result.requests[0].body.text.includes(fullCode), 'offscreen replacement branch is included');
                assert.doesNotMatch(result.viewport, /OFFSCREEN_PREDECESSOR_TAIL/);
                assert.match(result.identity, /15/);
                assert.match(result.identity, /11 14/);
                assert.notEqual(result.identity, result.changedIdentity, 'changing the inline deletion target invalidates question identity');
                assert.equal(result.clicks, agreement === true ? 1 : 0);
                assert.equal(result.submits, agreement === true ? 1 : 0);
                assert.deepEqual(result.selected, [false, false, false, agreement === true]);
                assert.equal(result.snapshots, agreement === true ? 2 : 1);
                if (agreement === true) assert.equal(result.state, 'COMPLETED');
                else {
                    assert.equal(result.state, 'PAUSED');
                    assert.match(result.error, /independent.*agreement|agreement.*required/i);
                }
                assert.deepEqual(network, [url]);
                console.log(`${route} agreement=${agreement}: selections=${result.clicks}; mocked submissions=${result.submits}`);
            } finally {await page.close();}
        }
    } finally {await browser.close();}
});
