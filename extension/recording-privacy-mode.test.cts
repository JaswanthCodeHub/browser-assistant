const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const extDir = __dirname;
const privacySrc = fs.readFileSync(path.join(extDir, 'privacy-core.js'), 'utf8');
const privateWsSrc = fs.readFileSync(path.join(extDir, 'private-workspace-core.js'), 'utf8');
const editorBridgeSrc = fs.readFileSync(path.join(extDir, 'editor-bridge.js'), 'utf8');
const detachedBgSrc = fs.readFileSync(path.join(extDir, 'detached-panel-background.js'), 'utf8');
const backgroundSrc = fs.readFileSync(path.join(extDir, 'background.js'), 'utf8');

function loadPrivacyCore() {
    const ctx = vm.createContext({ URL, Date, Set, Map, console, setTimeout, clearTimeout, globalThis: undefined });
    ctx.globalThis = ctx;
    vm.runInContext(privacySrc, ctx);
    return ctx.BrowserAssistantPrivacy;
}

function createHarness(initialLocal = {}, initialSession = {}, customFetch = null) {
    const localStore = { ...initialLocal };
    const sessionStore = { ...initialSession };
    let messageListener = null;
    const sentTabMessages = [];
    const removedTabIds = [];
    const removedWindowIds = [];
    const fetchCalls = [];
    const storageListeners = [];
    const badgeState = { text: '', color: '', title: '' };

    const openTabs = [
        { id: 101, url: 'https://example.com/demo', active: true, title: 'Demo Page' },
        { id: 202, url: 'chrome-extension://test-ext-id/history.html', active: false, title: 'History' },
        { id: 203, url: 'chrome-extension://test-ext-id/private-workspace.html', active: false, title: 'Private Workspace' },
    ];

    const makeStorage = (store, area) => ({
        async get(keys) {
            if (!keys) return { ...store };
            if (typeof keys === 'string') return keys in store ? { [keys]: store[keys] } : {};
            if (Array.isArray(keys)) {
                const out = {};
                for (const k of keys) if (k in store) out[k] = store[k];
                return out;
            }
            return { ...keys, ...store };
        },
        async set(obj) {
            const changes = {};
            for (const [k, v] of Object.entries(obj)) {
                changes[k] = { oldValue: store[k], newValue: v };
                store[k] = v;
            }
            for (const fn of storageListeners) fn(changes, area);
        },
        async remove(keys) {
            const arr = Array.isArray(keys) ? keys : [keys];
            const changes = {};
            for (const k of arr) {
                if (k in store) {
                    changes[k] = { oldValue: store[k], newValue: undefined };
                    delete store[k];
                }
            }
            if (Object.keys(changes).length) for (const fn of storageListeners) fn(changes, area);
        },
        onChanged: { addListener(fn) { storageListeners.push(fn); } },
    });

    const chrome = {
        runtime: {
            id: 'test-ext-id',
            getURL: (p = '') => `chrome-extension://test-ext-id/${String(p).replace(/^\/+/, '')}`,
            getManifest: () => ({ version: '3.5.0' }),
            onMessage: { addListener(fn) { messageListener = fn; } },
            onInstalled: { addListener() {} },
            onStartup: { addListener() {} },
            sendMessage: async () => ({ ok: true }),
            lastError: null,
        },
        storage: {
            local: makeStorage(localStore, 'local'),
            session: { ...makeStorage(sessionStore, 'session'), setAccessLevel: async () => {} },
            onChanged: { addListener(fn) { storageListeners.push(fn); } },
        },
        tabs: {
            query: async () => openTabs.filter(t => !removedTabIds.includes(t.id)),
            remove: async id => { removedTabIds.push(id); },
            sendMessage: async (tabId, msg) => {
                sentTabMessages.push({ tabId, msg });
                return { ok: true, stoppedAutomation: tabId === 101 && msg.action === 'privacy:enforceStop' ? 1 : 0 };
            },
            get: async id => openTabs.find(t => t.id === id) || { id, url: 'https://example.com/demo', active: true, title: 'Demo Page' },
            onUpdated: { addListener() {} },
            onRemoved: { addListener() {} },
            onActivated: { addListener() {} },
        },
        windows: {
            getAll: async () => [],
            remove: async id => { removedWindowIds.push(id); },
            onRemoved: { addListener() {} },
        },
        commands: { onCommand: { addListener() {} } },
        alarms: {
            create: () => {},
            clear: async () => true,
            get: async () => null,
            onAlarm: { addListener() {} },
        },
        action: {
            setBadgeText: async ({ text }) => { badgeState.text = text; },
            setBadgeBackgroundColor: async ({ color }) => { badgeState.color = color; },
            setTitle: async ({ title }) => { badgeState.title = title; },
        },
        scripting: { executeScript: async () => [{ result: { ok: true } }] },
        system: { display: { getInfo: async () => [], onDisplayChanged: { addListener() {} } } },
    };

    const fetchImpl = async (url, init = {}) => {
        fetchCalls.push({ url: String(url), init });
        if (customFetch) return customFetch(String(url), init);
        return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            text: async () => JSON.stringify({ status: 'ok', version: '3.5.0', answer: 'ok' }),
            json: async () => ({ status: 'ok', version: '3.5.0', answer: 'ok' }),
        };
    };

    const ctx = vm.createContext({
        chrome,
        fetch: fetchImpl,
        URL,
        Date,
        Set,
        Map,
        console,
        setTimeout,
        clearTimeout,
        AbortController,
        AbortSignal,
        crypto: { randomUUID: () => `rec-${Math.random().toString(16).slice(2, 10)}` },
        importScripts: (...files) => {
            for (const file of files) {
                if (file === 'privacy-core.js') vm.runInContext(privacySrc, ctx);
                if (file === 'private-workspace-core.js') vm.runInContext(privateWsSrc, ctx);
                if (file === 'editor-bridge.js') vm.runInContext(editorBridgeSrc, ctx);
                if (file === 'detached-panel-background.js') vm.runInContext(detachedBgSrc, ctx);
            }
        },
        globalThis: undefined,
    });
    ctx.globalThis = ctx;
    vm.runInContext(editorBridgeSrc, ctx);
    vm.runInContext(backgroundSrc, ctx);

    const extSender = (page = 'popup.html') => ({ id: 'test-ext-id', url: `chrome-extension://test-ext-id/${page}` });
    const tabSender = () => ({ id: 'test-ext-id', url: 'https://example.com/demo', tab: { id: 101, url: 'https://example.com/demo' } });

    const send = (msg, sender = extSender()) => new Promise(resolve => {
        messageListener(msg, sender, res => resolve(res));
    });

    return { localStore, sessionStore, sentTabMessages, removedTabIds, removedWindowIds, fetchCalls, badgeState, send, extSender, tabSender };
}

