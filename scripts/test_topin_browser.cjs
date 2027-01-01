const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const content = fs.readFileSync(path.join(root, 'extension/content.js'), 'utf8');
const section = (from, to) => content.slice(content.indexOf(from), content.indexOf(to, content.indexOf(from)));

test('Chromium Topin assessment & assignment: CM6/Monaco/Ace read/write, language context, and Save & Continue', { timeout: 90000 }, async () => {
    const browser = await chromium.launch({
        headless: true,
        executablePath: process.env.ASSISTANT_TEST_CHROME || (fs.existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe') ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined),
    });
    try {
        // 1. Coding problem on assignment.topin.tech with CM6 DOM + Python 3 (3.10) + split-pane layout
        const page = await browser.newPage();
        try {
            await page.route('**/*', route => route.fulfill({
                contentType: 'text/html',
                body: `<!doctype html><html><body>
                    <div style="display:flex;gap:16px">
                        <div style="flex:1">
                            <h2>Array Prefix Sums</h2>
                            <p>Given an integer array of length n, compute prefix sums. Read n from stdin and output space-separated sums.</p>
                            <pre>Sample Input 1\n3\n1 2 3\nSample Output 1\n1 3 6</pre>
                        </div>
                        <div style="flex:1">
                            <select aria-label="Language"><option selected>Python 3 (3.10)</option><option>C++ 17 (GCC 11)</option></select>
                            <div class="cm-editor" data-language="Python 3 (3.10)">
                                <div class="cm-scroller"><div class="cm-content" contenteditable="true" role="textbox"><div class="cm-line">def solve():</div><div class="cm-line">    pass</div></div></div>
                            </div>
                            <button type="button">Compile &amp; Run</button>
                            <button type="button">Submit Answer</button>
                        </div>
                    </div>
                </body></html>`,
            }));
            await page.goto('https://assignment.topin.tech/assignment/42');
            for (const file of ['extension/automation-policy.js', 'extension/editor-bridge.js', 'extension/coding-automation.js', 'extension/coding-context.js', 'extension/answer-requests.js']) {
                await page.addScriptTag({ path: path.join(root, file) });
            }
            await page.evaluate(() => {
                let cmText = 'def solve():\n    pass';
                const cmEl = document.querySelector('.cm-editor');
                if (cmEl) {
                    const view = {
                        state: { readOnly: false, doc: { get length() { return cmText.length; }, toString: () => cmText } },
                        dispatch({ changes }) {
                            const list = Array.isArray(changes) ? changes : [changes];
                            for (const c of list) cmText = cmText.slice(0, c.from) + (c.insert || '') + cmText.slice(c.to);
                        },
                    };
                    cmEl.cmView = { view };
                }
                globalThis.qa = { requests: [], displayed: [], errors: [] };
                globalThis.root = document.createElement('div');
                root.id = 'assistant-root';
                document.body.append(root);
                root.innerHTML = '<div id="assistant-results"></div>';
                globalThis.selectedMode = 'code';
                globalThis.isScanning = false;
                globalThis.isCollapsed = false;
                globalThis.codingScanRevision = 0;
                globalThis.journalCountdownBadge = null;
                globalThis.panelToken = 'topin-fixture';
                globalThis.getAuthorizedQuestion = () => {
                    const q = BrowserAssistantCoding.getQuestion(document);
                    return q ? { ...q, signature: 'code:topin:42' } : null;
                };
                globalThis.render = () => {};
                globalThis.setLoading = () => {};
                globalThis.updateScanControls = () => {};
                globalThis.detectPracticeType = () => 'code';
                globalThis.displayResults = results => qa.displayed.push(results);
                globalThis.showError = message => qa.errors.push(message);
                globalThis.showCodingLanguageChoice = message => qa.errors.push(message);
                globalThis.safeSendMessage = async req => {
                    if (req.action === 'codingEditor') {
                        return req.operation === 'inspect'
                            ? browserAssistantInspectEditor(req.selector)
                            : browserAssistantEditor(req.operation, req.selector, req.expected, req.value);
                    }
                    return { ok: true };
                };
                globalThis.apiRequest = async (endpoint, _method, body) => {
                    qa.requests.push({ endpoint, body });
                    return {
                        ok: true,
                        data: {
                            request_id: body.coding_context.request_id,
                            context_fingerprint: body.coding_context.context_fingerprint,
                            code_reviewed: true,
                            provider: 'fixture',
                            results: JSON.stringify([{
                                type: 'code',
                                language: body.language,
                                code: 'n = int(input())\narr = list(map(int, input().split()))\ns = 0\nprint(*(s := s + x for x in arr))',
                            }]),
                        },
                    };
                };
            });
            await page.addScriptTag({ content: section('    async function visionScan(', '    function showCodingLanguageChoice(') });
            const scanResult = await page.evaluate(async () => {
                await scanPage();
                const writeRes = await browserAssistantEditor(
                    'write',
                    '.cm-editor',
                    'def solve():\n    pass',
                    'n = int(input())\nprint(n)'
                );
                const readAfter = await browserAssistantInspectEditor('.cm-editor');
                return { qa, writeRes, readAfter };
            });
            assert.equal(scanResult.qa.errors.length, 0, scanResult.qa.errors.join('; '));
            assert.equal(scanResult.qa.requests.length, 1);
            assert.equal(scanResult.qa.requests[0].body.language, 'python');
            assert.match(scanResult.qa.requests[0].body.coding_context.problem_text, /Array Prefix Sums/);
            assert.equal(scanResult.qa.displayed.length, 1);
            assert.equal(scanResult.writeRes.ok, true);
            assert.equal(scanResult.readAfter.value, 'n = int(input())\nprint(n)');
        } finally {
            await page.close();
        }

        // 2. Assessment MCQ on assessment.topin.tech with Save & Continue + target authorization
        const mcqPage = await browser.newPage();
        try {
            await mcqPage.route('**/*', route => route.fulfill({
                contentType: 'text/html',
                body: `<!doctype html><html><body><main>
                    <h2>Question 1</h2>
                    <p>What is the time complexity of binary search?</p>
                    <label><input type="radio" name="opt" value="n"> O(n)</label>
                    <label><input type="radio" name="opt" value="logn"> O(log n)</label>
                    <button type="button" id="save-btn">Save &amp; Continue</button>
                </main></body></html>`,
            }));
            await mcqPage.goto('https://assessment.topin.tech/assessment/?org_id=81a85f2e-3ee1-4b7c-9287-dcfc7b0f4193');
            await mcqPage.addScriptTag({ path: path.join(root, 'extension/automation-policy.js') });
            const mcqCheck = await mcqPage.evaluate(() => {
                const target = BrowserAssistantAutomationPolicy.resolveTarget(location, document);
                const adapter = BrowserAssistantAutomationPolicy.getAdapter(target.adapter);
                const q = adapter.getQuestion(document);
                const submit = q ? adapter.getSubmit(document, q) : null;
                return { targetId: target.id, options: q?.options?.length, submitId: submit?.id };
            });
            assert.equal(mcqCheck.targetId, 'topin-tech');
            assert.equal(mcqCheck.options, 2);
            assert.equal(mcqCheck.submitId, 'save-btn');
        } finally {
            await mcqPage.close();
        }

        // 3. Bundled Monaco without global window.monaco + C++ auto-switch & Compile & Run fallback
        const monacoPage = await browser.newPage();
        try {
            await monacoPage.route('**/*', route => route.fulfill({
                contentType: 'text/html',
                body: `<!doctype html><html><body>
                    <div style="display:flex;gap:16px">
                        <div style="flex:1">
                            <h2>Optimal Two Sum</h2>
                            <p>Given an array of N integers and target K, print 1-based indices in O(N) time.</p>
                        </div>
                        <div style="flex:1">
                            <select id="lang" aria-label="Language"><option value="python" selected>Python 3 (3.10)</option><option value="cpp">C++ 17 (GCC 11)</option></select>
                            <div class="monaco-editor" style="width:400px;height:200px">
                                <textarea class="inputarea"></textarea>
                            </div>
                            <button type="button" id="compile-btn">Compile &amp; Run</button>
                        </div>
                    </div>
                </body></html>`,
            }));
            await monacoPage.goto('https://assignment.topin.tech/coding/optimal-two-sum');
            for (const file of ['extension/automation-policy.js', 'extension/editor-bridge.js', 'extension/coding-automation.js', 'extension/coding-context.js']) {
                await monacoPage.addScriptTag({ path: path.join(root, file) });
            }
            const monacoCheck = await monacoPage.evaluate(() => {
                let modelText = '';
                const monacoEl = document.querySelector('.monaco-editor');
                const model = {
                    uri: { path: '/main.cpp', toString: () => 'file:///main.cpp' },
                    getValue: () => modelText,
                    getLanguageId: () => 'cpp',
                    getFullModelRange: () => ({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }),
                };
                const editor = {
                    getDomNode: () => monacoEl,
                    getModel: () => model,
                    getOption: () => false,
                    pushUndoStop: () => {},
                    executeEdits: (_src, edits) => { modelText = edits[0].text; },
                };
                window.monaco = { editor: { EditorOption: { readOnly: 1 }, getEditors: () => [editor], getModels: () => [model] } };
                const switched = BrowserAssistantCoding.setPreferredLanguage(document, 'cpp');
                const q = BrowserAssistantCoding.getQuestion(document, 'cpp');
                const runBtn = BrowserAssistantCoding.getRun(document);
                const submitBtn = BrowserAssistantCoding.getSubmit(document);
                const cppCode = '#include <bits/stdc++.h>\nusing namespace std;\nint main() { return 0; }';
                const writeRes = browserAssistantEditor('write', q.editorSelector, '', cppCode);
                const inspectRes = browserAssistantInspectEditor(q.editorSelector);
                return { switched, qLanguage: q.language, runId: runBtn?.id, hasSubmit: Boolean(submitBtn), writeRes, inspectRes };
            });
            assert.equal(monacoCheck.switched, true);
            assert.equal(monacoCheck.qLanguage, 'cpp');
            assert.equal(monacoCheck.runId, 'compile-btn');
            assert.equal(monacoCheck.hasSubmit, false);
            assert.equal(monacoCheck.writeRes.ok, true);
            assert.match(monacoCheck.inspectRes.value, /#include <bits\/stdc\+\+\.h>/);
            assert.equal(monacoCheck.inspectRes.kind, 'monaco');
        } finally {
            await monacoPage.close();
        }

        // 4. Exact Topin C++ coding exam route with GNU C++17 + QA Control code preview & direct Paste whole code button
        const examPage = await browser.newPage();
        try {
            await examPage.route('**/*', route => route.fulfill({
                contentType: 'text/html',
                body: `<!doctype html><html><body>
                    <div style="display:flex;gap:16px">
                        <div class="problem-statement" style="flex:1">
                            <h2>Kadane Maximum Subarray</h2>
                            <p>Given a vector of N integers, compute the maximum subarray sum in O(N) time and O(1) space.</p>
                        </div>
                        <div style="flex:1">
                            <select id="exam-lang" aria-label="Language"><option value="py" selected>Python 3</option><option value="gnu17">GNU C++17</option></select>
                            <div class="monaco-editor" style="width:420px;height:220px"><textarea class="inputarea"></textarea></div>
                            <button type="button" id="exam-submit">Submit Code</button>
                        </div>
                    </div>
                </body></html>`,
            }));
            await examPage.goto('https://assessment.topin.tech/coding/exam/ea206c6a-9051-47a0-95b1-e1b956f4cea9/d59bee21-1a53-45a5-9816-e38756f4cea9?org_id=81a85f2e-3ee1-4b7c-9287-dcfc7b0f4193');
            for (const file of ['extension/automation-policy.js', 'extension/editor-bridge.js', 'extension/coding-automation.js', 'extension/coding-context.js']) {
                await examPage.addScriptTag({ path: path.join(root, file) });
            }
            const examCheck = await examPage.evaluate(() => {
                const target = BrowserAssistantAutomationPolicy.resolveTarget(location, document);
                const switched = BrowserAssistantCoding.setPreferredLanguage(document, 'cpp');
                const q = BrowserAssistantCoding.getQuestion(document, 'cpp');
                const cpp = '#include <bits/stdc++.h>\nusing namespace std;\nint main() { ios::sync_with_stdio(false); cin.tie(nullptr); return 0; }';
                const writeRes = browserAssistantEditor('write', q.editorSelector, '', cpp);
                const submitId = BrowserAssistantCoding.getSubmit(document)?.id;
                return { targetId: target.id, switched, lang: q.language, selectedVal: document.getElementById('exam-lang').value, writeOk: writeRes.ok, submitId };
            });
            assert.equal(examCheck.targetId, 'topin-tech');
            assert.equal(examCheck.switched, true);
            assert.equal(examCheck.lang, 'cpp');
            assert.equal(examCheck.selectedVal, 'gnu17');
            assert.equal(examCheck.writeOk, true);
            assert.equal(examCheck.submitId, 'exam-submit');
        } finally {
            await examPage.close();
        }
    } finally {
        await browser.close();
    }
});
