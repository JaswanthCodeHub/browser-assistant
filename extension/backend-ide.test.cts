const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

function loadCoding(url, html) {
    const { document, window } = parseHTML(html);
    window.HTMLElement.prototype.getClientRects = function () {
        if (this.hasAttribute?.('hidden') || this.style?.display === 'none' || this.style?.visibility === 'hidden') return [];
        return [{ left: 0, top: 0, width: 100, height: 24 }];
    };
    const location = new URL(url);
    Object.defineProperty(window, 'location', { value: location, configurable: true });
    Object.defineProperty(document, 'location', { value: location, configurable: true });
    const ctx = vm.createContext({
        window,
        document,
        location,
        URL,
        URLSearchParams,
        console,
        Element: window.Element,
        HTMLElement: window.HTMLElement,
    });
    vm.runInContext(fs.readFileSync(`${__dirname}/coding-automation.js`, 'utf8'), ctx);
    return { window, document, location };
}

test('parseIdeUrl recognizes learning.ccbp.in/ide and ide.ccbp.in/playground', () => {
    const ccbp = loadCoding(
        'https://learning.ccbp.in/ide/NJSCPQQI13?d=1&e_t=UVVFU1RJT04%3D&q_id=3a027bb4-e7fa-45fb-8924-73d037b31d6e&r_v=true',
        '<html><body></body></html>'
    );
    assert.deepEqual(JSON.parse(JSON.stringify(ccbp.window.BrowserAssistantCoding.parseIdeUrl(ccbp.location))), {
        workspace: 'NJSCPQQI13',
        questionId: '3a027bb4-e7fa-45fb-8924-73d037b31d6e',
        kind: 'ccbp-ide',
    });

    const play = loadCoding('https://ide.ccbp.in/playground/MDBIV7NX74', '<html><body></body></html>');
    assert.deepEqual(JSON.parse(JSON.stringify(play.window.BrowserAssistantCoding.parseIdeUrl(play.location))), {
        workspace: 'MDBIV7NX74',
        questionId: '',
        kind: 'ccbp-playground',
    });

    const normal = loadCoding('https://example.com/home', '<html><body></body></html>');
    assert.equal(normal.window.BrowserAssistantCoding.parseIdeUrl(normal.location), null);
});

test('getBackendIdeQuestion extracts predefined files, target files, submit code, and description from CCBP page', () => {
    const html = `<html><body>
        <div id="codingQuestionInfoContainer">
            <div id="mark-down">
                <h2>User Management</h2>
                <p>API Overview: User Authentication System using Express, MongoDB, Mongoose, and JWT authentication.</p>
                <h3>Predefined Files</h3>
                <ul>
                    <li><code>server.js</code> - Do not modify this file.</li>
                    <li><code>models/User.js</code> - Do not modify this file.</li>
                </ul>
                <h3>You need to work on the following files:</h3>
                <ul>
                    <li><code>controllers/authController.js</code></li>
                    <li><code>routes/authRoutes.js</code></li>
                    <li><code>middlewares/authenticateToken.js</code></li>
                </ul>
                <h3>Folder Structure</h3>
                <pre>user_authentication/
  models/User.js
  server.js</pre>
            </div>
        </div>
        <aside>
            <p>Submit the question after solving it</p>
            <code>ccbp submit NJSCPQQI13</code>
            <button type="button">Copy</button>
            <button type="button">Open IDE</button>
        </aside>
    </body></html>`;
    const { window, document, location } = loadCoding(
        'https://learning.ccbp.in/question/3a027bb4-e7fa-45fb-8924-73d037b31d6e',
        html
    );
    const q = window.BrowserAssistantCoding.getBackendIdeQuestion(document, location);
    assert.ok(q);
    assert.equal(q.title, 'User Management');
    assert.equal(q.workspace, 'NJSCPQQI13');
    assert.equal(q.submitCommand, 'ccbp submit NJSCPQQI13');
    assert.equal(q.questionId, '3a027bb4-e7fa-45fb-8924-73d037b31d6e');
    assert.equal(q.isBackend, true);
    assert.deepEqual([...q.predefinedFiles].sort(), ['models/User.js', 'server.js']);
    assert.deepEqual([...q.targetFiles].sort(), [
        'controllers/authController.js',
        'middlewares/authenticateToken.js',
        'routes/authRoutes.js',
    ]);
});

