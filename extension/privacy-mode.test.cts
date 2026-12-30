const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const extDir = __dirname;
const privacySrc = fs.readFileSync(path.join(extDir, 'privacy-core.js'), 'utf8');
const backgroundSrc = fs.readFileSync(path.join(extDir, 'background.js'), 'utf8');

function loadPrivacyCore() {
    const ctx = vm.createContext({
        URL,
        Date,
        Set,
        Map,
        console,
        setTimeout,
        clearTimeout,
        globalThis: undefined,
    });
    ctx.globalThis = ctx;
    vm.runInContext(privacySrc, ctx);
    return ctx.BrowserAssistantPrivacy;
}

function createBackgroundHarness(initialLocal = {}, initialSession = {}, customFetch = null) {
    const localStore = { ...initialLocal };
    const sessionStore = { ...initialSession };
    let messageListener = null;
    let commandListener = null;
    let alarmListener = null;
    const sentTabMessages = [];
    const removedWindows = [];
    const badgeState = { text: '', color: '', title: '' };
    const fetchCalls = [];
    const storageListeners = [];
    const detachedSession = initialSession.assistantDetachedPanel || null;

    const makeStorage = (store) => ({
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
            for (const fn of storageListeners) fn(changes, 'local');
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
            for (const fn of storageListeners) fn(changes, 'local');
        },
        onChanged: {
            addListener(fn) { storageListeners.push(fn); },
            removeListener(fn) {
                const i = storageListeners.indexOf(fn);
                if (i >= 0) storageListeners.splice(i, 1);
            },
        },
    });

    let captureCallback = null;
    const chrome = {
        runtime: {
            id: 'test-ext-id',
            lastError: null,
            getURL: p => `chrome-extension://test-ext-id/${p}`,
            getManifest: () => ({ version: '3.2.0', content_scripts: [] }),
            onInstalled: { addListener() {} },
            onStartup: { addListener() {} },
            onMessage: { addListener(fn) { messageListener = fn; } },
            sendMessage: async () => ({ ok: true }),
            getPlatformInfo: cb => cb?.({ os: 'win' }),
        },
        storage: {
            local: makeStorage(localStore),
            session: makeStorage(sessionStore),
        },
        alarms: {
            create() {},
            onAlarm: { addListener(fn) { alarmListener = fn; } },
        },
        commands: {
            onCommand: { addListener(fn) { commandListener = fn; } },
        },
        action: {
            setBadgeText: async ({ text }) => { badgeState.text = text; },
            setBadgeBackgroundColor: async ({ color }) => { badgeState.color = color; },
            setTitle: async ({ title }) => { badgeState.title = title; },
        },
        tabs: {
            query: async () => [{ id: 101, windowId: 1, active: true, url: 'https://example.test/quiz' }],
            get: async id => ({ id, windowId: 1, active: true, url: 'https://example.test/quiz' }),
            sendMessage: async (tabId, msg) => {
                sentTabMessages.push({ tabId, msg });
                if (msg.action === 'privacy:enforceStop') return { ok: true, cancelledTasks: 1 };
                return { ok: true };
            },
            captureVisibleTab: (_winId, _opts, cb) => {
                if (captureCallback) captureCallback(cb);
                else cb('data:image/png;base64,FAKEIMG');
            },
        },
        windows: {
            onRemoved: { addListener() {} },
            onFocusChanged: { addListener() {} },
            remove: async id => { removedWindows.push(id); },
        },
    };

    const ctx = vm.createContext({
        chrome,
        URL,
        Date,
        Set,
        Map,
        DOMException,
        AbortController,
        AbortSignal,
        crypto: { randomUUID: () => '11111111-2222-3333-4444-555555555555' },
        console: { log() {}, warn() {}, error() {}, info() {} },
        setTimeout,
        clearTimeout,
        setInterval: () => 1,
        clearInterval() {},
        importScripts(...files) {
            for (const f of files) {
                if (f === 'privacy-core.js') vm.runInContext(privacySrc, ctx);
            }
        },
        detachedPanelSession: async () => sessionStore.assistantDetachedPanel,
        DETACHED_PANEL_KEY: 'assistantDetachedPanel',
        DETACHED_PANEL_MODE: 'assistantPanelMode',
        releasePanelTab: async () => {},
        fetch: async (url, options) => {
            fetchCalls.push({ url, options });
            if (customFetch) return customFetch(url, options);
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({ status: 'ok', results: '[]' }),
            };
        },
        globalThis: undefined,
    });
    ctx.globalThis = ctx;
    vm.runInContext(backgroundSrc, ctx);
    void detachedSession;

    const send = (request, sender = { id: 'test-ext-id', url: 'chrome-extension://test-ext-id/popup.html' }) =>
        new Promise(resolve => {
            const ret = messageListener(request, sender, resolve);
            if (ret === false) return;
        });

    const tabSender = { id: 'test-ext-id', url: 'https://example.test/quiz', tab: { id: 101, windowId: 1, url: 'https://example.test/quiz' }, frameId: 0 };
    const historySender = { id: 'test-ext-id', url: 'chrome-extension://test-ext-id/history.html' };

    return {
        ctx, localStore, sessionStore, sentTabMessages, removedWindows, badgeState, fetchCalls,
        send, tabSender, historySender,
        triggerCommand: cmd => commandListener(cmd),
        triggerAlarm: name => alarmListener({ name }),
        setCaptureInterceptor: fn => { captureCallback = fn; },
    };
}

