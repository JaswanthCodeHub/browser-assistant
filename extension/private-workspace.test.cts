const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const extDir = __dirname;
const privacySrc = fs.readFileSync(path.join(extDir, 'privacy-core.js'), 'utf8');
const pwsSrc = fs.readFileSync(path.join(extDir, 'private-workspace-core.js'), 'utf8');
const bgSrc = fs.readFileSync(path.join(extDir, 'background.js'), 'utf8');

function loadCore() {
    const ctx = vm.createContext({
        URL, Date, Set, Map, Math, JSON,
        crypto: { randomUUID: (() => { let n = 0; return () => `uuid-${++n}`; })() },
        console,
        globalThis: undefined,
    });
    ctx.globalThis = ctx;
    vm.runInContext(privacySrc, ctx);
    vm.runInContext(pwsSrc, ctx);
    return ctx.BrowserAssistantPrivateWorkspace;
}

function createHarness(initialLocal = {}, customFetch = null) {
    const localStore = { ...initialLocal };
    const sessionStore = {};
    let messageListener = null;
    const createdWindows = [];
    const updatedWindows = [];
    const updatedTabs = [];
    const fetchCalls = [];
    const storageListeners = [];

    const makeStorage = store => ({
        async get(keys) {
            if (!keys) return { ...store };
            if (typeof keys === 'string') return keys in store ? { [keys]: store[keys] } : {};
            const out = {};
            for (const k of keys) if (k in store) out[k] = store[k];
            return out;
        },
        async set(obj) {
            const changes = {};
            for (const [k, v] of Object.entries(obj)) {
                changes[k] = { oldValue: store[k], newValue: v };
                store[k] = v;
            }
            for (const fn of storageListeners) fn(changes);
        },
        async remove(keys) {
            const arr = Array.isArray(keys) ? keys : [keys];
            for (const k of arr) delete store[k];
        },
        onChanged: {
            addListener(fn) { storageListeners.push(fn); },
            removeListener() {},
        },
    });

    const chrome = {
        runtime: {
            id: 'ext-pws',
            lastError: null,
            getURL: p => `chrome-extension://ext-pws/${p}`,
            getManifest: () => ({ version: '3.3.0', content_scripts: [] }),
            onInstalled: { addListener() {} },
            onStartup: { addListener() {} },
            onMessage: { addListener(fn) { messageListener = fn; } },
            sendMessage: async () => ({ ok: true }),
            getPlatformInfo: cb => cb?.({ os: 'win' }),
        },
        storage: { local: makeStorage(localStore), session: makeStorage(sessionStore) },
        alarms: { create() {}, onAlarm: { addListener() {} } },
        action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
        tabs: {
            query: async () => [{ id: 10, windowId: 1, active: true, title: 'Shared Deck', url: 'https://shared.example/deck' }],
            get: async id => ({ id, windowId: 1, active: true, title: 'Shared Deck', url: 'https://shared.example/deck' }),
            sendMessage: async () => ({ ok: true, cancelledTasks: 1 }),
            update: async (id, opts) => { updatedTabs.push({ id, opts }); return { id }; },
        },
        windows: {
            onRemoved: { addListener() {} },
            onFocusChanged: { addListener() {} },
            get: async id => createdWindows.find(w => w.id === id) || null,
            create: async opts => {
                const win = { id: 50 + createdWindows.length, ...opts };
                createdWindows.push(win);
                return win;
            },
            update: async (id, opts) => { updatedWindows.push({ id, opts }); return { id, ...opts }; },
            remove: async () => {},
        },
    };

    const ctx = vm.createContext({
        chrome, URL, Date, Set, Map, Math, JSON, DOMException, AbortController, AbortSignal,
        crypto: { randomUUID: (() => { let n = 0; return () => `id-${++n}`; })() },
        console: { log() {}, warn() {}, error() {}, info() {} },
        setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
        importScripts(...files) {
            for (const f of files) {
                if (f === 'privacy-core.js') vm.runInContext(privacySrc, ctx);
                if (f === 'private-workspace-core.js') vm.runInContext(pwsSrc, ctx);
            }
        },
        detachedPanelSession: async () => undefined,
        DETACHED_PANEL_KEY: 'assistantDetachedPanel',
        DETACHED_PANEL_MODE: 'assistantPanelMode',
        releasePanelTab: async () => {},
        fetch: async (url, options) => {
            fetchCalls.push({ url, options });
            if (customFetch) return customFetch(url, options);
            return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'ok', version: '3.3.0', groq_configured: true }) };
        },
        globalThis: undefined,
    });
    ctx.globalThis = ctx;
    vm.runInContext(bgSrc, ctx);

    const send = (request, sender) => new Promise(resolve => {
        const ret = messageListener(request, sender, resolve);
        if (ret === false) return;
    });
    const popupSender = { id: 'ext-pws', url: 'chrome-extension://ext-pws/popup.html' };
    const pwsWindowSender = { id: 'ext-pws', url: 'chrome-extension://ext-pws/private-workspace.html', tab: { id: 99, windowId: 50, url: 'chrome-extension://ext-pws/private-workspace.html' }, frameId: 0 };
    const contentSender = { id: 'ext-pws', url: 'https://shared.example/deck', tab: { id: 10, windowId: 1, url: 'https://shared.example/deck' }, frameId: 0 };
    return { localStore, sessionStore, createdWindows, updatedWindows, updatedTabs, fetchCalls, send, popupSender, pwsWindowSender, contentSender };
}

