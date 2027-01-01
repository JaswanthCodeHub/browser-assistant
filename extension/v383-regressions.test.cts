const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

const root = path.resolve(__dirname, '..');
const contentSrc = fs.readFileSync(path.join(root, 'extension/content.js'), 'utf8');
const backgroundSrc = fs.readFileSync(path.join(root, 'extension/background.js'), 'utf8');
const editorBridgeSrc = fs.readFileSync(path.join(root, 'extension/editor-bridge.js'), 'utf8');

function extractSlice(src: string, start: string, end: string): string {
    const from = src.indexOf(start);
    const to = src.indexOf(end, from);
    assert.ok(from >= 0 && to > from, `Missing source slice: ${start}`);
    return src.slice(from, to);
}

test('showCodingLanguageChoice invokes visionScan with practiceType code', () => {
    const fnSrc = extractSlice(contentSrc, '    function showCodingLanguageChoice(', '    function setLoading(');
    const { window } = parseHTML('<html><body><div id="assistant-results"></div></body></html>');
    const calls: unknown[][] = [];
    const ctx = vm.createContext({
        window,
        document: window.document,
        isTrustedPanelGesture: () => true,
        visionScan: (...args: unknown[]) => calls.push(args),
        scanPage: () => {},
    });
    vm.runInContext(fnSrc, ctx);
    ctx.showCodingLanguageChoice('Choose language.', 'vision');
    const input = window.document.querySelector('input');
    const button = window.document.querySelector('button');
    input.value = 'Python 3.12';
    button.onclick({ isTrusted: true });
    assert.deepEqual(calls, [[false, 'Python 3.12', 'code']]);
});

test('visionScan does not silently fall back to cpp on coding_language_required', async () => {
    const fnSrc = extractSlice(contentSrc, '    async function visionScan(', '    function assertVerifiedScanAnswers(');
    const calls: Array<{ path: string; body: any }> = [];
    const errors: string[] = [];
    const langChoices: Array<[string, string]> = [];
    const ctx = vm.createContext({
        isScanning: false,
        isCollapsed: true,
        selectedMode: 'auto',
        preferredCodingLanguage: 'cpp',
        codingScanRevision: 1,
        panelToken: 'tok',
        root: { style: { visibility: '' } },
        journalCountdownBadge: null,
        location: { href: 'https://example.test/code' },
        window: {
            BrowserAssistantQuestionVisuals: { nodes: () => [] },
            BrowserAssistantCodingContext: { assertResponse: () => {} },
            BrowserAssistantAnswerRequests: {
                failure: (res: any, fallback: string) => Object.assign(
                    new Error(res.data?.detail?.message || fallback),
                    { status: res.status, code: res.data?.detail?.code },
                ),
            },
        },
        document: {
            getElementById: () => null,
            querySelector: () => null,
        },
        render: () => {},
        setLoading: () => {},
        updateScanControls: () => {},
        showError: (msg: string) => errors.push(msg),
        showCodingLanguageChoice: (msg: string, mode: string) => langChoices.push([msg, mode]),
        prepareVisionQuestionContext: async () => ({
            url: 'https://example.test/code',
            text: 'Given an array of integers, find the maximum subarray sum cleanly.',
            question: null,
            codingQuestion: { signature: 'sig1', text: 'Given an array of integers...' },
            codingContext: null,
        }),
        assertVisionQuestionCurrent: async () => {},
        safeSendMessage: async () => ({ dataUrl: 'data:image/png;base64,AAAA' }),
        apiRequest: async (reqPath: string, _method: string, body: any) => {
            calls.push({ path: reqPath, body });
            return {
                ok: false,
                status: 422,
                data: { detail: { code: 'coding_language_required', message: 'Choose language.' } },
            };
        },
        setTimeout,
        clearTimeout,
        console: { error: () => {}, info: () => {}, log: () => {} },
    });
    vm.runInContext(fnSrc, ctx);
    await ctx.visionScan(false, null, 'code');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, '/solve-vision');
    assert.deepEqual(langChoices, [['Choose language.', 'vision']]);
    assert.deepEqual(errors, []);
});

test('background apiRequest skips retry on POST /history and orderingDrag allows top-frame tab URL fallback', async () => {
    let listener: any;
    let fetchCalls = 0;
    let executeCalled = false;
    const ctx = vm.createContext({
        importScripts: () => {},
        URL,
        AbortSignal,
        TextEncoder,
        setTimeout: (fn: () => void) => { fn(); return 1; },
        clearTimeout: () => {},
        setInterval: () => 1,
        clearInterval: () => {},
        fetch: async () => {
            fetchCalls++;
            throw new TypeError('network drop');
        },
        chrome: {
            runtime: {
                id: 'ours',
                getURL: (p: string) => `chrome-extension://ours/${p}`,
                getManifest: () => ({ version: '3.8.3', content_scripts: [] }),
                onInstalled: { addListener: () => {} },
                onStartup: { addListener: () => {} },
                onMessage: { addListener: (fn: any) => { listener = fn; } },
            },
            alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
            commands: { onCommand: { addListener: () => {} } },
            storage: { local: { get: async () => ({}), set: async () => {}, onChanged: { addListener: () => {} } } },
            tabs: { query: async () => [] },
            windows: { onFocusChanged: { addListener: () => {} } },
            scripting: {
                executeScript: async () => {
                    executeCalled = true;
                    return [{ result: { ok: true } }];
                },
            },
        },
        browserAssistantOrderingDrag: () => {},
        initPresentationWorkspaceBackground: () => {},
        console: { warn: () => {}, error: () => {}, log: () => {} },
    });
    vm.runInContext(backgroundSrc, ctx);

    const postRes: any = await new Promise(resolve => {
        listener({ action: 'apiRequest', path: '/history', method: 'POST', body: { scan_type: 'text', url: 'https://a.test', provider: 'x', results: '[]' } }, { id: 'ours' }, resolve);
    });
    assert.ok(postRes.error);
    assert.equal(fetchCalls, 1);

    const getRes: any = await new Promise(resolve => {
        listener({ action: 'apiRequest', path: '/health', method: 'GET' }, { id: 'ours' }, resolve);
    });
    assert.ok(getRes.error);
    assert.equal(fetchCalls, 3);

    const dragRes: any = await new Promise(resolve => {
        listener(
            { action: 'orderingDrag', prompt: 'p', options: ['a', 'b'], from: 0, to: 1 },
            { id: 'ours', frameId: 0, tab: { id: 7, url: 'https://learning.ccbp.in/practice/1' } },
            resolve,
        );
    });
    assert.equal(dragRes.ok, true);
    assert.equal(executeCalled, true);
});

test('editor-bridge matchUri rejects ambiguous bare filenames across folders', () => {
    const snippet = extractSlice(editorBridgeSrc, 'const matchUri = (', 'if (hasFilename && (monacoNodes.length');
    const fn = new Function('codeFileEntries', snippet + '\nreturn matchUri;');
    const matchUri = fn(() => [
        { title: 'app.js' },
        { title: 'src/app.js' },
    ]);
    const fakeNode = { getAttribute: () => 'file:///workspace/src/app.js' };
    assert.equal(matchUri(fakeNode, 'app.js', 'app.js'), false);
    assert.equal(matchUri(fakeNode, 'src/app.js', 'app.js'), true);
});