test('privacy state machine enforces ordered transitions, explicit restore auth, revision guard, and restart fail-closed', () => {
    const p = loadPrivacyCore();
    let state = p.defaultState();
    assert.equal(state.phase, 'NORMAL');
    assert.equal(p.isPaused(state), false);

    // Reject illegal direct jump NORMAL -> WAITING_FOR_USER_AUTH
    assert.equal(p.transitionState(state, 'WAITING_FOR_USER_AUTH').ok, false);

    // Walk full valid activation chain
    for (const nextPhase of ['PRIVACY_ACTIVATED', 'STOPPING_AI', 'CANCELLING_AUTOMATION', 'CLEARING_DATA', 'WAITING_FOR_USER_AUTH']) {
        const res = p.transitionState(state, nextPhase, { reason: `step:${nextPhase}` });
        assert.equal(res.ok, true, `Expected ${nextPhase} transition to succeed`);
        state = res.state;
        assert.equal(p.isPaused(state), true);
    }

    // Stale revision must be rejected
    assert.equal(p.transitionState(state, 'RESTORING_NORMAL', { authorized: true, expectedRevision: state.revision - 1 }).ok, false);

    // Restore without explicit user authorization must be rejected
    assert.equal(p.transitionState(state, 'RESTORING_NORMAL', { authorized: false }).ok, false);
    assert.equal(p.transitionState(state, 'NORMAL', { authorized: true }).ok, false, 'Cannot skip RESTORING_NORMAL');

    // Crash mid-transition recovers fail-closed into WAITING_FOR_USER_AUTH
    const crashed = { ...p.defaultState(), phase: 'CLEARING_DATA', mode: 'share-safe', shareSessionActive: true, aiPaused: true, revision: 7 };
    const recovered = p.sanitizeState(crashed, { recoverRestart: true });
    assert.equal(recovered.phase, 'WAITING_FOR_USER_AUTH');
    assert.equal(recovered.aiPaused, true);
    assert.equal(recovered.shareSessionActive, false);
    assert.equal(recovered.awaitingRestoreAfterShare, true);

    // Authorized restore completes cleanly
    const r1 = p.transitionState(state, 'RESTORING_NORMAL', { authorized: true, reason: 'user click' });
    assert.equal(r1.ok, true);
    const r2 = p.transitionState(r1.state, 'NORMAL', { authorized: true, reason: 'done' });
    assert.equal(r2.ok, true);
    assert.equal(p.isPaused(r2.state), false);
    assert.equal(r2.state.interruptedTasksCount, 0);
});

