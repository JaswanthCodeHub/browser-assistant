const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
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
    } finally {await browser.close();}
});