test('private-workspace-core handles notes CRUD, search, export, metadata sanitization, and multi-display bounds', () => {
    const pws = loadCore();
    let notes = [];
    const added = pws.upsertNote(notes, { title: 'API Reminder', body: 'Keep production token rotated quarterly.', tags: ['Ops', 'API', 'ops'] });
    notes = added.notes;
    assert.equal(notes.length, 1);
    assert.deepEqual(Array.from(notes[0].tags), ['ops', 'api']);

    const updated = pws.upsertNote(notes, { id: added.saved.id, body: 'Updated confidential note content here.' });
    assert.equal(updated.notes.length, 1);
    assert.match(updated.notes[0].body, /Updated confidential/);
    assert.equal(pws.filterNotes(updated.notes, 'confidential').length, 1);
    assert.equal(pws.filterNotes(updated.notes, 'nonexistent').length, 0);

    const exported = JSON.parse(pws.buildSafeNoteExport(updated.notes));
    assert.equal(exported.schema, 'browser-assistant-private-notes-v1');
    assert.equal(exported.notes.length, 1);

    // Interrupted task metadata redacts accidental secrets & emails and dedupes
    const t1 = pws.createInterruptedTaskEntry({ kind: 'ai-request', path: '/ask', label: 'Ask alice@example.org about gsk_' + 'abcdefghijkl123456', tabId: 5, origin: 'https://shared.example/page?token=SECRET' });
    assert.doesNotMatch(t1.label, /alice@example\.org|abcdefghijkl/);
    assert.equal(t1.origin, 'https://shared.example');
    const t2 = pws.createInterruptedTaskEntry({ kind: 'ai-request', path: '/ask', label: 'Updated', tabId: 5, origin: 'https://shared.example', dedupeKey: t1.dedupeKey });
    const ledger = pws.recordInterruptedTask(pws.recordInterruptedTask([], t1), t2);
    assert.equal(ledger.length, 1, 'Duplicate interrupted dedupeKey must not create two rows');

    // Multi-display placement picks non-presentation display & never claims capture exclusion
    const bounds = pws.resolvePrivateWorkspaceBounds([
        { id: 'd1', isPrimary: true, workArea: { left: 0, top: 0, width: 1920, height: 1040 } },
        { id: 'd2', isPrimary: false, workArea: { left: 1920, top: 0, width: 1440, height: 900 } },
    ], 'd1');
    assert.equal(bounds.displayId, 'd2');
    assert.ok(bounds.left >= 1920 && bounds.left + bounds.width <= 3360);

    const report = pws.buildIsolationReport({ privateWindowState: { windowId: 50 }, notesCount: 1, privacyPaused: true });
    assert.equal(report.captureExclusionVerified, false);
    assert.equal(report.notesExcludedFromAiPayloads, true);
    assert.equal(report.aiRequestsBlocked, true);
});

