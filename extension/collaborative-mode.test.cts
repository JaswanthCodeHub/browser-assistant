const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const extDir = __dirname;
const privacySrc = fs.readFileSync(path.join(extDir, 'privacy-core.js'), 'utf8');
const privateWsSrc = fs.readFileSync(path.join(extDir, 'private-workspace-core.js'), 'utf8');
const editorBridgeSrc = fs.readFileSync(path.join(extDir, 'editor-bridge.js'), 'utf8');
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
    const fetchCalls = [];
    const storageListeners = [];
    const badgeState = { text: '', color: '', title: '' };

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
            getManifest: () => ({ version: '3.4.0' }),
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
            query: async () => [{ id: 101, url: 'https://example.com/shared', active: true, title: 'Shared App' }],
            sendMessage: async (tabId, msg) => {
                sentTabMessages.push({ tabId, msg });
                return { ok: true, stoppedAutomation: 0 };
            },
            get: async id => ({ id, url: 'https://example.com/shared', active: true, title: 'Shared App' }),
            onUpdated: { addListener() {} },
            onRemoved: { addListener() {} },
            onActivated: { addListener() {} },
        },
        windows: {
            getAll: async () => [],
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
        scripting: {
            executeScript: async () => [{ result: { ok: true, mode: 'editor' } }],
        },
        system: { display: { getInfo: async () => [], onDisplayChanged: { addListener() {} } } },
    };

    const fetchImpl = async (url, init = {}) => {
        fetchCalls.push({ url, init });
        if (customFetch) return customFetch(url, init);
        return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            text: async () => JSON.stringify({ status: 'ok', answer: 'collaborative-answer', version: '3.4.0' }),
            json: async () => ({ status: 'ok', answer: 'collaborative-answer', version: '3.4.0' }),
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
        crypto: { randomUUID: () => `uuid-${Math.random().toString(16).slice(2, 10)}` },
        importScripts: (...files) => {
            for (const file of files) {
                if (file === 'privacy-core.js') vm.runInContext(privacySrc, ctx);
                if (file === 'private-workspace-core.js') vm.runInContext(privateWsSrc, ctx);
                if (file === 'editor-bridge.js') vm.runInContext(editorBridgeSrc, ctx);
            }
        },
        globalThis: undefined,
    });
    ctx.globalThis = ctx;
    vm.runInContext(editorBridgeSrc, ctx);
    vm.runInContext(backgroundSrc, ctx);

    const extSender = (page = 'popup.html') => ({ id: 'test-ext-id', url: `chrome-extension://test-ext-id/${page}` });
    const tabSender = (url = 'https://example.com/shared') => ({ id: 'test-ext-id', url, tab: { id: 101, url } });

    const send = (msg, sender = extSender()) => new Promise(resolve => {
        const ret = messageListener(msg, sender, res => resolve(res));
        if (ret === false) {
            // response already delivered synchronously
        }
    });

    return { ctx, localStore, sessionStore, sentTabMessages, fetchCalls, badgeState, send, extSender, tabSender };
}

test('Collaborative state machine separates NORMAL, PRIVACY, and COLLABORATIVE_ACTIVE', () => {
    const api = loadPrivacyCore();
    const normal = api.defaultState();
    assert.equal(api.isPaused(normal), false);
    assert.equal(api.isCollaborative(normal), false);
    assert.equal(api.isFullPrivacyLocked(normal), false);

    // Entering Collaborative Mode without explicit consent is rejected.
    const denied = api.transitionState(normal, 'COLLABORATIVE_ACTIVE', { authorized: false });
    assert.equal(denied.ok, false);

    const collab = api.transitionState(normal, 'COLLABORATIVE_ACTIVE', { authorized: true, reason: 'User opted in' });
    assert.equal(collab.ok, true);
    assert.equal(collab.state.phase, 'COLLABORATIVE_ACTIVE');
    assert.equal(collab.state.mode, 'collaborative');
    assert.equal(collab.state.aiPaused, false);
    assert.equal(collab.state.collaborativeActive, true);
    assert.equal(collab.state.disclosureVisible, true);
    assert.equal(collab.state.privacyProtectionActive, true);
    assert.equal(api.isPaused(collab.state), false);
    assert.equal(api.isCollaborative(collab.state), true);
    assert.equal(api.isFullPrivacyLocked(collab.state), false);

    // Privacy Mode transition still locks independently and clears collaborative sessions.
    const priv = api.transitionState(collab.state, 'PRIVACY_ACTIVATED', { reason: 'Hard privacy lock' });
    assert.equal(priv.ok, true);
    assert.equal(priv.state.aiPaused, true);
    assert.equal(priv.state.collaborativeActive, false);
    assert.equal(priv.state.disclosureVisible, false);
    assert.equal(api.isFullPrivacyLocked(priv.state), true);
    assert.equal(api.isPaused(priv.state), true);
});