test('getBackendIdeQuestion captures Topin backend question without requiring ccbp submit code', () => {
    const html = `<html><body><main>
        <h1>Books CRUD API</h1>
        <p>Build a RESTful Express API with SQLite parameterized queries in index.js.</p>
    </main></body></html>`;
    const { window, document, location } = loadCoding(
        'https://assessment.topin.tech/assessment?org_id=e3e3bbc5-13f5-4712-93d2-dd732012f8ff&u_id=bbd048b7-4121-4e43-a8ae-7248f8a15a45',
        html
    );
    const q = window.BrowserAssistantCoding.getBackendIdeQuestion(document, location);
    assert.ok(q);
    assert.equal(q.isBackend, true);
    assert.equal(q.workspace, '');
    assert.ok(q.targetFiles.includes('index.js'));
});

test('extractActiveIdeFilePath and buildTerminalCreateCommand work safely', () => {
    const { window, document } = loadCoding(
        'https://learning.ccbp.in/ide/MDBIV7NX74',
        `<html><body>
            <div class="tabs-container"><div class="tab active" aria-label="server.js, Editor Group 1"><span class="label-name">server.js</span></div></div>
            <div class="monaco-editor" data-uri="file:///home/nxtwave/myproject/controllers/userController.js"></div>
        </body></html>`
    );
    assert.equal(window.BrowserAssistantCoding.extractActiveIdeFilePath(document), 'controllers/userController.js');

    const cmd = window.BrowserAssistantCoding.buildTerminalCreateCommand({
        'controllers/authController.js': 'const x = "BA_EOF";\nmodule.exports = x;',
        '../bad.js': 'nope',
        'server.js': 'should be blocked',
        'routes/authRoutes.js': 'module.exports = {};',
    }, ['server.js']);
    assert.match(cmd, /mkdir -p 'controllers' 'routes'/);
    assert.match(cmd, /BA_EOF_X/);
    assert.match(cmd, /cat <<'BA_EOF' > 'routes\/authRoutes\.js'/);
    assert.doesNotMatch(cmd, /\.\.\/bad\.js/);
    assert.doesNotMatch(cmd, /server\.js/);
});

test('getBackendIdeQuestion handles newline before and filename after do not modify plus Copy suffix', () => {
    const html = `<html><body>
        <div id="codingQuestionInfoContainer">
            <div id="mark-down">
                <h2>Todo Auth API</h2>
                <p>Express and Mongoose API.</p>
                <p><code>models/User.js</code><br>Do not modify this file.</p>
                <p>Do not modify <code>server.js</code> or <code>config/db.js</code>.</p>
                <h3>You need to work on the following files:</h3>
                <ul><li><code>controllers/todoController.js</code></li></ul>
            </div>
        </div>
        <aside><div>ccbp submit NJSABCD123 Copy</div></aside>
    </body></html>`;
    const { window, document, location } = loadCoding(
        'https://learning.ccbp.in/question/3a027bb4-e7fa-45fb-8924-73d037b31d6e',
        html
    );
    const q = window.BrowserAssistantCoding.getBackendIdeQuestion(document, location);
    assert.ok(q);
    assert.equal(q.workspace, 'NJSABCD123');
    assert.equal(q.submitCommand, 'ccbp submit NJSABCD123');
    assert.deepEqual([...q.predefinedFiles].sort(), ['config/db.js', 'models/User.js', 'server.js']);
    assert.deepEqual([...q.targetFiles], ['controllers/todoController.js']);
});