test('sensitive data redaction masks API keys, passwords, emails, phones, and URL secrets without breaking prose', () => {
    const p = loadPrivacyCore();
    const groqFake = 'gsk_' + '1234567890abcdefghijklmnop';
    const openaiFake = 'sk-proj-' + '1234567890abcdef12345';
    const googleFake = 'AIzaSyA' + '123456789012345678901234';
    const ghFake = 'ghp_' + '123456789012345678901234567890';
    const awsFake = 'AKIA' + 'IOSFODNN7EXAMPLE';
    const raw = [
        `Groq key ${groqFake}`,
        `OpenAI ${openaiFake}`,
        `Google ${googleFake}`,
        `GitHub ${ghFake}`,
        `AWS ${awsFake}`,
        'password="superSecretPassword123"',
        'Email alice.smith@company.example and phone (415) 555-0199 or +91 98765 43210',
        'Question: What is the best password hashing algorithm?',
    ].join('\n');

    const { text, counts } = p.redactSensitiveText(raw);
    assert.doesNotMatch(text, /1234567890|IOSFODNN7EXAMPLE|superSecretPassword123|alice\.smith@company\.example|555-0199|98765 43210/);
    assert.match(text, /\[REDACTED_API_KEY\]/);
    assert.match(text, /\[REDACTED_PASSWORD\]/);
    assert.match(text, /\[REDACTED_EMAIL\]/);
    assert.match(text, /\[REDACTED_PHONE\]/);
    assert.match(text, /best password hashing algorithm\?/, 'Ordinary CS prose must stay intact');
    assert.ok(counts.apiKeys >= 5 && counts.passwords >= 1 && counts.emails >= 1 && counts.phones >= 2);

    const payloadRes = p.redactPayloadForAi('/ask', {
        question: 'Check token=abcdef1234567890 for bob@example.org',
        url: 'https://portal.example/page?token=SECRET&page=2#access_token=XYZ',
        image: 'data:image/png;base64,gsk_keep_image_bytes_untouched_12345678',
    });
    assert.doesNotMatch(payloadRes.sanitizedBody.question, /abcdef1234567890|bob@example\.org/);
    assert.doesNotMatch(payloadRes.sanitizedBody.url, /SECRET|XYZ/);
    assert.equal(payloadRes.sanitizedBody.image, 'data:image/png;base64,gsk_keep_image_bytes_untouched_12345678');
});

test('configurable shortcut parser validates safe chords and rejects bare or reserved combinations', () => {
    const p = loadPrivacyCore();
    assert.equal(p.parseShortcut('alt+shift+p').canonical, 'Alt+Shift+P');
    assert.equal(p.parseShortcut('ctrl+alt+k').canonical, 'Ctrl+Alt+K');
    assert.equal(p.parseShortcut('p'), null, 'Bare letter must be rejected');
    assert.equal(p.parseShortcut('Ctrl+W'), null, 'Reserved browser close shortcut must be rejected');
    assert.equal(p.parseShortcut('Ctrl+Shift+O'), null, 'Existing panel shortcut must be rejected');

    assert.equal(p.matchesShortcut({ altKey: true, shiftKey: true, ctrlKey: false, metaKey: false, code: 'KeyP', key: 'P' }, 'Alt+Shift+P'), true);
    assert.equal(p.matchesShortcut({ altKey: true, shiftKey: true, ctrlKey: false, metaKey: false, code: 'KeyP', key: 'P', repeat: true }, 'Alt+Shift+P'), false);
    assert.equal(p.formatShortcutFromEvent({ altKey: true, shiftKey: true, ctrlKey: false, metaKey: false, code: 'KeyL', key: 'L' }), 'Alt+Shift+L');
});