test('Collaborative Mode keeps AI active during sharing sessions, sends X-Assistant-Mode: collaborative, and preserves badge', async () => {
    const h = createHarness();
    // 1. Normal Mode request works
    const normalRes = await h.send({ action: 'apiRequest', path: '/ask', method: 'POST', body: { question: 'What is 2+2?' } }, h.tabSender());
    assert.equal(normalRes.ok, true);
    assert.equal(h.fetchCalls[0].init.headers['X-Assistant-Mode'], undefined);

    // 2. Reject activation without consent and from content script
    const noConsent = await h.send({ action: 'collaborative:activate', consentAccepted: false });
    assert.equal(noConsent.ok, false);
    assert.equal(noConsent.status, 403);
    const fromTab = await h.send({ action: 'collaborative:activate', consentAccepted: true }, h.tabSender());
    assert.equal(fromTab.ok, false);
    assert.equal(fromTab.status, 403);

    // 3. Activate Collaborative Mode & attach 2 concurrent sharing sessions
    const act = await h.send({ action: 'collaborative:activate', consentAccepted: true, reason: 'Live demo' });
    assert.equal(act.ok, true);
    assert.equal(act.state.phase, 'COLLABORATIVE_ACTIVE');
    assert.equal(act.state.aiPaused, false);
    assert.equal(h.badgeState.text, 'COL');

    const s1 = await h.send({ action: 'privacy:shareSessionStarted', mode: 'collaborative', shareSessionSource: 'media-stream', sessionId: 'sess-1', label: 'Tab Share' });
    const s2 = await h.send({ action: 'collaborative:addSession', shareSessionSource: 'presentation-workspace', sessionId: 'sess-2', label: 'Deck' });
    assert.equal(s1.state.activeSessions.length, 1);
    assert.equal(s2.state.activeSessions.length, 2);
    assert.equal(s2.state.aiPaused, false);

    // 4. Actual AI requests succeed during active sharing session with collaborative header
    const solveRes = await h.send({ action: 'apiRequest', path: '/solve', method: 'POST', body: { prompt: 'Explain binary search' } }, h.tabSender());
    assert.equal(solveRes.ok, true);
    const lastCall = h.fetchCalls.at(-1);
    assert.equal(lastCall.init.headers['X-Assistant-Mode'], 'collaborative');

    // 5. Ending one or all sharing sessions (even an unknown session) never enters Privacy Mode or corrupts state
    const afterUnknown = await h.send({ action: 'collaborative:removeSession', sessionId: 'missing-id' });
    assert.equal(afterUnknown.state.activeSessions.length, 2);
    assert.equal(afterUnknown.state.phase, 'COLLABORATIVE_ACTIVE');

    const afterOne = await h.send({ action: 'privacy:shareSessionEnded', shareSessionSource: 'media-stream', sessionId: 'sess-1' });
    assert.equal(afterOne.state.activeSessions.length, 1);
    assert.equal(afterOne.state.shareSessionActive, true);
    assert.equal(afterOne.state.aiPaused, false);

    const afterAll = await h.send({ action: 'privacy:shareSessionEnded', shareSessionSource: 'presentation-workspace', sessionId: 'sess-2' });
    assert.equal(afterAll.state.activeSessions.length, 0);
    assert.equal(afterAll.state.shareSessionActive, false);
    assert.equal(afterAll.state.phase, 'COLLABORATIVE_ACTIVE');
    assert.equal(afterAll.state.aiPaused, false);

    // 6. End Collaborative Session cleanly returns to NORMAL
    const ended = await h.send({ action: 'collaborative:end', authorized: true });
    assert.equal(ended.ok, true);
    assert.equal(ended.state.phase, 'NORMAL');
    assert.equal(ended.state.disclosureVisible, false);
});

