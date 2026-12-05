const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { parseHTML } = require('linkedom');

const backgroundSource = fs.readFileSync(`${__dirname}/background.js`, 'utf8');
const contentSource = fs.readFileSync(`${__dirname}/content.js`, 'utf8');
const policySource = fs.readFileSync(`${__dirname}/automation-policy.js`, 'utf8');

test('attachUpdatedPanels replaces orphaned tabs when ping fails and skips healthy live tabs', async () => {
    const cleanedTabs = [];
    const insertedCss = [];
    const executedFiles = [];
    const listeners = { activated: [] };
    const ctx = vm.createContext({
        importScripts() {},
        rememberDetachedPanelForUpdate: async () => {},
        restoreDetachedPanelAfterUpdate: async () => {},
        AbortSignal: { timeout: () => ({}) },
        fetch: async () => ({ ok: false }),
        chrome: {
            alarms: { create() {}, onAlarm: { addListener() {} } },
            runtime: {
                getManifest: () => ({
                    version: '2.9.44',
                    content_scripts: [{ js: ['content.js'], css: ['styles.css'] }],
                }),
                getURL: (file) => 'chrome-extension://id/' + file,
                reload() {},
                onMessage: { addListener() {} },
                onInstalled: { addListener() {} },
                onStartup: { addListener() {} },
            },
            tabs: {
                query: async () => [
                    { id: 1, url: 'https://learning.ccbp.in/primitive-coding/practice/a' },
                    { id: 2, url: 'https://www.sidus.net/' },
                ],
                get: async (id) => ({ id, url: 'https://learning.ccbp.in/' }),
                sendMessage: async (tabId, msg) => {
                    if (msg.action === 'assistantPanelPing' && tabId === 2) return { ok: true };
                    throw new Error('Could not establish connection. Receiving end does not exist.');
                },
                onActivated: { addListener(fn) { listeners.activated.push(fn); } },
            },
            scripting: {
                executeScript: async (args) => {
                    if (args.func) cleanedTabs.push(args.target.tabId);
                    if (args.files) executedFiles.push(args.target.tabId);
                    return [{ result: true }];
                },
                insertCSS: async (args) => {
                    insertedCss.push(args.target.tabId);
                },
            },
            windows: { onFocusChanged: { addListener() {} }, onRemoved: { addListener() {} } },
        },
    });
    vm.runInContext(backgroundSource, ctx);
    await new Promise(resolve => setTimeout(resolve, 20));
    cleanedTabs.length = 0;
    insertedCss.length = 0;
    executedFiles.length = 0;

    await ctx.attachUpdatedPanels();
    assert.deepEqual(cleanedTabs, [1]);
    assert.deepEqual(insertedCss, [1]);
    assert.deepEqual(executedFiles, [1]);
});

test('login screens and sidebar navigation links never misclassify as MCQs or quiz questions', () => {
    const loginHtml = `<!doctype html><html><head><title>Login</title></head><body>
        <nav><span>MCQ Practice</span><span>Coding Practice</span></nav>
        <main><form>
            <input type="text" placeholder="Username" />
            <input type="password" placeholder="Password" />
            <label><input type="checkbox" />Remember me</label>
            <label><input type="checkbox" />Accept terms</label>
            <button type="submit">Sign In</button>
        </form></main>
    </body></html>`;
    const { document, window } = parseHTML(loginHtml);
    for (const el of document.querySelectorAll('*')) {
        el.getClientRects = () => [{ width: 100, height: 20 }];
    }
    const policyCtx = vm.createContext({
        window: { ...window, location: { href: 'https://learning.ccbp.in/login', origin: 'https://learning.ccbp.in', pathname: '/login' } },
        document,
    });
    vm.runInContext(policySource, policyCtx);
    const adapter = policyCtx.window.BrowserAssistantAutomationPolicy.getAdapter('semantic-mcq');
    assert.equal(adapter.getQuestion(document), null);

    const contentCtx = vm.createContext({
        document,
        window: { ...window, location: { href: 'https://learning.ccbp.in/login', origin: 'https://learning.ccbp.in', pathname: '/login' } },
        selectedMode: 'auto',
    });
    const fn = contentSource.slice(
        contentSource.indexOf('    function detectPracticeType('),
        contentSource.indexOf('    function selectTab('),
    );
    vm.runInContext(fn, contentCtx);
    assert.equal(contentCtx.detectPracticeType(), 'auto');
});