test('Recording Privacy Mode activates full shutdown, cancels in-flight AI, closes UI/auxiliary windows, and clears temp data', async () => {
    let aborted = false;
    const h = createHarness(
        {
            assistantAskMemory: { turns: ['sensitive prompt'] },
            assistantLastGeneratedCode: 'secret code',
            assistantBackendSolutionsByKey: { q1: 'ans' },
            assistantRememberedBackendQuestions: { q1: 'text' },
            assistantBackendUrl: 'http://127.0.0.1:8000',
            assistantBackendToken: 'keep-pref-token',
            assistantPrivateNotes: [{ id: 'n1', title: 'Keep Note', body: 'Keep me intact', tags: [], createdAt: 1, updatedAt: 1 }],
        },
        {
            assistantDetachedPanel: { windowId: 77, targetTabId: 101, token: 'tok' },
            assistantPrivateWorkspaceWindow: { windowId: 88, openedAt: 100, lastDisplayId: 'd1', captureExclusionVerified: false },
        },
        async (url, init) => {
            if (url.endsWith('/ask')) {
                await new Promise((resolve, reject) => {
                    const t = setTimeout(resolve, 250);
                    init.signal?.addEventListener('abort', () => {
                        aborted = true;
                        clearTimeout(t);
                        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
                    }, { once: true });
                });
            }
            return {
                ok: true,
                status: 200,
                headers: { get: () => 'application/json' },
                text: async () => JSON.stringify({ status: 'ok', version: '3.5.0' }),
                json: async () => ({ status: 'ok', version: '3.5.0' }),
            };
        },
    );

    // Kick off in-flight AI request before recording starts
    const inFlight = h.send({ action: 'apiRequest', path: '/ask', method: 'POST', body: { question: 'long running' } }, h.tabSender());
    await new Promise(r => setTimeout(r, 20));

    // Reject untrusted content-script start attempt
    const denied = await h.send({ action: 'recording:start' }, h.tabSender());
    assert.equal(denied.ok, false);
    assert.equal(denied.status, 403);

    // Start Recording Privacy Mode
    const started = await h.send({ action: 'recording:start', reason: 'Demo recording started', shareSessionSource: 'manual' });
    assert.equal(started.ok, true);
    assert.equal(started.state.phase, 'WAITING_FOR_USER_AUTH');
    assert.equal(started.state.mode, 'recording');
    assert.equal(started.state.recordingPrivacyActive, true);
    assert.equal(started.state.recordingSessionActive, true);
    assert.equal(started.state.aiPaused, true);
    assert.equal(h.badgeState.text, 'REC');

    // In-flight AI request was genuinely aborted
    const cancelledRes = await inFlight;
    assert.equal(aborted, true);
    assert.match(String(cancelledRes.error || ''), /cancelled|Privacy/i);

    // Sidebar enforceStop + tab temp-data cleanup sent to web tab
    assert.ok(h.sentTabMessages.some(m => m.tabId === 101 && m.msg.action === 'privacy:enforceStop' && m.msg.closeSidebar === true));
    assert.ok(h.sentTabMessages.some(m => m.tabId === 101 && m.msg.action === 'privacy:clearTabTempData'));

    // Detached panel (77), Private Workspace window (88), and auxiliary extension tabs (202, 203) closed — user tab 101 NOT closed
    assert.ok(h.removedWindowIds.includes(77));
    assert.ok(h.removedWindowIds.includes(88));
    assert.ok(h.removedTabIds.includes(202));
    assert.ok(h.removedTabIds.includes(203));
    assert.equal(h.removedTabIds.includes(101), false);
    assert.ok(started.state.closedWindowsCount >= 4);

    // Temp caches wiped; user preferences & Private Notes preserved
    assert.equal(h.localStore.assistantAskMemory, undefined);
    assert.equal(h.localStore.assistantLastGeneratedCode, undefined);
    assert.equal(h.localStore.assistantBackendSolutionsByKey, undefined);
    assert.equal(h.localStore.assistantRememberedBackendQuestions, undefined);
    assert.equal(h.localStore.assistantBackendToken, 'keep-pref-token');
    assert.equal(h.localStore.assistantPrivateNotes.length, 1);

    // Subsequent AI request blocked locally with 423 recording_privacy_mode_active
    const blocked = await h.send({ action: 'apiRequest', path: '/ask', method: 'POST', body: { question: 'blocked?' } }, h.tabSender());
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 423);
    assert.equal(blocked.data.detail.code, 'recording_privacy_mode_active');
});