test('getBackendIdeQuestion keeps full long question text beyond 30k chars up to 48k', () => {
    const padding = 'Endpoint details: GET /items returns JSON array. '.repeat(750);
    const html = `<html><body>
        <div id="codingQuestionInfoContainer">
            <div id="mark-down">
                <h2>Large Backend Spec</h2>
                <p>Express and SQLite API.</p>
                <p>${padding}</p>
                <p>FINAL_REQUIREMENT_MARKER: return HTTP 404 when missing.</p>
            </div>
        </div>
        <aside><div>ccbp submit NJSLONG999</div></aside>
    </body></html>`;
    const { window, document, location } = loadCoding(
        'https://learning.ccbp.in/question/3a027bb4-e7fa-45fb-8924-73d037b31d6e',
        html
    );
    const q = window.BrowserAssistantCoding.getBackendIdeQuestion(document, location);
    assert.ok(q);
    assert.ok(q.text.length > 30000);
    assert.ok(q.text.length <= 48000);
    assert.match(q.text, /FINAL_REQUIREMENT_MARKER/);
});

test('updateBackendIdeGuide displays explicit folders, OPEN NOW badge, and terminal create command', () => {
    const contentJs = fs.readFileSync(`${__dirname}/content.js`, 'utf8');
    const startSplit = contentJs.indexOf('    function splitIdeFolderAndFile(');
    const endSplit = contentJs.indexOf('    function capMemoryMap(', startSplit);
    const startGuide = contentJs.indexOf('    function updateBackendIdeGuide()');
    const endGuide = contentJs.indexOf('    async function solveRememberedBackendQuestion(', startGuide);
    const startMatch = contentJs.indexOf('    function matchBackendFileByActiveTab(');
    const endMatch = contentJs.indexOf('    async function pasteWholeCodeIntoEditor(', startMatch);
    assert.ok(startSplit >= 0 && startGuide >= 0 && startMatch >= 0);

    const { document } = parseHTML('<div id="assistant-qa-ide-guide" hidden></div>');
    const copied = [];
    const context = vm.createContext({
        document,
        location: { href: 'https://learning.ccbp.in/ide/NJSCPQQI13', origin: 'https://learning.ccbp.in', pathname: '/ide/NJSCPQQI13', search: '' },
        escapeHtml: s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
        copyToClipboard: (txt) => copied.push(txt),
        pasteWholeCodeIntoEditor: async () => {},
        matchRememberedBackendQuestion: () => ({
            question: {
                title: 'User Management',
                submitCommand: 'ccbp submit NJSCPQQI13',
                predefinedFiles: ['server.js', 'models/User.js'],
                targetFiles: ['controllers/authController.js', 'index.js'],
                text: 'Express auth API',
            },
            matchKind: 'Matched NJSCPQQI13',
        }),
        lastGeneratedCode: {
            code: '',
            language: 'javascript',
            title: 'User Management',
            approach: 'Use bcrypt + jwt',
            time_complexity: '',
            space_complexity: '',
            files: {
                'controllers/authController.js': 'exports.register = () => {};',
                'index.js': 'module.exports = {};',
            },
            do_not_modify: ['server.js', 'models/User.js'],
            create_files: ['controllers/authController.js', 'index.js'],
            edit_files: [],
            submit_command: 'ccbp submit NJSCPQQI13',
        },
        window: {
            BrowserAssistantCoding: {
                parseIdeUrl: () => ({ workspace: 'NJSCPQQI13', questionId: '' }),
                extractActiveIdeFilePath: () => 'controllers/authController.js',
                buildTerminalCreateCommand: (files) => `mkdir -p 'controllers' && echo ${Object.keys(files).join(',')}`,
            },
        },
    });
    vm.runInContext(
        contentJs.slice(startSplit, endSplit) + '\n' + contentJs.slice(startMatch, endMatch) + '\n' + contentJs.slice(startGuide, endGuide),
        context
    );
    context.updateBackendIdeGuide();
    const guide = document.getElementById('assistant-qa-ide-guide');
    assert.equal(guide.hidden, false);
    assert.match(guide.textContent, /controllers\//);
    assert.match(guide.textContent, /authController\.js/);
    assert.match(guide.textContent, /OPEN NOW/);
    assert.match(guide.textContent, /\(root\)/);
    assert.match(guide.textContent, /index\.js/);
    assert.match(guide.textContent, /CREATE/);
    assert.match(guide.textContent, /Do NOT modify:\s*server\.js, models\/User\.js/);
    assert.match(guide.textContent, /Copy command: create folders & write all files/);
    assert.match(guide.textContent, /ccbp submit NJSCPQQI13/);
});

test('Topin assessment URL parses backend questions, allows manual remember fallback, and recognizes topin-ide', () => {
    const topinHtml = `<html><body>
        <main>
            <h2>Users REST Endpoint</h2>
            <p>Implement GET /users and POST /users returning HTTP 201 and status code 400 on invalid request body. Save in index.js.</p>
        </main>
    </body></html>`;
    const { window, document, location } = loadCoding(
        'https://assessment.topin.tech/assessment?org_id=1df62ada-1da5-486c-80d1-047183e80432&u_id=2038ef24-44b8-43e8-a092-84100d2a002f',
        topinHtml
    );
    const q = window.BrowserAssistantCoding.getBackendIdeQuestion(document, location);
    assert.ok(q);
    assert.equal(q.isBackend, true);
    assert.ok(q.targetFiles.includes('index.js'));

    // Manual remember (allowAnyQuestion = true) captures even generic prompts without backend keywords
    const generic = loadCoding(
        'https://assessment.topin.tech/assessment?org_id=1df62ada-1da5-486c-80d1-047183e80432&u_id=2038ef24-44b8-43e8-a092-84100d2a002f',
        '<html><body><main><h2>Custom Lab</h2><p>Read the prompt instructions carefully and implement the complete working solution.</p></main></body></html>'
    );
    assert.equal(generic.window.BrowserAssistantCoding.getBackendIdeQuestion(generic.document, generic.location, false), null);
    const manual = generic.window.BrowserAssistantCoding.getBackendIdeQuestion(generic.document, generic.location, true);
    assert.ok(manual);
    assert.match(manual.text, /Read the prompt instructions/);

    // topin-ide URL detection
    const ide = loadCoding('https://assessment.topin.tech/ide/BEEXAM01?q_id=q-123', '<html><body><div></div></body></html>');
    const parsedIde = ide.window.BrowserAssistantCoding.parseIdeUrl(ide.location);
    assert.deepEqual(JSON.parse(JSON.stringify(parsedIde)), { workspace: 'BEEXAM01', questionId: 'q-123', kind: 'topin-ide' });
});

test('multi-question memory preserves 3 distinct questions on the same SPA URL with independent solutions', () => {
    const contentJs = fs.readFileSync(`${__dirname}/content.js`, 'utf8');
    const startHelpers = contentJs.indexOf('    function backendQuestionKey(');
    const endHelpers = contentJs.indexOf('    function splitIdeFolderAndFile(', startHelpers);
    const startSplit = contentJs.indexOf('    function splitIdeFolderAndFile(');
    const endCap = contentJs.indexOf('    function rememberBackendQuestionFromPage(', startSplit);
    const startGuide = contentJs.indexOf('    function updateBackendIdeGuide()');
    const endGuide = contentJs.indexOf('    async function solveRememberedBackendQuestion(', startGuide);
    const startMatch = contentJs.indexOf('    function matchBackendFileByActiveTab(');
    const endMatch = contentJs.indexOf('    async function pasteWholeCodeIntoEditor(', startMatch);
    assert.ok(startHelpers >= 0 && startSplit >= 0 && endCap > startSplit && startGuide >= 0 && startMatch >= 0);

    const { document } = parseHTML('<div id="assistant-qa-ide-guide" hidden></div>');
    const stored = {};
    const context = vm.createContext({
        document,
        location: { href: 'https://assessment.topin.tech/assessment?org_id=same', origin: 'https://assessment.topin.tech', pathname: '/assessment', search: '?org_id=same' },
        escapeHtml: s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
        copyToClipboard: () => {},
        pasteWholeCodeIntoEditor: async () => {},
        updateQaCodePreview: () => {},
        scratchpadText: '',
        lastGeneratedCode: null,
        backendMemoryKey: 'assistantRememberedBackendQuestions',
        lastGeneratedCodeKey: 'assistantLastGeneratedCode',
        backendSolutionsKey: 'assistantBackendSolutionsByKey',
        rememberedBackendStore: { latest: null, selectedKey: '', byKey: {}, byWorkspace: {}, byQuestionId: {} },
        backendSolutionsByKey: {},
        chrome: {
            storage: {
                local: {
                    set: async (obj) => { Object.assign(stored, obj); },
                    remove: async (key) => { delete stored[key]; },
                },
            },
        },
        window: {
            BrowserAssistantCoding: {
                parseIdeUrl: () => ({ workspace: '', questionId: '', kind: 'topin-ide' }),
                extractActiveIdeFilePath: () => 'controllers/q1Controller.js',
                buildTerminalCreateCommand: (files) => `mkdir -p . && touch ${Object.keys(files).join(' ')}`,
            },
        },
    });
    vm.runInContext(
        contentJs.slice(startHelpers, endHelpers) + '\n' + contentJs.slice(startSplit, endCap) + '\n' + contentJs.slice(startMatch, endMatch) + '\n' + contentJs.slice(startGuide, endGuide),
        context
    );

    const q1 = { questionId: '', workspace: '', submitCommand: '', title: 'Books API', text: 'Create Express Books API with GET /books', predefinedFiles: [], targetFiles: ['index.js'], isBackend: true, url: 'https://assessment.topin.tech/assessment?org_id=same', savedAt: 100 };
    const q2 = { questionId: '', workspace: '', submitCommand: '', title: 'Users Auth', text: 'Create JWT auth controller and middleware', predefinedFiles: ['server.js'], targetFiles: ['controllers/authController.js'], isBackend: true, url: 'https://assessment.topin.tech/assessment?org_id=same', savedAt: 200 };
    const q3 = { questionId: '', workspace: '', submitCommand: '', title: 'Stream Filter', text: 'Write Node Transform stream for word count', predefinedFiles: [], targetFiles: ['index.js'], isBackend: true, url: 'https://assessment.topin.tech/assessment?org_id=same', savedAt: 300 };

    context.saveRememberedBackendQuestion(q1);
    const k1 = context.backendQuestionKey(q1);
    context.lastGeneratedCode = { code: '// Q1 code', language: 'javascript', title: 'Books API', approach: 'CRUD', time_complexity: 'O(1)', space_complexity: 'O(1)', files: { 'index.js': '// Q1 commented Express code' } };
    context.persistLastGeneratedCode(k1);

    context.saveRememberedBackendQuestion(q2);
    const k2 = context.backendQuestionKey(q2);
    context.lastGeneratedCode = { code: '// Q2 code', language: 'javascript', title: 'Users Auth', approach: 'JWT', time_complexity: 'O(1)', space_complexity: 'O(1)', files: { 'controllers/authController.js': '// Q2 auth code' } };
    context.persistLastGeneratedCode(k2);

    context.saveRememberedBackendQuestion(q3);
    const k3 = context.backendQuestionKey(q3);

    const list = context.rememberedQuestionsList();
    assert.equal(list.length, 3);
    assert.deepEqual(Array.from(list, e => e.question.title), ['Books API', 'Users Auth', 'Stream Filter']);
    assert.deepEqual(Array.from(list, e => e.solved), [true, true, false]);

    context.updateBackendIdeGuide();
    const guideHtml = document.getElementById('assistant-qa-ide-guide').innerHTML;
    assert.match(guideHtml, /Remembered questions \(3\)/);
    assert.match(guideHtml, /Q1: Books API.*SOLVED/);
    assert.match(guideHtml, /Q2: Users Auth.*SOLVED/);
    assert.match(guideHtml, /Q3: Stream Filter.*SAVED/);

    // Switching back to Q1 restores Q1's own generated files cleanly.
    context.selectRememberedBackendQuestion(k1);
    assert.equal(context.lastGeneratedCode.files['index.js'], '// Q1 commented Express code');
    assert.notEqual(k1, k2);
    assert.notEqual(k2, k3);
    assert.notEqual(k1, k3);

    // Removing Q2 keeps Q1 and Q3 intact.
    context.removeRememberedBackendQuestion(k2);
    assert.deepEqual(Array.from(context.rememberedQuestionsList(), e => e.question.title), ['Books API', 'Stream Filter']);
});