test('content scripts are strictly blocked from Private Workspace IPC and Privacy Settings changes', async () => {
    const h = createHarness();
    // Extension popup and Private Workspace window (which has sender.tab!) are allowed
    const created = await h.send({ action: 'privateWorkspace:open' }, h.popupSender);
    assert.equal(created.ok, true);
    assert.equal(created.reused, false);
    assert.equal(h.createdWindows.length, 1);

    // Reopening focuses existing window rather than spawning duplicates
    const reused = await h.send({ action: 'privateWorkspace:open' }, h.popupSender);
    assert.equal(reused.ok, true);
    assert.equal(reused.reused, true);
    assert.equal(h.createdWindows.length, 1);

    // Private Workspace window (has sender.tab with chrome-extension:// URL) can save notes & settings
    const savedNote = await h.send({
        action: 'privateWorkspace:saveNote',
        note: { title: 'Personal Prep', body: 'This is a long private note that must never leak to any webpage or AI.' },
    }, h.pwsWindowSender);
    assert.equal(savedNote.ok, true);
    assert.equal(savedNote.notes.length, 1);

    const privUpd = await h.send({ action: 'privacy:updateSettings', settings: { redactEmails: true } }, h.pwsWindowSender);
    assert.equal(privUpd.ok, true);

    // Shared webpage content script MUST receive 403 on every privateWorkspace:* route and privacy:updateSettings
    for (const action of ['privateWorkspace:getState', 'privateWorkspace:saveNote', 'privateWorkspace:deleteNote', 'privateWorkspace:clearNotes', 'privateWorkspace:saveConfig', 'privateWorkspace:open', 'privateWorkspace:recoverTask']) {
        const res = await h.send({ action }, h.contentSender);
        assert.equal(res.ok, false, `Expected ${action} blocked for content script`);
        assert.equal(res.status, 403);
    }
    const blockedSettings = await h.send({ action: 'privacy:updateSettings', settings: { redactApiKeys: false } }, h.contentSender);
    assert.equal(blockedSettings.ok, false);
    assert.equal(blockedSettings.status, 403);
});

test('outbound AI requests prevent duplicate concurrent sends and block private note / token leakage', async () => {
    let releaseFetch;
    const h = createHarness(
        {
            assistantBackendUrl: 'https://api.example.com',
            assistantBackendToken: 'backend-secret-token-xyz',
            assistantPrivateNotes: [{ id: 'note-1', title: 'Private', body: 'CONFIDENTIAL_PRESENTATION_SCRIPT_987654321', tags: [], createdAt: 1, updatedAt: 1 }],
        },
        () => new Promise(resolve => {
            releaseFetch = () => resolve({ ok: true, status: 200, text: async () => JSON.stringify({ results: '[]' }) });
        }),
    );

    // Private note leak blocked before fetch
    const leakNote = await h.send({ action: 'apiRequest', path: '/ask', method: 'POST', body: { question: 'CONFIDENTIAL_PRESENTATION_SCRIPT_987654321' } }, h.contentSender);
    assert.match(leakNote.error, /Private Workspace note/i);
    assert.equal(h.fetchCalls.length, 0);

    // Configured API token leak blocked before fetch
    const leakToken = await h.send({ action: 'apiRequest', path: '/solve', method: 'POST', body: { text: 'token value is backend-secret-token-xyz' } }, h.contentSender);
    assert.match(leakToken.error, /API token/i);
    assert.equal(h.fetchCalls.length, 0);

    // Duplicate concurrent identical AI request rejected with HTTP 409
    const p1 = h.send({ action: 'apiRequest', path: '/solve', method: 'POST', body: { text: 'What is 2+2?' } }, h.contentSender);
    await new Promise(r => setTimeout(r, 15));
    const p2 = await h.send({ action: 'apiRequest', path: '/solve', method: 'POST', body: { text: 'What is 2+2?' } }, h.contentSender);
    assert.equal(p2.ok, false);
    assert.equal(p2.status, 409);
    assert.equal(h.fetchCalls.length, 1);

    releaseFetch();
    assert.equal((await p1).ok, true);
});