test('background Privacy Mode cancels in-flight AI request without retry, clears temp data, preserves preferences, and blocks API/capture/editor', async () => {
    let abortObserved = false;
    let firstFetchStarted;
    const startedPromise = new Promise(r => { firstFetchStarted = r; });

    const h = createBackgroundHarness(
        {
            assistantBackendUrl: 'https://api.example.com',
            assistantBackendToken: 'secret-token',
            assistantAgenticToken: 'agent-token',
            assistantAskMemory: { thread: [{ role: 'user', content: 'sensitive' }], rememberedContext: { screenshotDataUrl: 'data:image/png;base64,SECRET' } },
            assistantLastGeneratedCode: { code: 'private solution' },
            assistantBackendSolutionsByKey: { k1: { code: 'private' } },
            assistantRememberedBackendQuestions: { latest: { text: 'private' } },
            assistantPrivacySettings: { shortcut: 'Alt+Shift+L', redactEmails: true },
        },
        {
            assistantDetachedPanel: { windowId: 77, targetTabId: 101, token: 'tok-1' },
        },
        (url, options) => new Promise((_resolve, reject) => {
            if (url.endsWith('/solve')) {
                firstFetchStarted();
                options.signal.addEventListener('abort', () => {
                    abortObserved = true;
                    reject(new DOMException('Privacy Mode activated', 'AbortError'));
                }, { once: true });
                return;
            }
            reject(new Error('unexpected fetch'));
        }),
    );

    // Launch an in-flight /solve request (must be aborted, NOT retried!)
    const inflightPromise = h.send({ action: 'apiRequest', path: '/solve', method: 'POST', body: { text: 'hello' } }, h.tabSender);
    await startedPromise;

    const activated = await h.send({ action: 'privacy:activate', mode: 'privacy', reason: 'Unit test' });
    assert.equal(activated.ok, true);
    assert.equal(activated.state.phase, 'WAITING_FOR_USER_AUTH');
    assert.equal(activated.state.aiPaused, true);
    assert.equal(abortObserved, true, 'In-flight fetch signal must abort immediately');

    const inflightRes = await inflightPromise;
    assert.match(inflightRes.error, /Privacy Mode/i);
    assert.equal(h.fetchCalls.length, 1, 'Aborted request must NOT trigger automatic 600ms retry');

    // Detached panel closed and tab enforcement broadcast
    assert.deepEqual(h.removedWindows, [77]);
    assert.ok(h.sentTabMessages.some(m => m.msg.action === 'privacy:enforceStop' && m.msg.closeSidebar === true));
    assert.equal(h.badgeState.text, 'PRV');

    // Temp sensitive data cleared, preferences preserved!
    assert.equal('assistantAskMemory' in h.localStore, false);
    assert.equal('assistantLastGeneratedCode' in h.localStore, false);
    assert.equal('assistantBackendSolutionsByKey' in h.localStore, false);
    assert.equal('assistantRememberedBackendQuestions' in h.localStore, false);
    assert.equal(h.localStore.assistantBackendUrl, 'https://api.example.com');
    assert.equal(h.localStore.assistantBackendToken, 'secret-token');
    assert.equal(h.localStore.assistantAgenticToken, 'agent-token');
    assert.equal(h.localStore.assistantPrivacySettings.shortcut, 'Alt+Shift+L');

    // All AI, screenshot, editor, automation, and agentic calls blocked while paused
    assert.equal((await h.send({ action: 'apiRequest', path: '/ask', method: 'POST', body: { question: 'hi' } }, h.tabSender)).status, 423);
    assert.match((await h.send({ action: 'captureVisibleTab', url: 'https://example.test/quiz' }, h.tabSender)).error, /Privacy Mode/i);
    assert.match((await h.send({ action: 'codingEditor', operation: 'read', selector: '.monaco-editor' }, h.tabSender)).error, /Privacy Mode/i);
    assert.match((await h.send({ action: 'pasteEditorCode', code: 'x=1' }, h.tabSender)).error, /Privacy Mode/i);
    assert.match((await h.send({ action: 'mcqSnippets' }, h.tabSender)).error, /Privacy Mode/i);
    assert.match((await h.send({ action: 'orderingDrag' }, h.tabSender)).error, /Privacy Mode/i);
    assert.equal((await h.send({ action: 'agent:api', path: '/agent/plan', method: 'POST', body: {} }, h.tabSender)).status, 423);
    assert.equal(h.fetchCalls.length, 1, 'Zero additional fetches while paused');

    // Explicit restore rejected without authorization flag
    const denied = await h.send({ action: 'privacy:restore', authorized: false });
    assert.equal(denied.ok, false);
    assert.equal(denied.status, 403);

    // Explicit restore succeeds and returns to NORMAL without restarting cancelled requests
    const restored = await h.send({ action: 'privacy:restore', authorized: true });
    assert.equal(restored.ok, true);
    assert.equal(restored.state.phase, 'NORMAL');
    assert.equal(restored.state.aiPaused, false);
    assert.equal(h.fetchCalls.length, 1, 'Restoring must NOT auto-restart cancelled requests');
});

