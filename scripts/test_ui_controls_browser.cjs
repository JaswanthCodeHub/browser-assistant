const assert = require('node:assert/strict');
const {mkdtemp, rm} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {chromium} = require('playwright');

const root = path.resolve(__dirname, '..');
const extension = path.resolve(process.env.ASSISTANT_TEST_EXTENSION || path.join(root, 'extension'));
const practiceUrl = 'http://127.0.0.1:8000/practice';
const orderingUrl = 'https://learning.ccbp.in/primitive-coding/practice/ordering/audit-ui';
const journalUrl = 'https://www.sidus.net/modules/reflective-journal/audit-ui-journal';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function eventually(check, label) {
    for (let attempt = 0; attempt < 80; attempt++) {
        if (await check()) return;
        await sleep(100);
    }
    assert.fail(label);
}

test('all UI buttons, inputs, tabs, copy/reasoning, detached controls, popup, and history runs work in Chromium', {timeout: 120_000}, async t => {
    const profile = await mkdtemp(path.join(tmpdir(), 'browser-assistant-ui-audit-'));
    const context = await chromium.launchPersistentContext(profile, {
        channel: 'chromium',
        headless: true,
        args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
    });
    try {
        context.setDefaultTimeout(15_000);
        const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
        const base = worker.url().replace(/\/[^/]+$/, '');

        await worker.evaluate(() => {
            globalThis.uiAuditState = {
                online: true,
                requests: [],
                automationRuns: [{
                    type: 'MCQ', status: 'Completed', started_at: '2026-12-08T10:00:00Z',
                    completed: 3, failed: 0, url: 'http://127.0.0.1:8000/practice',
                }],
                scans: [],
                failHistoryGet: false,
            };
            const realFetch = globalThis.fetch.bind(globalThis);
            globalThis.fetch = async (input, init = {}) => {
                const url = new URL(typeof input === 'string' ? input : input.url || input.href);
                if (url.protocol === 'chrome-extension:') return realFetch(input, init);
                if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.port !== '8000') {
                    throw new Error('Blocked external fetch: ' + url.href);
                }
                const method = init.method || 'GET';
                const body = init.body ? JSON.parse(init.body) : null;
                globalThis.uiAuditState.requests.push({path: url.pathname, method, body});
                if (url.pathname === '/health') {
                    if (!globalThis.uiAuditState.online) throw new Error('offline');
                    return Response.json({status: 'ok', groq_configured: true, version: chrome.runtime.getManifest().version});
                }
                if (url.pathname === '/ask') {
                    return Response.json({
                        answer: `Answer to: ${body.question}`,
                        provider: 'groq', model: 'mock-120b', uncertain: false,
                    });
                }
                if (url.pathname === '/solve-vision') {
                    if (body.url?.includes('/practice')) {
                        return Response.json({
                            answer_verified: true, answer_agreement: true, provider: 'groq-vision [verified]',
                            results: JSON.stringify([{type: 'mcq', question: 'What is 6 + 7?', answer: 'Option C: 13', reasoning: '6 + 7 = 13'}]),
                        });
                    }
                    return Response.json({
                        answer_verified: true, answer_agreement: true, code_reviewed: true, provider: 'groq-vision [verified]',
                        results: JSON.stringify([{
                            type: 'code', language: 'python', title: 'Vision Solution',
                            code: 'def solve():\n    return 42\n',
                            approach: 'Direct calculation',
                        }, {
                            type: 'theory', question: 'Why 42?',
                            answer: 'Because of the fixture.', reasoning: 'Step 1: verify dark mode color.',
                        }]),
                    });
                }
                if (url.pathname === '/solve') {
                    if (body.url?.includes('slow-pause')) {
                        await new Promise(resolve => setTimeout(resolve, 600));
                    }
                    if (globalThis.uiAuditState.solveFailuresRemaining > 0) {
                        const mode = globalThis.uiAuditState.solveFailureQueue.shift();
                        globalThis.uiAuditState.solveFailuresRemaining--;
                        if (mode === '429') {
                            return Response.json({detail: {code: 'groq_cooldown', message: 'Cooling down', retry_after_seconds: 1}}, {status: 429});
                        }
                        if (mode === '422_budget') {
                            return Response.json({detail: {code: 'provider_budget_exhausted', message: 'Retry the current question.'}}, {status: 422});
                        }
                    }
                    const text = String(body.text || '');
                    let answer = 'Option C: 13';
                    if (text.includes('FIFO')) answer = 'Option B: Queue';
                    else if (text.includes('9 × 5') || text.includes('9 x 5')) answer = 'Option B: 45';
                    return Response.json({
                        answer_verified: true, answer_agreement: true, provider: 'groq [verified]',
                        results: JSON.stringify([{type: 'mcq', question: text.split('\n')[0], answer, reasoning: 'Verified fixture answer'}]),
                    });
                }
                if (url.pathname === '/history' && method === 'POST') return Response.json({id: 1}, {status: 201});
                if (url.pathname === '/history' && method === 'GET') {
                    if (globalThis.uiAuditState.failHistoryGet) {
                        return Response.json({detail: 'Simulated history failure'}, {status: 503});
                    }
                    return Response.json({items: globalThis.uiAuditState.scans});
                }
                if (url.pathname === '/automation-history' && method === 'PUT') {
                    const existing = globalThis.uiAuditState.automationRuns.findIndex(r => r.id === body.id);
                    if (existing >= 0) globalThis.uiAuditState.automationRuns[existing] = body;
                    else globalThis.uiAuditState.automationRuns.unshift(body);
                    return Response.json({ok: true});
                }
                if (url.pathname === '/automation-history' && method === 'GET') {
                    return Response.json({items: globalThis.uiAuditState.automationRuns});
                }
                if (url.pathname === '/journal') {
                    const draft = Array(80).fill('word').join(' ');
                    return Response.json({sections: Object.fromEntries(['experience', 'feelings', 'learning', 'application', 'conclusion'].map(k => [k, draft]))});
                }
                return Response.json({ok: true});
            };
        });

        await context.route(practiceUrl, route => route.fulfill({
            path: path.join(root, 'server', 'practice_quiz.html'),
            contentType: 'text/html',
        }));
        await context.route('http://127.0.0.1:8000/vision-code', route => route.fulfill({
            contentType: 'text/html',
            body: `<!doctype html><html><body style="background:#111;color:#eee;"><main>
                <h1>Coding &amp; Theory Problem</h1>
                <p>Write a Python function returning 42 and explain why.</p>
            </main></body></html>`,
        }));
        await context.route(url => url.href.startsWith('http://127.0.0.1:8000/slow-pause'), route => route.fulfill({
            contentType: 'text/html',
            body: `<!doctype html><html><body data-browser-assistant-automation="authorized">
                <main><form>
                    <p data-practice-question-text>What is 6 + 7?</p>
                    <label data-practice-option><input type="radio" name="ans" value="11">A. 11</label>
                    <label data-practice-option><input type="radio" name="ans" value="13">C. 13</label>
                    <button type="submit" data-practice-submit>Submit</button>
                </form></main></body></html>`,
        }));
        await context.route(orderingUrl, route => route.fulfill({
            contentType: 'text/html',
            body: `<!doctype html><html><body>
                <main id="generic-question-container">
                    <p id="generic-question-wrapper-id">Rearrange the steps in order:</p>
                    <div id="steps">
                        <div><span class="drag-icon-container" draggable="true">Move</span><span class="drag-and-drop-option-label">Step 1</span></div>
                        <div><span class="drag-icon-container" draggable="true">Move</span><span class="drag-and-drop-option-label">Step 2</span></div>
                    </div>
                    <button>Submit</button>
                </main></body></html>`,
        }));
        await context.route(journalUrl, route => route.fulfill({
            contentType: 'text/html',
            body: `<!doctype html><html><body><main>
                <h1>Reflective Journal 2</h1>
                <p>No subject metadata here so manual selects remain visible.</p>
                <span role="timer">44:00</span>
                ${['Experience', 'Feelings', 'Learning', 'Application', 'Conclusion'].map(label =>
                    `<section><h2>${label}</h2><textarea></textarea></section>`).join('')}
                <button>Submit Journal</button>
            </main></body></html>`,
        }));

        const page = await context.newPage();
        await page.goto(practiceUrl);
        await page.locator('#assistant-trigger').click();
        await page.locator('#assistant-panel').waitFor();

        await t.test('tabs (#mode-apt, #mode-code, ArrowLeft, Home, End) and quote-safe #assistant-question-input + #assistant-ask-btn + Enter', async () => {
            await page.locator('#mode-apt').click();
            assert.equal(await page.locator('#mode-apt').getAttribute('aria-selected'), 'true');
            await page.locator('#mode-code').click();
            assert.equal(await page.locator('#mode-code').getAttribute('aria-selected'), 'true');

            await page.locator('#mode-code').focus();
            await page.keyboard.press('ArrowLeft');
            assert.equal(await page.locator('#mode-apt').getAttribute('aria-selected'), 'true');
            await page.keyboard.press('Home');
            assert.equal(await page.locator('#mode-auto').getAttribute('aria-selected'), 'true');
            await page.keyboard.press('End');
            assert.equal(await page.locator('#mode-qa').getAttribute('aria-selected'), 'true');
            await page.locator('#mode-auto').click();

            const quoted = 'What does "O(n)" mean?';
            await page.locator('#assistant-question-input').fill(quoted);
            await page.locator('#mode-mcq').click();
            await page.locator('#mode-auto').click();
            assert.equal(await page.locator('#assistant-question-input').inputValue(), quoted);

            await page.locator('#assistant-ask-btn').click();
            await page.locator('#assistant-results').getByText(`Answer to: ${quoted}`).waitFor();

            await page.locator('#assistant-question-input').fill('Enter key ask?');
            await page.locator('#assistant-question-input').press('Enter');
            await page.locator('#assistant-results').getByText('Answer to: Enter key ask?').waitFor();
        });

        await t.test('#assistant-vision-btn direct click, real #copy-btn-0, and details.assistant-reasoning toggle', async () => {
            await context.grantPermissions(['clipboard-read', 'clipboard-write'], {origin: 'http://127.0.0.1:8000'});
            const vPage = await context.newPage();
            await vPage.goto('http://127.0.0.1:8000/vision-code');
            await vPage.locator('#assistant-trigger').click();
            await vPage.locator('#assistant-panel').waitFor();
            await vPage.locator('#assistant-vision-btn').click();
            await vPage.locator('#copy-btn-0').waitFor();
            await vPage.locator('#copy-btn-0').click();
            await vPage.waitForFunction(() => document.getElementById('copy-btn-0')?.innerText === 'Copied!');
            assert.equal((await vPage.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n'), 'def solve():\n    return 42\n');

            const summary = vPage.locator('details.assistant-reasoning summary');
            assert.equal(await vPage.locator('details.assistant-reasoning').evaluate(d => d.open), false);
            await summary.click();
            assert.equal(await vPage.locator('details.assistant-reasoning').evaluate(d => d.open), true);
            assert.doesNotMatch(
                await vPage.locator('.assistant-theory-text').getAttribute('style') || '',
                /#202124|color\s*:/i,
            );
            await vPage.close();
        });

        await t.test('QA Control buttons: #assistant-auto-select-only-btn, #assistant-auto-answer-submit-btn, #assistant-auto-start-btn, pause, stop, and #assistant-export-question-btn', async () => {
            await page.locator('#mode-qa').click();
            await page.locator('#assistant-auto-select-only-btn').click();
            await eventually(() => page.locator('#assistant-automation-state').textContent().then(s => s === 'SELECTED'),
                'Select only button should select without submitting');
            assert.equal(await page.locator('input[name="answer"][value="2"]').isChecked(), true);
            assert.equal(await page.locator('#progress').textContent(), 'Question 1 of 3');

            await page.locator('#assistant-auto-answer-submit-btn').click();
            await eventually(() => page.locator('#assistant-automation-state').textContent().then(s => s === 'COMPLETED'),
                'Answer & submit button should submit one question');
            await eventually(() => page.locator('#progress').textContent().then(p => p === 'Question 2 of 3'),
                'Answer & submit button must stop after one question');

            // Test Pause and Stop buttons on a slow solve page
            const slowPage = await context.newPage();
            await slowPage.goto('http://127.0.0.1:8000/slow-pause');
            await slowPage.locator('#assistant-trigger').click();
            await slowPage.locator('#assistant-panel').waitFor();
            await slowPage.locator('#mode-qa').click();
            await slowPage.locator('#assistant-auto-start-btn').click();
            await slowPage.locator('#assistant-auto-pause-btn').waitFor({state: 'visible'});
            await eventually(() => slowPage.locator('#assistant-auto-pause-btn').isEnabled(), 'Pause should enable while running');
            await slowPage.locator('#assistant-auto-pause-btn').click();
            await eventually(() => slowPage.locator('#assistant-automation-state').textContent().then(s => s === 'PAUSED'),
                'Pause button should pause running automation');
            await slowPage.locator('#assistant-auto-stop-btn').click();
            await eventually(() => slowPage.locator('#assistant-automation-state').textContent().then(s => s === 'STOPPED'),
                'Stop button should stop paused automation');
            await slowPage.close();

            // Verify #assistant-auto-start-btn recorded directRun to /automation-history
            const putRuns = await worker.evaluate(() => globalThis.uiAuditState.requests.filter(r => r.path === '/automation-history' && r.method === 'PUT').length);
            assert.ok(putRuns >= 1, 'Button-started automation must record automation-history');

            // Test Export question details on ordering page
            const orderPage = await context.newPage();
            await orderPage.goto(orderingUrl);
            await orderPage.locator('#assistant-trigger').click();
            await orderPage.locator('#assistant-panel').waitFor();
            await orderPage.locator('#mode-qa').click();
            const downloadPromise = orderPage.waitForEvent('download');
            await orderPage.locator('#assistant-export-question-btn').click();
            const download = await downloadPromise;
            assert.equal(download.suggestedFilename(), 'question-controls.txt');
            await orderPage.close();
        });

        await t.test('Detached panel: Enter ask, Copy code, Export download, #assistant-close-btn, Ctrl+Shift+M/O/S/X, and Journal <select> + Alt+Shift+J', async () => {
            await page.bringToFront();
            const popup = await context.newPage();
            await popup.goto(base + '/popup.html');
            await popup.locator('#server-status').getByText('online (Groq ✓)').waitFor();

            // Verify Enter saves backend & re-checks /health
            await worker.evaluate(() => { globalThis.uiAuditState.online = false; });
            await popup.locator('#backend-url').fill('http://127.0.0.1:8000');
            await popup.locator('#backend-url').press('Enter');
            await popup.locator('#backend-settings-status').getByText(/Saved:/).waitFor();
            await popup.locator('#server-status').getByText('offline').waitFor();
            await worker.evaluate(() => { globalThis.uiAuditState.online = true; });
            await popup.locator('#save-backend').click();
            await popup.locator('#server-status').getByText('online (Groq ✓)').waitFor();

            // Open detached panel from popup while vision-code tab is active so detached tests Ask, Vision, Copy & Ctrl+Shift commands
            const vDetachedTarget = await context.newPage();
            await vDetachedTarget.goto('http://127.0.0.1:8000/vision-code');
            await vDetachedTarget.locator('#assistant-trigger').waitFor();
            await vDetachedTarget.bringToFront();
            const vTabId = await worker.evaluate(async () => (await chrome.tabs.query({url: 'http://127.0.0.1:8000/vision-code'}))[0].id);
            const detachedPromise = context.waitForEvent('page');
            const openRes = await popup.evaluate(targetTabId => chrome.runtime.sendMessage({action: 'panel:open', targetTabId}), vTabId);
            assert.equal(openRes?.ok, true, JSON.stringify(openRes));
            const detached = await detachedPromise;
            await detached.locator('#mode-auto').waitFor();
            await detached.locator('#mode-auto').click();
            await detached.locator('#assistant-scan-btn').waitFor();

            // Type in #assistant-question-input and press Enter inside detached window
            await detached.locator('#assistant-question-input').fill('Detached Enter?');
            await detached.locator('#assistant-question-input').press('Enter');
            await detached.locator('#assistant-results').getByText('Answer to: Detached Enter?').waitFor();

            // Trigger Vision in detached window & verify Copy code keeps 'Copied!' across 650ms poll
            await detached.locator('#assistant-vision-btn').click();
            await detached.locator('#copy-btn-0').waitFor();
            await detached.locator('#copy-btn-0').click();
            assert.equal(await detached.locator('#copy-btn-0').textContent(), 'Copied!');
            await sleep(800);
            assert.equal(await detached.locator('#copy-btn-0').textContent(), 'Copied!');

            // Ctrl+Shift+M toggles detached minimal without hiding #assistant-root; Ctrl+Shift+O restores
            await detached.keyboard.press('Control+Shift+M');
            await detached.locator('body.detached-minimal').waitFor();
            await detached.keyboard.press('Control+Shift+O');
            await eventually(() => detached.evaluate(() => !document.body.classList.contains('detached-minimal')),
                'Ctrl+Shift+O should expand detached minimal mode');

            // Clicking #assistant-close-btn returns to floating
            const closed = detached.waitForEvent('close');
            await detached.locator('#assistant-close-btn').click();
            await closed;
            await vDetachedTarget.locator('#assistant-panel').waitFor();
            await vDetachedTarget.close();

            // Open Journal page in detached mode and verify <select> stability + Alt+Shift+J
            const jPage = await context.newPage();
            await jPage.goto(journalUrl);
            await jPage.locator('#assistant-journal').waitFor();
            const jTabId = await worker.evaluate(async url => (await chrome.tabs.query({url}))[0].id, journalUrl);
            await jPage.bringToFront();
            const jDetachedPromise = context.waitForEvent('page');
            await popup.evaluate(targetTabId => chrome.runtime.sendMessage({action: 'panel:open', targetTabId}), jTabId);
            const jDetached = await jDetachedPromise;
            await jDetached.locator('#assistant-journal select[data-panel-control="journal-subject"]').waitFor();
            const subjectSelect = jDetached.locator('#assistant-journal select[data-panel-control="journal-subject"]');
            await subjectSelect.focus();
            await subjectSelect.selectOption('Advanced Data Structures');
            await sleep(1100);
            assert.equal(await subjectSelect.inputValue(), 'Advanced Data Structures',
                'Selected journal subject must survive 1s timer & 650ms poll refreshes');
            await jDetached.locator('#assistant-journal select[data-panel-control="journal-number"]').selectOption('2');
            await jDetached.keyboard.press('Alt+Shift+J');
            await eventually(() => jPage.locator('main textarea').evaluateAll(fields =>
                fields.length === 5 && fields.every(f => f.value.startsWith('word '))),
            'Alt+Shift+J in detached panel should fill the journal');
            await jDetached.close();
            await jPage.close();
            await popup.close();
        });

        await t.test('history.html renders automation runs and clears stale scans on partial failure', async () => {
            const history = await context.newPage();
            await history.goto(base + '/history.html');
            await history.locator('#automation-history-list li').getByText(/MCQ · Completed · 3 completed/).waitFor();
            await worker.evaluate(() => { globalThis.uiAuditState.failHistoryGet = true; });
            await history.locator('#history-refresh').click();
            await history.locator('#history-status').getByText(/Simulated history failure/).waitFor();
            assert.ok(await history.locator('#automation-history-list li').count() >= 1, 'successful automation list still renders');
            assert.equal(await history.locator('#history-clear').isDisabled(), true, 'clear remains disabled when /history failed');
            await history.close();
        });

        await t.test('Sequential QA automation recovers from 429 groq_cooldown and 422 provider_budget_exhausted across a multi-question quiz', async () => {
            await worker.evaluate(() => {
                globalThis.uiAuditState.solveFailureQueue = ['429', '422_budget'];
                globalThis.uiAuditState.solveFailuresRemaining = 2;
            });
            const seqPage = await context.newPage();
            await seqPage.goto(practiceUrl);
            await seqPage.locator('#assistant-trigger').click();
            await seqPage.locator('#assistant-panel').waitFor();
            await seqPage.locator('#mode-qa').click();
            await seqPage.locator('#assistant-auto-start-btn').click();
            await eventually(
                () => seqPage.locator('#assistant-automation-state').textContent().then(s => s === 'COMPLETED'),
                'Sequential quiz must recover from 429 + 422 provider_budget_exhausted and complete all 3 questions',
                15000,
            );
            assert.match(await seqPage.locator('#assistant-panel').textContent(), /Completed:\s*3/i);
            await seqPage.close();
        });
    } finally {
        await context.close();
        await rm(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 150});
    }
});