test('Collaborative Mode separates Pause AI, Stop Automation, and Privacy Mode while keeping backend health connected', async () => {
    const h = createHarness();
    await h.send({ action: 'collaborative:activate', consentAccepted: true });

    // Disable automation only: AI text requests still succeed, editor/automation calls are blocked
    const stopAuto = await h.send({ action: 'collaborative:setAutomation', enabled: false });
    assert.equal(stopAuto.state.automationEnabled, false);
    assert.equal(stopAuto.state.aiPaused, false);
    assert.ok(h.sentTabMessages.some(m => m.msg.action === 'privacy:stopAutomationOnly'));

    const askOk = await h.send({ action: 'apiRequest', path: '/ask', method: 'POST', body: { question: 'Still running?' } }, h.tabSender());
    assert.equal(askOk.ok, true);

    const editorBlocked = await h.send({ action: 'codingEditor', operation: 'inspect' }, h.tabSender());
    assert.equal(editorBlocked.ok, false);
    assert.match(editorBlocked.error, /Automation is disabled/i);

    // Re-enable automation -> editor route allowed again
    const startAuto = await h.send({ action: 'collaborative:setAutomation', enabled: true });
    assert.equal(startAuto.state.automationEnabled, true);
    const editorAllowed = await h.send({ action: 'codingEditor', operation: 'inspect' }, h.tabSender());
    assert.notEqual(editorAllowed.error, 'Automation is disabled in Collaborative Mode.');

    // Pause AI inside Collaborative Mode: /ask blocked with collaborative_ai_paused, /health stays CONNECTED
    const pauseAi = await h.send({ action: 'collaborative:pauseAi' });
    assert.equal(pauseAi.state.aiPaused, true);
    assert.equal(h.badgeState.text, 'C·P');
    const pausedAsk = await h.send({ action: 'apiRequest', path: '/ask', method: 'POST', body: { question: 'Blocked?' } }, h.tabSender());
    assert.equal(pausedAsk.ok, false);
    assert.equal(pausedAsk.status, 423);
    assert.equal(pausedAsk.data.detail.code, 'collaborative_ai_paused');
    const healthWhilePaused = await h.send({ action: 'apiRequest', path: '/health', method: 'GET' });
    assert.equal(healthWhilePaused.ok, true);

    // Resume AI inside Collaborative Mode
    const resumeAi = await h.send({ action: 'collaborative:resumeAi' });
    assert.equal(resumeAi.state.aiPaused, false);
    assert.equal(h.badgeState.text, 'COL');

    // Privacy Mode still pauses independently and blocks /health too
    const priv = await h.send({ action: 'privacy:activate', mode: 'privacy' });
    assert.equal(priv.state.phase, 'WAITING_FOR_USER_AUTH');
    assert.equal(priv.state.collaborativeActive, false);
    const blockedInPrivacy = await h.send({ action: 'apiRequest', path: '/health', method: 'GET' });
    assert.equal(blockedInPrivacy.ok, false);
    assert.equal(blockedInPrivacy.status, 423);
});