test('Share-Safe pause records interrupted tasks, preserves private notes on temp cleanup, and prevents duplicate recovery', async () => {
    let abortObserved = false;
    let started;
    const startedP = new Promise(r => { started = r; });

    const h = createHarness(
        {
            assistantBackendToken: 'keep-token-123456',
            assistantPrivateNotes: [{ id: 'note-keep', title: 'Keep me', body: 'This private note survives Share-Safe cleanup.', tags: [], createdAt: 1, updatedAt: 1 }],
            assistantAskMemory: { thread: [], rememberedContext: { screenshotDataUrl: 'data:image/png;base64,TEMP' } },
        },
        (_url, opts) => new Promise((_res, rej) => {
            started();
            opts.signal.addEventListener('abort', () => {
                abortObserved = true;
                rej(new DOMException('Share-Safe', 'AbortError'));
            }, { once: true });
        }),
    );

    const inflight = h.send({ action: 'apiRequest', path: '/solve', method: 'POST', body: { text: 'Active query' } }, h.contentSender);
    await startedP;

    await h.send({ action: 'privacy:shareSessionStarted', shareSessionSource: 'media-stream', sessionId: 's-1' }, h.pwsWindowSender);
    assert.equal(abortObserved, true);
    await inflight;

    // Private notes preserved, temp sensitive cache removed
    assert.equal(h.localStore.assistantPrivateNotes.length, 1);
    assert.equal(h.localStore.assistantBackendToken, 'keep-token-123456');
    assert.equal('assistantAskMemory' in h.localStore, false);

    const pausedState = await h.send({ action: 'privateWorkspace:getState' }, h.pwsWindowSender);
    assert.ok(pausedState.interruptedTasks.length >= 1);
    const aiTask = pausedState.interruptedTasks.find(t => t.kind === 'ai-request');
    assert.ok(aiTask, 'Expected interrupted ai-request metadata entry');
    assert.equal(aiTask.path, '/solve');
    assert.doesNotMatch(JSON.stringify(aiTask), /Active query|TEMP|keep-token-123456/, 'Ledger must never store prompts, screenshots, or tokens');

    // Cannot recover while Share-Safe is still locked
    const blockedRec = await h.send({ action: 'privateWorkspace:recoverTask', taskId: aiTask.id }, h.pwsWindowSender);
    assert.equal(blockedRec.ok, false);
    assert.equal(blockedRec.status, 423);

    // End sharing -> stays locked -> explicit restore -> recover once -> duplicate recovery rejected!
    await h.send({ action: 'privacy:shareSessionEnded', shareSessionSource: 'media-stream' }, h.pwsWindowSender);
    assert.equal((await h.send({ action: 'privateWorkspace:getState' }, h.pwsWindowSender)).privacyState.phase, 'WAITING_FOR_USER_AUTH');

    await h.send({ action: 'privacy:restore', authorized: true }, h.pwsWindowSender);
    const rec1 = await h.send({ action: 'privateWorkspace:recoverTask', taskId: aiTask.id }, h.pwsWindowSender);
    assert.equal(rec1.ok, true);
    assert.equal(h.updatedTabs.length, 1);
    assert.equal(h.updatedTabs[0].id, 10);
    assert.equal(h.fetchCalls.length, 1, 'Recovery must NOT auto-resend duplicate AI request');

    const rec2 = await h.send({ action: 'privateWorkspace:recoverTask', taskId: aiTask.id }, h.pwsWindowSender);
    assert.equal(rec2.ok, false);
    assert.equal(rec2.status, 409, 'Duplicate recovery must be rejected');
});