test('in-flight screenshot capture is discarded if Privacy Mode activates before callback fires', async () => {
    const h = createBackgroundHarness();
    let deferredCb;
    h.setCaptureInterceptor(cb => { deferredCb = cb; });

    const capPromise = h.send({ action: 'captureVisibleTab', url: 'https://example.test/quiz' }, h.tabSender);
    await new Promise(r => setTimeout(r, 10));
    await h.send({ action: 'privacy:activate', mode: 'share-safe', reason: 'Screen share started' });
    deferredCb('data:image/png;base64,SENSITIVE_FRAME');

    const res = await capPromise;
    assert.equal(res.dataUrl, undefined);
    assert.match(res.error, /Privacy Mode/i);
    assert.equal(h.badgeState.text, 'SHS');
});

test('Share-Safe lifecycle stays locked after sharing ends and honors Presentation Workspace opt-in', async () => {
    const h = createBackgroundHarness({
        assistantPrivacySettings: { autoPauseOnPresentationStart: true },
    });

    // Media-stream sharing session starts -> Share-Safe locked
    const started = await h.send({ action: 'privacy:shareSessionStarted', shareSessionSource: 'media-stream', sessionId: 'sess-1' });
    assert.equal(started.state.shareSafeActive, true);
    assert.equal(started.state.shareSessionActive, true);

    // Sharing ends -> MUST remain locked waiting for explicit user restore!
    const ended = await h.send({ action: 'privacy:shareSessionEnded', shareSessionSource: 'media-stream', sessionId: 'sess-1' });
    assert.equal(ended.state.phase, 'WAITING_FOR_USER_AUTH');
    assert.equal(ended.state.aiPaused, true);
    assert.equal(ended.state.shareSessionActive, false);
    assert.equal(ended.state.awaitingRestoreAfterShare, true);

    // Restore explicitly, then verify Presentation Workspace hook
    await h.send({ action: 'privacy:restore', authorized: true });
    await h.ctx.onPresentationWorkspaceSessionChanged('started');
    const afterPwStart = await h.send({ action: 'privacy:getState' });
    assert.equal(afterPwStart.state.shareSafeActive, true);
    assert.equal(afterPwStart.state.shareSessionSource, 'presentation-workspace');

    await h.ctx.onPresentationWorkspaceSessionChanged('stopped');
    const afterPwStop = await h.send({ action: 'privacy:getState' });
    assert.equal(afterPwStop.state.phase, 'WAITING_FOR_USER_AUTH');
    assert.equal(afterPwStop.state.awaitingRestoreAfterShare, true);

    // Honest capabilities never claim universal external-app detection
    const caps = afterPwStop.capabilities;
    const ext = caps.items.find(i => i.id === 'external-apps');
    assert.equal(ext.supported, false);
    assert.equal(ext.mode, 'manual');
    assert.match(caps.limitationNotice, /cannot|do not provide/i);
});