test('Collaborative Mode preserves credential redaction, Private Notes isolation, and no unexpected abort during share changes', async () => {
    const fakeToken = 'pws-' + 'secret-backend-token-98765';
    const fakeNote = 'Private presenter talking point that must never leak to outbound AI calls.';
    const fakeApiKey = 'gsk_' + '99887766554433221100';
    let abortObserved = false;

    const h = createHarness(
        {
            assistantBackendToken: fakeToken,
            assistantPrivateNotes: [{ id: 'n1', title: 'Secret', body: fakeNote, tags: [], createdAt: 1, updatedAt: 1 }],
        },
        {},
        async (url, init) => {
            if (String(url).endsWith('/ask')) {
                await new Promise(r => setTimeout(r, 40));
                if (init.signal?.aborted) {
                    abortObserved = true;
                    throw new Error('Aborted unexpectedly');
                }
            }
            return {
                ok: true,
                status: 200,
                headers: { get: () => 'application/json' },
                text: async () => JSON.stringify({ answer: 'ok', version: '3.4.0' }),
                json: async () => ({ answer: 'ok', version: '3.4.0' }),
            };
        },
    );

    await h.send({ action: 'collaborative:activate', consentAccepted: true });

    // API key + password + email + phone are redacted before transport
    await h.send({
        action: 'apiRequest',
        path: '/ask',
        method: 'POST',
        body: { question: `key=${fakeApiKey} password="hiddenPassword" email=me@example.com phone=415-555-0133` },
    }, h.tabSender());
    const sentBody = String(h.fetchCalls.at(-1).init.body || '');
    assert.equal(sentBody.includes(fakeApiKey), false);
    assert.equal(sentBody.includes('hiddenPassword'), false);
    assert.equal(sentBody.includes('me@example.com'), false);
    assert.equal(sentBody.includes('415-555-0133'), false);

    // Private Workspace notes and tokens are blocked from outbound payloads
    const beforeLeakCount = h.fetchCalls.length;
    const leakedToken = await h.send({ action: 'apiRequest', path: '/ask', method: 'POST', body: { question: `leak ${fakeToken}` } }, h.tabSender());
    assert.equal(Boolean(leakedToken.ok), false);
    assert.match(String(leakedToken.error || ''), /token|private|blocked|credential/i);
    const leakedNote = await h.send({ action: 'apiRequest', path: '/ask', method: 'POST', body: { question: fakeNote } }, h.tabSender());
    assert.equal(Boolean(leakedNote.ok), false);
    assert.match(String(leakedNote.error || ''), /note|private|blocked/i);
    assert.equal(h.fetchCalls.length, beforeLeakCount);

    // In-flight AI request is NOT aborted when a screen share starts/stops in Collaborative Mode
    const inFlight = h.send({ action: 'apiRequest', path: '/ask', method: 'POST', body: { question: 'long running question' } }, h.tabSender());
    await h.send({ action: 'collaborative:addSession', sessionId: 'live-1', shareSessionSource: 'media-stream', label: 'Window' });
    await h.send({ action: 'collaborative:removeSession', sessionId: 'live-1', shareSessionSource: 'media-stream' });
    const done = await inFlight;
    assert.equal(done.ok, true);
    assert.equal(abortObserved, false);
});

test('Restart recovery preserves COLLABORATIVE_ACTIVE (clearing stale MediaStreams) and fails closed for Privacy mid-transitions', () => {
    const api = loadPrivacyCore();
    const collabRestart = api.sanitizeState({
        phase: 'COLLABORATIVE_ACTIVE',
        mode: 'collaborative',
        collaborativeActive: true,
        aiPaused: false,
        automationEnabled: true,
        shareSessionActive: true,
        activeSessions: [{ id: 'stale-1', source: 'media-stream', label: 'Old Tab', startedAt: 100 }],
        userConsentAccepted: true,
    }, { recoverRestart: true });
    assert.equal(collabRestart.phase, 'COLLABORATIVE_ACTIVE');
    assert.equal(collabRestart.aiPaused, false);
    assert.equal(collabRestart.disclosureVisible, true);
    assert.equal(collabRestart.activeSessions.length, 0);
    assert.equal(collabRestart.shareSessionActive, false);

    const privRestart = api.sanitizeState({
        phase: 'STOPPING_AI',
        mode: 'privacy',
        aiPaused: true,
        shareSessionActive: true,
    }, { recoverRestart: true });
    assert.equal(privRestart.phase, 'WAITING_FOR_USER_AUTH');
    assert.equal(privRestart.aiPaused, true);
    assert.equal(privRestart.awaitingRestoreAfterShare, true);
});