test('Recording Privacy Mode stop stays locked, requires explicit confirmed restore, and verifies backend /health on restore', async () => {
    const h = createHarness();
    await h.send({ action: 'recording:start', shareSessionSource: 'manual' });

    // Stop Recording Privacy Mode keeps AI paused & marks recordingSessionActive=false (REC·S)
    const stopped = await h.send({ action: 'recording:stop', shareSessionSource: 'manual' });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.state.phase, 'WAITING_FOR_USER_AUTH');
    assert.equal(stopped.state.recordingSessionActive, false);
    assert.equal(stopped.state.awaitingRestoreAfterShare, true);
    assert.equal(h.badgeState.text, 'REC·S');

    // Unconfirmed restore rejected with 403
    const unconfirmed = await h.send({ action: 'recording:restore', authorized: true, confirmed: false });
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.status, 403);

    // Confirmed restore probes backend /health, syncs status, restores UI, returns to NORMAL
    const restored = await h.send({ action: 'recording:restore', authorized: true, confirmed: true });
    assert.equal(restored.ok, true);
    assert.equal(restored.state.phase, 'NORMAL');
    assert.equal(restored.state.recordingPrivacyActive, false);
    assert.equal(restored.state.aiPaused, false);
    assert.equal(restored.backendHealth.ok, true);
    assert.equal(restored.backendHealth.status, 'connected');
    assert.equal(restored.backendHealth.version, '3.5.0');
    assert.equal(restored.state.lastBackendHealthCheck.status, 'connected');
    assert.ok(h.sentTabMessages.some(m => m.tabId === 101 && m.msg.action === 'privacy:stateChanged' && m.msg.restoreUi === true));

    // Offline backend during restore is reported honestly (still restores UI without throwing)
    const hOff = createHarness({}, {}, async () => { throw new Error('ECONNREFUSED'); });
    await hOff.send({ action: 'recording:start' });
    const restoredOff = await hOff.send({ action: 'recording:restore', authorized: true, confirmed: true });
    assert.equal(restoredOff.ok, true);
    assert.equal(restoredOff.state.phase, 'NORMAL');
    assert.equal(restoredOff.backendHealth.ok, false);
    assert.equal(restoredOff.backendHealth.status, 'offline');
});

test('Recording Privacy Mode survives browser restart fail-closed and preserves Privacy / Collaborative regressions', () => {
    const api = loadPrivacyCore();
    const restarted = api.sanitizeState({
        phase: 'CLEARING_DATA',
        mode: 'recording',
        recordingPrivacyActive: true,
        recordingSessionActive: true,
        recordingSource: 'media-stream',
        aiPaused: true,
        closedWindowsCount: 3,
    }, { recoverRestart: true });
    assert.equal(restarted.phase, 'WAITING_FOR_USER_AUTH');
    assert.equal(restarted.mode, 'recording');
    assert.equal(restarted.recordingPrivacyActive, true);
    assert.equal(restarted.recordingSessionActive, false);
    assert.equal(restarted.awaitingRestoreAfterShare, true);
    assert.equal(restarted.aiPaused, true);
    assert.equal(api.isRecordingPrivacy(restarted), true);
    assert.equal(api.formatPrivacyStatusLabel(restarted), 'Recording Privacy Mode');

    // Collaborative Mode stays completely separate from Recording Privacy Mode
    const collab = api.transitionState(api.defaultState(), 'COLLABORATIVE_ACTIVE', { authorized: true });
    assert.equal(collab.ok, true);
    assert.equal(api.isRecordingPrivacy(collab.state), false);
    assert.equal(api.isPaused(collab.state), false);

    // Capabilities honestly disclose manual detection requirement for external recorders
    const caps = api.getShareCapabilities();
    assert.ok(caps.items.some(i => i.id === 'recording-privacy' && i.supported === false && i.mode === 'manual'));
});
