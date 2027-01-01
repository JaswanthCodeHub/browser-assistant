const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const {mkdtemp, rm} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const path = require('node:path');
const {chromium} = require('playwright');

const root = path.resolve(__dirname, '..');
const workspace = 'NJSCP1NORB';
const questionId = '75d0b631-97e3-4e18-8ded-3b77bdb2a2af';
const token = '83e3d6bd-27c2-4a73-b74c-29c4b53f1ae4';
const report = `https://learning.ccbp.in/ide-coding-submission/${questionId}/bcc0709e-fea6-421e-a46b-fcb119910fe2`;
const prompt = `nxtwave@${workspace}:~/nodejs/coding-practices/read-and-print-directory$`;
const code = 'const fs = require("node:fs");\nconst files = fs.readdirSync("docs");\nconsole.log(files.length ? files.join("\\n") : "No files found in the directory");\n';

async function openFixture(browser, {source = '', files = ['index.js', 'webpack.config.js', 'index.test.js']} = {}) {
    const page = await browser.newPage();
    const requests = [];
    // Every request is fulfilled locally. No CCBP page, API, or real terminal is used.
    await page.route('**/*', route => {
        requests.push(route.request().url());
        return route.fulfill({contentType: 'text/html', body: `<!doctype html><html><head>
            <style>textarea {width: 200px; height: 36px} .monaco-editor,.xterm {padding: 8px}</style>
            </head><body><aside id="explorer"></aside>
            <section class="monaco-editor" data-uri="file:///home/work/code/read-and-print-directory/index.js">
                <div class="margin-view-overlays"><span class="line-numbers">1</span></div>
                <div class="view-lines"><div class="view-line"></div></div>
                <textarea class="inputarea" aria-label="Editor content"></textarea>
            </section>
            <section class="xterm"><div class="xterm-rows"></div>
                <textarea class="xterm-helper-textarea" aria-label="Terminal input"></textarea>
            </section></body></html>`});
    });
    await page.goto(`https://ide.ccbp.in/playground/${workspace}`);
    await page.evaluate(({source, files, prompt, report, token}) => {
        const editor = document.querySelector('.monaco-editor');
        const editorInput = editor.querySelector('textarea');
        const terminal = document.querySelector('.xterm-helper-textarea');
        const output = document.querySelector('.xterm-rows');
        const qa = window.qa = {source, commands: [], enters: 0, events: [], undo: [], undoStops: 0};
        const renderSource = () => {editor.querySelector('.view-line').textContent = qa.source;};
        const renderOutput = lines => {
            output.replaceChildren(...lines.map(text => {
                const node = document.createElement('div');
                node.textContent = text;
                return node;
            }));
        };
        files.forEach(name => {
            const node = document.createElement('div');
            node.title = name;
            node.textContent = name;
            node.addEventListener('click', () => qa.events.push(`open ${name}`));
            document.querySelector('#explorer').append(node);
        });
        const model = {
            uri: {toString: () => editor.dataset.uri},
            getValue: () => qa.source,
            getFullModelRange: () => ({startLineNumber: 1, startColumn: 1, endLineNumber: 2, endColumn: 1}),
        };
        const instance = {
            getDomNode: () => editor,
            getModel: () => model,
            getOption: () => false,
            pushUndoStop: () => {qa.undoStops++;},
            executeEdits: (origin, edits) => {
                qa.events.push(`model edit ${origin}`);
                qa.undo.push(qa.source);
                qa.source = edits[0].text;
                renderSource();
            },
            trigger: (_origin, action) => {
                if (action === 'undo' && qa.undo.length) {qa.source = qa.undo.pop(); renderSource();}
            },
        };
        window.monaco = {editor: {getModels: () => [model], getEditors: () => [instance], EditorOption: {readOnly: 1}}};
        editorInput.addEventListener('paste', event => {
            qa.events.push(`editor paste composed=${event.composed}`);
            qa.source = event.clipboardData.getData('text/plain');
            renderSource();
            event.preventDefault();
        });
        terminal.addEventListener('paste', event => {
            qa.events.push('terminal paste');
            qa.commands.push(event.clipboardData.getData('text/plain'));
            renderOutput([prompt + qa.commands.at(-1)]);
            event.preventDefault();
        });
        terminal.addEventListener('keydown', event => {
            if (event.key !== 'Enter') return;
            qa.enters++;
            qa.events.push('terminal enter');
            renderOutput(['All test cases passed', `Open Submission URL : ${report}`, `BA_RESULT_${token}:0`, prompt]);
            event.preventDefault();
        });
        window.changeFixtureSource = value => {qa.source = value; renderSource();};
        window.undoFixtureEdit = () => instance.trigger('test', 'undo');
        renderSource();
        renderOutput([prompt]);
    }, {source, files, prompt, report, token});
    await page.addScriptTag({path: path.join(root, 'extension/editor-bridge.js')});
    const run = (action, {code = null, targetFile, expected} = {}) => page.evaluate(
        ({action, workspace, questionId, token, code, targetFile, expected}) =>
            browserAssistantOnlineIde(action, workspace, questionId, token, code, targetFile, expected),
        {action, workspace, questionId, token, code, targetFile, expected});
    const state = () => page.evaluate(() => ({source: qa.source, commands: qa.commands, enters: qa.enters,
        events: qa.events, undoStops: qa.undoStops}));
    return {page, run, state, requests};
}