test('global command privacy-share-safe-toggle toggles pause and restore and alarm skips polling while paused', async () => {
    const h = createBackgroundHarness();
    await h.triggerCommand('privacy-share-safe-toggle');
    await new Promise(r => setTimeout(r, 20));
    let st = await h.send({ action: 'privacy:getState' });
    assert.equal(st.state.shareSafeActive, true);

    // Workspace update alarm must not issue any network fetch while paused
    h.triggerAlarm('assistant-workspace-update');
    await new Promise(r => setTimeout(r, 20));
    assert.equal(h.fetchCalls.length, 0);

    // History DELETE from history.html remains allowed for user-controlled deletion
    const delRes = await h.send({ action: 'apiRequest', path: '/history', method: 'DELETE' }, h.historySender);
    assert.equal(delRes.ok, true);
    assert.equal(h.fetchCalls.length, 1);

    await h.triggerCommand('privacy-share-safe-toggle');
    await new Promise(r => setTimeout(r, 20));
    st = await h.send({ action: 'privacy:getState' });
    assert.equal(st.state.phase, 'NORMAL');
});

test('background apiRequest redacts sensitive payloads before fetch even in Normal Mode', async () => {
    const h = createBackgroundHarness();
    await h.send(
        {
            action: 'apiRequest',
            path: '/ask',
            method: 'POST',
            body: {
                question: 'My key is gsk_abcdef1234567890 and email is dev@example.org',
                page_text: 'password=mySecret99 phone=+1-415-555-0123',
            },
        },
        h.tabSender,
    );
    assert.equal(h.fetchCalls.length, 1);
    const sent = h.fetchCalls[0].options.body;
    assert.doesNotMatch(sent, /gsk_abcdef1234567890|dev@example\.org|mySecret99|555-0123/);
    assert.match(sent, /\[REDACTED_API_KEY\]/);
    assert.match(sent, /\[REDACTED_EMAIL\]/);
    assert.match(sent, /\[REDACTED_PASSWORD\]/);
    assert.match(sent, /\[REDACTED_PHONE\]/);
});

test('content.js and UI surfaces wire real privacy controls and zero-polling pause guards', () => {
    const content = fs.readFileSync(path.join(extDir, 'content.js'), 'utf8');
    const popupHtml = fs.readFileSync(path.join(extDir, 'popup.html'), 'utf8');
    const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));

    assert.equal(manifest.commands['privacy-share-safe-toggle'].suggested_key, undefined, 'Must respect Chrome 4-suggested_key limit');
    assert.ok(manifest.content_scripts[0].js.indexOf('privacy-core.js') < manifest.content_scripts[0].js.indexOf('content.js'));
    assert.match(content, /function applyPrivacyEnforcement\(/);
    assert.match(content, /function renderPrivacyLockedPanel\(/);
    assert.match(content, /redactScreenshotForPrivacy/);
    assert.match(content, /resumeCodingBatch[\s\S]{0,120}isPrivacyPaused/);
    assert.match(content, /resumeAuthorizedQaAfterNavigation[\s\S]{0,120}isPrivacyPaused/);

    for (const id of [
        'privacy-control-card',
        'privacy-toggle-btn',
        'share-safe-toggle-btn',
        'share-safe-stream-btn',
        'privacy-restore-btn',
        'privacy-shortcut-record',
        'privacy-clear-temp-btn',
        'privacy-clear-history-btn',
        'privacy-capabilities-list',
    ]) {
        assert.ok(popupHtml.includes(`id="${id}"`), `Missing popup control #${id}`);
    }
});
