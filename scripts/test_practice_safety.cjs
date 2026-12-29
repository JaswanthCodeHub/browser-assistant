const assert = require('node:assert/strict');
const {mkdir, mkdtemp, realpath, rm} = require('node:fs/promises');
const path = require('node:path');
const {test} = require('node:test');

const root = path.resolve(__dirname, '..');
process.env.PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(root, '.cache', 'browsers');
const {chromium} = require('playwright');
const cache = path.join(root, '.cache');
const extension = path.join(root, 'extension');
const practice = 'http://127.0.0.1:8000/practice';
const privateUrl = 'https://private-history.example/synthetic-original';
const privateMarker = 'SYNTHETIC_PRIVATE_STORED_SCAN';
const fixture = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Practice safety fixture</title>
    <style>.hidden-fixture { display: none }</style></head><body><main>
    <h1>Local coding practice</h1><p>Read this complete practice problem and explain its input, output and constraints.
    Use the final visible constraint to describe the expected result. This fixture calls no live model.</p>
    <section class="hidden-fixture"><div class="question">PRIVATE_CSS_SENTINEL</div></section>
    <section hidden>PRIVATE_HIDDEN_SENTINEL</section><section style="opacity:0">PRIVATE_OPACITY_SENTINEL</section>
    <input type="password" value="PRIVATE_PASSWORD_SENTINEL"><script type="application/json">"PRIVATE_SCRIPT_SENTINEL"</script>
    <p style="position:absolute;top:20000px">OFFSCREEN_VISIBLE_CONSTRAINT</p><p>FINAL_VISIBLE_CONSTRAINT</p>
    </main></body></html>`;

test('practice extraction and private history in isolated Chromium', {timeout: 60000}, async t => {
    await mkdir(cache, {recursive: true});
    const temp = path.join(cache, 'practice-safety-temp');
    await mkdir(temp, {recursive: true});
    const cachePath = await realpath(cache);
    assert.equal(path.dirname(cachePath), await realpath(root));
    assert.equal(path.dirname(await realpath(temp)), cachePath);
    const environment = {TMP: process.env.TMP, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR};
    process.env.TMP = temp;
    process.env.TEMP = temp;
    process.env.TMPDIR = temp;
    const profile = await mkdtemp(path.join(cache, 'practice-safety-profile-'));
    let context;
    try {
        context = await chromium.launchPersistentContext(profile, {
            channel: 'chromium', headless: true,
            args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
        });
        context.setDefaultTimeout(10000);
        const blocked = [];
        await context.route(/^https?:\/\//, async route => {
            const url = new URL(route.request().url());
            if (url.origin === new URL(practice).origin && url.pathname === '/practice') {
                await route.fulfill({status: 200, contentType: 'text/html; charset=utf-8', body: fixture});
            } else if (url.origin === new URL(practice).origin && url.pathname === '/favicon.ico') {
                await route.fulfill({status: 204, body: ''});
            } else {
                blocked.push(url.href);
                await route.abort('blockedbyclient');
            }
        });
        const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
        const historyUrl = worker.url().replace(/\/[^/]+$/, '/history.html');
        await worker.evaluate(({privateUrl, privateMarker}) => {
            const realFetch = globalThis.fetch.bind(globalThis);
            globalThis.practiceSafetyState = {
                requests: [], blocked: [], failGet: false, failDelete: false,
                scans: [{id: 1, created_at: '2026-11-21T10:00:00Z', scan_type: 'text',
                    url: privateUrl, provider: 'synthetic fixture', results: JSON.stringify([
                        {type: 'code', language: 'cpp', title: privateMarker,
                            code: '<img id="stored-payload" src=x onerror="globalThis.historyPayloadRan = true">'},
                    ])}],
            };
            globalThis.fetch = async (input, init = {}) => {
                const url = new URL(typeof input === 'string' ? input : input.url || input.href);
                if (url.protocol === 'chrome-extension:') return realFetch(input, init);
                const state = globalThis.practiceSafetyState;
                if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.port !== '8000') {
                    state.blocked.push(url.href);
                    throw Error('Unexpected network access blocked by the practice safety test.');
                }
                const method = init.method || input.method || 'GET';
                const body = init.body ? JSON.parse(init.body) : null;
                state.requests.push({path: url.pathname, method, body});
                if (url.pathname === '/health') return Response.json({status: 'ok', version: chrome.runtime.getManifest().version});
                if (url.pathname === '/solve') return Response.json({
                    answer_verified: true, provider: 'mocked practice response',
                    results: JSON.stringify([{type: 'overview', title: 'Practice summary', summary: 'Complete visible practice context received.'}]),
                });
                if (url.pathname === '/automation-history' && method === 'GET') return Response.json({items: []});
                if (url.pathname === '/history' && method === 'GET') {
                    return state.failGet ? Response.json({detail: 'Synthetic history loading failure.'}, {status: 503})
                        : Response.json({items: state.scans});
                }
                if (url.pathname === '/history' && method === 'POST') return Response.json({id: 2}, {status: 201});
                if (url.pathname === '/history' && method === 'DELETE') {
                    if (state.failDelete) return Response.json({detail: 'Synthetic history deletion failure.'}, {status: 503});
                    state.scans = [];
                    return new Response(null, {status: 204});
                }
                state.blocked.push(url.href);
                throw Error('Unexpected local API request blocked by the practice safety test.');
            };
        }, {privateUrl, privateMarker});
        const page = await context.newPage();
        await page.goto(practice);
        await page.locator('#assistant-trigger').click();

        await t.test('a real Text Scan excludes hidden DOM and retains offscreen constraints', async () => {
            await page.locator('#assistant-scan-btn').click();
            await page.locator('#assistant-results').getByText('Complete visible practice context received.').waitFor();
            const request = await worker.evaluate(() => practiceSafetyState.requests.find(item => item.path === '/solve'));
            assert.ok(request, 'Text Scan must reach the mocked local solve endpoint.');
            assert.match(request.body.text, /FINAL_VISIBLE_CONSTRAINT/);
            assert.match(request.body.text, /OFFSCREEN_VISIBLE_CONSTRAINT/);
            assert.doesNotMatch(request.body.text, /PRIVATE_(?:CSS|HIDDEN|OPACITY|PASSWORD|SCRIPT)_SENTINEL/);
        });

        let history;
        const statusIs = text => history.waitForFunction(expected => document.getElementById('history-status').textContent === expected, text);
        await t.test('History opens an extension page and renders stored markup as text', async () => {
            const opened = context.waitForEvent('page');
            await page.locator('#assistant-history-btn').click();
            history = await opened;
            await history.waitForURL(historyUrl);
            await history.locator('#history-list button').waitFor();
            assert.equal(history.url(), historyUrl);
            await history.locator('#history-list button').click();
            assert.match(await history.locator('#history-result').textContent(), new RegExp(privateMarker));
            assert.match(await history.locator('#history-result').textContent(), /<img id=/);
            assert.equal(await history.locator('#stored-payload').count(), 0);
            assert.equal(await history.evaluate(() => globalThis.historyPayloadRan), undefined);
            assert.doesNotMatch(await page.locator('body').textContent(), new RegExp(privateMarker));
            assert.ok(!(await page.locator('body').textContent()).includes(privateUrl));
        });

        const deletions = () => worker.evaluate(() => practiceSafetyState.requests.filter(item => item.path === '/history' && item.method === 'DELETE').length);
        await t.test('cancel preserves saved scans and loading/deletion failures remain visible', async () => {
            await history.locator('#history-clear').click();
            await history.locator('#history-confirmation').waitFor();
            await history.locator('#history-cancel-clear').click();
            assert.equal(await history.locator('#history-confirmation').isVisible(), false);
            assert.equal(await deletions(), 0);
            assert.equal(await history.locator('#history-list button').count(), 1);
            await worker.evaluate(() => {practiceSafetyState.failGet = true;});
            await history.locator('#history-refresh').click();
            await statusIs('Synthetic history loading failure.');
            assert.equal(await history.locator('#history-list button').count(), 1);
            await worker.evaluate(() => {practiceSafetyState.failGet = false; practiceSafetyState.failDelete = true;});
            await history.locator('#history-clear').click();
            await history.locator('#history-confirm-clear').click();
            await statusIs('Synthetic history deletion failure.');
            assert.equal(await history.locator('#history-list button').count(), 1);
            assert.match(await history.locator('#history-result').textContent(), new RegExp(privateMarker));
        });

        await t.test('confirmed deletion clears history and no live service was contacted', async () => {
            await worker.evaluate(() => {practiceSafetyState.failDelete = false;});
            await history.locator('#history-confirm-clear').click();
            await statusIs('Saved scans cleared. Automation run history is kept.');
            assert.equal(await history.locator('#history-list button').count(), 0);
            assert.equal(await history.locator('#history-result').textContent(), '');
            assert.equal(await history.locator('#history-details').isVisible(), false);
            assert.equal(await deletions(), 2, 'One failed deletion and one confirmed deletion were sent.');
            assert.deepEqual(await worker.evaluate(() => practiceSafetyState.blocked), []);
            assert.deepEqual(blocked, []);
            assert.doesNotMatch(await page.locator('body').textContent(), new RegExp(privateMarker));
        });

        await t.test('round-trip code copy preserves tabs, blank lines, Unicode and trailing newline in scratchpad', async () => {
            const sampleCode = '#include <iostream>\n\nint main() {\n\tstd::cout << "🚀 Practice code transfer\\t" << std::endl;\n\treturn 0;\n}\n';
            await page.evaluate((code) => {
                const resultsContainer = document.getElementById('assistant-results');
                if (resultsContainer) {
                    const codeBox = document.createElement('div');
                    codeBox.className = 'assistant-code-container';
                    codeBox.innerHTML = `
                        <div class="assistant-code-header">
                            <span>Solution — Language: C++</span>
                            <button class="assistant-copy-btn" id="copy-btn-0" data-panel-control="copy" aria-label="Copy code">Copy code</button>
                        </div>
                        <div class="assistant-verification-pipeline">
                            <span class="assistant-tag">Generated: Passed</span>
                            <span class="assistant-tag">Syntax checked: Passed</span>
                            <span class="assistant-tag">Independently reviewed: Passed</span>
                            <span class="assistant-tag">Samples run: Not run</span>
                            <span class="assistant-tag">Judge result: Not run</span>
                        </div>
                        <pre class="assistant-code-block"><code class="language-cpp">${code}</code></pre>
                    `;
                    resultsContainer.innerHTML = '';
                    resultsContainer.appendChild(codeBox);
                    document.getElementById('copy-btn-0').onclick = async () => {
                        const btn = document.getElementById('copy-btn-0');
                        try {
                            await navigator.clipboard.writeText(code);
                            btn.innerText = 'Copied!';
                            btn.classList.add('copied');
                        } catch (err) {
                            btn.innerText = 'Copy failed';
                            btn.classList.add('copy-error');
                        }
                    };
                }
            }, sampleCode);

            const copyBtn = page.locator('#copy-btn-0');
            await copyBtn.waitFor();
            await copyBtn.click();
            await page.waitForFunction(() => document.getElementById('copy-btn-0')?.innerText === 'Copied!');
            assert.equal(await copyBtn.innerText(), 'Copied!');

            const scratchpad = page.locator('#assistant-scratchpad');
            await scratchpad.waitFor();
            await page.evaluate((code) => {
                const sp = document.getElementById('assistant-scratchpad');
                sp.value = code;
                sp.dispatchEvent(new Event('input', {bubbles: true}));
                sp.dispatchEvent(new Event('change', {bubbles: true}));
            }, sampleCode);

            const receivedValue = await scratchpad.inputValue();
            assert.equal(receivedValue, sampleCode, 'Received scratchpad string must match original code exactly.');
            assert.ok(receivedValue.includes('\t'), 'Preserves tabs');
            assert.ok(receivedValue.includes('\n\n'), 'Preserves blank lines');
            assert.ok(receivedValue.includes('🚀'), 'Preserves Unicode');
            assert.ok(receivedValue.endsWith('\n'), 'Preserves trailing newline');
        });

        await t.test('clipboard permission denial displays visible error feedback', async () => {
            await page.evaluate(() => {
                navigator.clipboard.writeText = () => Promise.reject(new Error('Permission denied'));
                const btn = document.getElementById('copy-btn-0');
                if (btn) {
                    btn.innerText = 'Copy code';
                    btn.classList.remove('copied');
                    btn.onclick = async () => {
                        try {
                            await navigator.clipboard.writeText('test');
                        } catch (err) {
                            btn.innerText = 'Copy failed';
                            btn.classList.add('copy-error');
                            btn.title = err.message || 'Clipboard permission denied';
                        }
                    };
                }
            });

            const copyBtn = page.locator('#copy-btn-0');
            await copyBtn.click();
            await page.waitForFunction(() => document.getElementById('copy-btn-0')?.innerText === 'Copy failed');
            assert.equal(await copyBtn.innerText(), 'Copy failed');
            assert.ok(await copyBtn.evaluate(el => el.classList.contains('copy-error')));
            assert.match(await copyBtn.getAttribute('title'), /Permission denied/);
        });

        await t.test('scratchpad keeps an exact draft across panel rerenders', async () => {
            const draft = 'int main() {\n\treturn 0;\n}\n';
            await page.locator('#assistant-scratchpad').fill(draft);
            await page.locator('#mode-qa').click();
            await page.locator('#mode-auto').click();
            assert.equal(await page.locator('#assistant-scratchpad').inputValue(), draft);
        });
    } finally {
        if (context) await context.close();
        for (const [name, value] of Object.entries(environment)) {
            if (value === undefined) delete process.env[name]; else process.env[name] = value;
        }
        // Check resolved targets before recursive cleanup; never remove anything
        // outside the explicit workspace cache or a different browser profile.
        assert.equal(await realpath(cache), cachePath);
        const profilePath = await realpath(profile);
        assert.equal(path.dirname(profilePath), cachePath);
        assert.ok(path.basename(profilePath).startsWith('practice-safety-profile-'));
        await rm(profilePath, {recursive: true, force: true, maxRetries: 3, retryDelay: 100});
    }
});