test('external IDE file discovery, edit and submission guards in actual Chrome', {timeout: 60_000}, async () => {
    const browser = await chromium.launch({
        executablePath: process.env.ASSISTANT_TEST_CHROME || (fs.existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
            ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined),
        headless: true,
    });
    try {
        console.log(`External IDE browser QA: ${browser.version()}; local HTML, mocked Monaco and terminal only.`);
        for (const starter of ['', '// Complete the directory script.\n']) {
            const ide = await openFixture(browser, {source: starter});
            try {
                const inspected = await ide.run('inspectOnlineIde');
                assert.deepEqual(inspected, {ok: true, targetFile: 'index.js', source: starter});
                assert.deepEqual((await ide.state()).commands, [], 'inspection must never run commands');
                const started = await ide.run('runOnlineIde', {
                    code: code.replace(/\n/g, '\r\n'), targetFile: inspected.targetFile, expected: inspected.source,
                });
                assert.equal(started.started, true);
                const state = await ide.state();
                assert.equal(state.source, code);
                assert.equal(state.enters, 1);
                assert.equal(state.commands.length, 1);
                assert.match(state.commands[0], /node --check index\.js && ccbp submit NJSCP1NORB;/);
                assert.ok(state.commands[0].includes(createHash('sha256').update(code).digest('hex')));
                assert.doesNotMatch(state.commands[0], /readdirSync|require\(|No files found|node -e|writeFile/);
                assert.ok(!state.commands[0].includes(Buffer.from(code).toString('base64')));
                assert.equal(state.undoStops, starter ? 2 : 0);
                assert.ok(state.events.includes(starter ? 'model edit browser-assistant' : 'editor paste composed=true'));
                const status = await ide.run('onlineIdeStatus');
                assert.equal(status.passed, true);
                assert.equal(status.submitted, true);
                assert.equal(status.url, report);
                assert.equal((await ide.run('runOnlineIde', {code, targetFile: 'index.js', expected: starter})).ok, false);
                assert.equal((await ide.state()).enters, 1, 'a repeated run cannot resubmit');
                if (starter) {
                    await ide.page.evaluate(() => undoFixtureEdit());
                    assert.equal((await ide.state()).source, starter, 'nonempty replacement remains undoable');
                }
                assert.deepEqual(ide.requests, [`https://ide.ccbp.in/playground/${workspace}`]);
            } finally {await ide.page.close();}
        }
        const ambiguous = await openFixture(browser, {files: ['index.js', 'main.js']});
        try {
            const inspected = await ambiguous.run('inspectOnlineIde');
            assert.equal(inspected.ok, false);
            assert.match(inspected.error, /Several JavaScript files/);
            assert.equal((await ambiguous.run('runOnlineIde', {code, targetFile: 'index.js', expected: ''})).ok, false);
            const state = await ambiguous.state();
            assert.equal(state.source, '');
            assert.deepEqual(state.commands, []);
            assert.equal(state.enters, 0);
            assert.ok(!state.events.some(event => /model edit|editor paste/.test(event)));
        } finally {await ambiguous.page.close();}
        const changed = await openFixture(browser, {source: '// starter\n'});
        try {
            const inspected = await changed.run('inspectOnlineIde');
            await changed.page.evaluate(() => changeFixtureSource('// My unsaved edit\n'));
            const result = await changed.run('runOnlineIde', {code, targetFile: inspected.targetFile, expected: inspected.source});
            assert.equal(result.ok, false);
            assert.match(result.error, /changed or was not inspected/);
            const state = await changed.state();
            assert.equal(state.source, '// My unsaved edit\n');
            assert.deepEqual(state.commands, []);
            assert.equal(state.enters, 0);
            assert.ok(!state.events.some(event => /model edit|editor paste/.test(event)));
        } finally {await changed.page.close();}
        console.log('Verified: unique index.js, empty paste, undoable replacement, exact digest, mocked grading, ambiguity and changed-source guards.');

        // One-click Paste across multi-file CCBP IDE Explorer (empty + non-empty bundled Monaco)
        const pasteIde = await openFixture(browser, {source: '// initial\n', files: ['app.js', 'routes/users.js']});
        try {
            await pasteIde.page.evaluate(() => {
                const editor = document.querySelector('.monaco-editor');
                const input = editor.querySelector('textarea');
                window.monaco = undefined;
                window.__selected = false;
                input.addEventListener('keydown', e => {
                    if (e.ctrlKey && e.key.toLowerCase() === 'a') window.__selected = true;
                });
                const origPaste = input.onpaste;
                document.querySelectorAll('#explorer div[title]').forEach(node => {
                    node.addEventListener('click', () => {
                        editor.setAttribute('data-uri', `file:///home/work/code/read-and-print-directory/${node.getAttribute('title')}`);
                    });
                });
            });
            const pasteRes = await pasteIde.page.evaluate(() =>
                browserAssistantPasteEditor('const express = require("express");\nmodule.exports = express.Router();\n', 'routes/users.js', 'javascript'),
            );
            assert.equal(pasteRes.ok, true);
            const afterPaste = await pasteIde.state();
            assert.ok(afterPaste.events.includes('open routes/users.js'));
            assert.equal(await pasteIde.page.evaluate(() => window.__selected), true);
            assert.equal(afterPaste.source, 'const express = require("express");\nmodule.exports = express.Router();\n');
        } finally { await pasteIde.page.close(); }
    } finally {await browser.close();}
});

test('loaded extension Paste button pastes scanned code directly into CCBP Open IDE iframe tab', {timeout: 90_000}, async () => {
    const extension = path.join(root, 'extension');
    const profile = await mkdtemp(path.join(tmpdir(), 'browser-assistant-paste-ide-'));
    const playwrightChrome = (() => {
        try { const exe = chromium.executablePath(); return exe && fs.existsSync(exe) ? exe : undefined; }
        catch { return undefined; }
    })();
    const edgePath = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
    const extExe = process.env.ASSISTANT_TEST_CHROME || process.env.ASSISTANT_TEST_CHROME_EXT
        || playwrightChrome
        || (fs.existsSync(edgePath) ? edgePath : undefined);
    const context = await chromium.launchPersistentContext(profile, {
        ...(extExe ? {executablePath: extExe} : {channel: 'chromium'}),
        headless: true,
        args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
    });
    try {
        context.setDefaultTimeout(10_000);
        const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
        const generated = 'const express = require("express");\nmodule.exports = express();\n';
        await worker.evaluate(solution => {
            globalThis.fetch = async (input, init) => {
                const url = new URL(typeof input === 'string' ? input : input.url || input.href);
                if (!['localhost', '127.0.0.1'].includes(url.hostname) || url.port !== '8000') {
                    return new Response('blocked', {status: 403});
                }
                if (url.pathname === '/health') return Response.json({status: 'ok'});
                if (url.pathname === '/history') return Response.json([]);
                if (url.pathname === '/solve') {
                    const body = JSON.parse(init.body);
                    return Response.json({
                        request_id: body.coding_context?.request_id,
                        context_fingerprint: body.coding_context?.context_fingerprint,
                        code_reviewed: true,
                        provider: 'fixture',
                        results: JSON.stringify([{type: 'code', language: 'javascript', title: 'app.js', code: solution}]),
                    });
                }
                return Response.json({detail: 'unexpected'}, {status: 404});
            };
        }, generated);

        const qUrl = `https://learning.ccbp.in/question/${questionId}`;
        const idePageUrl = `https://learning.ccbp.in/ide/${workspace}?q_id=${questionId}`;
        const playgroundUrl = `https://ide.ccbp.in/playground/${workspace}`;
        await context.route(qUrl, route => route.fulfill({
            contentType: 'text/html',
            body: `<!doctype html><html><body>
                <div id="codingQuestionInfoContainer"><div id="mark-down">
                    <h2>Express Server</h2>
                    <p>Write an Express app in app.js using CommonJS and export it with module.exports = app;.</p>
                </div></div>
                <div><code>ccbp submit ${workspace}</code><button type="button">Open IDE</button></div>
            </body></html>`,
        }));
        await context.route(idePageUrl, route => route.fulfill({
            contentType: 'text/html',
            body: `<!doctype html><html><body><iframe src="${playgroundUrl}" style="width:700px;height:400px"></iframe></body></html>`,
        }));
        await context.route(playgroundUrl, route => route.fulfill({
            contentType: 'text/html',
            body: `<!doctype html><html><body>
                <div title="app.js">app.js</div>
                <div title="package.json">package.json</div>
                <section class="monaco-editor" data-uri="file:///home/work/code/app/app.js">
                    <div class="margin-view-overlays"><span class="line-numbers">1</span></div>
                    <div class="view-lines"><div class="view-line"></div></div>
                    <textarea class="inputarea" aria-label="Editor content"></textarea>
                </section>
                <script>
                    window.__ideCode = '';
                    const ed = document.querySelector('.monaco-editor');
                    const input = ed.querySelector('textarea.inputarea');
                    input.addEventListener('paste', event => {
                        window.__ideCode = event.clipboardData.getData('text/plain');
                        ed.querySelector('.view-line').textContent = window.__ideCode;
                        event.preventDefault();
                    });
                </script>
            </body></html>`,
        }));

        const ideTab = await context.newPage();
        await ideTab.goto(idePageUrl);
        await ideTab.frameLocator('iframe').locator('.monaco-editor').waitFor();

        const questionTab = await context.newPage();
        await questionTab.goto(qUrl);
        await questionTab.locator('#assistant-trigger').waitFor();
        await questionTab.keyboard.press('Backquote');
        await questionTab.locator('#assistant-scan-btn').click();
        await questionTab.locator('#paste-btn-0').waitFor();
        await questionTab.locator('#paste-btn-0').click();
        let pastedInIframe = '';
        for (let attempt = 0; attempt < 40; attempt++) {
            pastedInIframe = await ideTab.frameLocator('iframe').locator('.view-line').textContent();
            if (pastedInIframe === generated) break;
            await questionTab.waitForTimeout(100);
        }
        assert.equal(pastedInIframe, generated);
    } finally {
        await context.close();
        await rm(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 150});
    }
});
