const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {parseHTML} = require('linkedom');

function backgroundHarness(storageValues = {}, fetchImpl = null) {
    let listener;
    const fetches = [];
    const chrome = {
        alarms: {create() {}, onAlarm: {addListener() {}}},
        runtime: {
            id: 'ours',
            getURL: path => `chrome-extension://ours/${path}`,
            getManifest: () => ({version: '3.0.2'}),
            onInstalled: {addListener() {}},
            onMessage: {addListener(fn) { listener = fn; }},
        },
        storage: {local: {get: async () => storageValues}},
        tabs: {query: async () => []},
    };
    const context = vm.createContext({
        chrome,
        URL,
        importScripts() {},
        console,
        setTimeout(fn) { fn(); },
        setInterval() { return 1; },
        clearInterval() {},
        AbortSignal: {timeout: () => ({})},
        btoa: value => Buffer.from(value, 'binary').toString('base64'),
        fetch: async (url, options) => {
            fetches.push({url, options});
            if (fetchImpl) return fetchImpl(url, options);
            return {
                ok: true,
                status: 200,
                headers: {get: name => (name.toLowerCase() === 'content-type' ? 'image/png' : '4')},
                body: {
                    getReader() {
                        let done = false;
                        return {
                            async read() {
                                if (done) return {done: true, value: undefined};
                                done = true;
                                return {done: false, value: new Uint8Array([137, 80, 78, 71])};
                            },
                            async cancel() {},
                        };
                    },
                },
                text: async () => '{"status":"ok"}',
            };
        },
    });
    vm.runInContext(fs.readFileSync(`${__dirname}/background.js`, 'utf8'), context);
    const send = (request, sender = {id: 'ours', url: 'https://example.test/page', tab: {id: 1, windowId: 1, url: 'https://example.test/page'}}) =>
        new Promise(resolve => listener(request, sender, resolve));
    return {send, fetches};
}

test('questionImage no longer performs any privileged background fetch — all requests defer to page context', async () => {
    const h = backgroundHarness();
    // Every questionImage request, whether private, public, or loopback, must
    // defer to the page-context fetch in question-visuals.ts. The background
    // worker must never issue a network fetch for a page-controlled image URL.
    const allUrls = [
        'http://169.254.169.254/latest/meta-data/iam.png',
        'http://10.0.0.1/internal.png',
        'http://172.16.0.5/internal.png',
        'http://192.168.1.1/router.png',
        'http://100.64.0.1/cgnat.png',
        'http://0.0.0.0/logo.png',
        'http://metadata.google.internal/logo.png',
        'http://printer.local/logo.png',
        'http://127.0.0.1:8000/secret.png',
        'http://localhost:8000/secret.png',
        'http://[::1]:8000/secret.png',
        'http://[fe80::1]/secret.png',
        'http://[fc00::1]/secret.png',
        'http://[::ffff:127.0.0.1]/secret.png',
        'http://[::ffff:169.254.169.254]/secret.png',
        'http://2130706433/secret.png',
        'https://cdn.example.com/chart.png',
        'https://images.example.org/question.png',
        'http://127.0.0.1:8000/chart.png',
    ];
    for (const url of allUrls) {
        const res = await h.send({action: 'questionImage', url});
        assert.match(res.error, /page context|no privileged background fetch/i, `Expected page-context deferral for ${url}`);
    }
    assert.equal(h.fetches.length, 0, 'No privileged background fetch for any questionImage request');
});

test('questionImage no longer triggers a privileged background fetch for page-controlled DNS names', async () => {
    const h = backgroundHarness();
    // Public-looking DNS names must NOT be fetched by the privileged background worker.
    // DNS rebinding could resolve these to private/metadata addresses at fetch time.
    const publicDnsUrls = [
        'https://cdn.example.com/chart.png',
        'https://images.example.org/question.png',
        'https://a1.b2.c3.d4.e5/matrix.png',
    ];
    for (const url of publicDnsUrls) {
        const res = await h.send({action: 'questionImage', url});
        assert.match(res.error, /page context|no privileged background fetch/i, `Expected page-context handling for ${url}`);
    }
    assert.equal(h.fetches.length, 0, 'No privileged background fetch for page-controlled DNS names');
});

test('Agentic background messages stay disabled by default and verify sender identity', async () => {
    const h = backgroundHarness({});
    const status = await h.send({action: 'agent:status'});
    assert.equal(status.ok, true);
    assert.equal(status.enabled, false);
    assert.deepEqual(Array.from(status.origins), []);

    const blocked = await h.send({action: 'agent:api', path: '/agent/status', method: 'GET'});
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /disabled/i);

    const untrusted = await h.send({action: 'agent:status'}, {id: 'evil-ext'});
    assert.match(untrusted.error, /Blocked/i);
    assert.equal(h.fetches.length, 0);

    // When enabled on hosted backend, backend API calls keep assistantBackendToken while agentic uses assistantAgenticToken
    const hosted = backgroundHarness({
        assistantAgenticEnabled: true,
        assistantBackendUrl: 'https://assistant.onrender.com',
        assistantBackendToken: 'srv-token-separate',
        assistantAgenticToken: 'agt-token-separate',
    });
    await hosted.send({action: 'apiRequest', path: '/health', method: 'GET'});
    await hosted.send({action: 'agent:api', path: '/agent/status', method: 'GET'});
    assert.equal(hosted.fetches.length, 2);
    assert.equal(hosted.fetches[0].url, 'https://assistant.onrender.com/health');
    assert.equal(hosted.fetches[0].options.headers.Authorization, 'Bearer srv-token-separate');
    assert.equal(hosted.fetches[1].url, 'https://assistant.onrender.com/agent/status');
    assert.equal(hosted.fetches[1].options.headers.Authorization, 'Bearer agt-token-separate');
});

test('Agentic origin routes bind tabs to own origin, filter cross-origin listing, and allow popup management', async () => {
    const backendOrigins = [
        {origin: 'https://drive.example.com', status: 'authorized', verified: true},
        {origin: 'https://secret.example.com', status: 'authorized', verified: true},
    ];
    const h = backgroundHarness(
        {
            assistantAgenticEnabled: true,
            assistantAgenticToken: 'agt-origin-token',
            assistantAgenticOrigins: [],
        },
        async (url, opts) => {
            if (url.endsWith('/agent/origins') && (!opts.method || opts.method === 'GET')) {
                return {ok: true, status: 200, text: async () => JSON.stringify({items: backendOrigins, count: backendOrigins.length})};
            }
            if (url.endsWith('/agent/origins') && opts.method === 'POST') {
                const body = JSON.parse(opts.body);
                return {ok: true, status: 200, text: async () => JSON.stringify({origin: body.origin, status: 'authorized', verified: true})};
            }
            if (url.endsWith('/agent/origins/revoke') && opts.method === 'POST') {
                const body = JSON.parse(opts.body);
                return {ok: true, status: 200, text: async () => JSON.stringify({origin: body.origin, revoked: true, verified: false})};
            }
            return {ok: true, status: 200, text: async () => JSON.stringify({})};
        },
    );

    // Tab A cannot authorize or revoke Tab B's origin
    const crossAuth = await h.send(
        {action: 'agent:api', path: '/agent/origins', method: 'POST', body: {origin: 'https://other.example.com', trusted_user_gesture: true}},
        {id: 'ours', tab: {id: 1, url: 'https://drive.example.com/home'}, url: 'https://drive.example.com/home'},
    );
    assert.equal(crossAuth.ok, false);
    assert.equal(crossAuth.status, 403);

    // Tab A GET /agent/origins only sees its own origin, never secret.example.com
    const tabList = await h.send(
        {action: 'agent:api', path: '/agent/origins', method: 'GET'},
        {id: 'ours', tab: {id: 1, url: 'https://drive.example.com/home'}, url: 'https://drive.example.com/home'},
    );
    assert.equal(tabList.ok, true);
    assert.deepEqual(Array.from(tabList.data.items.map(i => i.origin)), ['https://drive.example.com']);

    // Tab A can authorize its own origin even before it is in assistantAgenticOrigins
    const sameAuth = await h.send(
        {action: 'agent:api', path: '/agent/origins', method: 'POST', body: {origin: 'https://drive.example.com', trusted_user_gesture: true}},
        {id: 'ours', tab: {id: 1, url: 'https://drive.example.com/home'}, url: 'https://drive.example.com/home'},
    );
    assert.equal(sameAuth.ok, true);
    assert.equal(sameAuth.data.verified, true);

    // Trusted popup sees full backend list and can revoke any origin, but cannot call /agent/plan
    const popupSender = {id: 'ours', url: 'chrome-extension://ours/popup.html'};
    const popupList = await h.send({action: 'agent:api', path: '/agent/origins', method: 'GET'}, popupSender);
    assert.equal(popupList.ok, true);
    assert.equal(popupList.data.items.length, 2);

    const popupRevoke = await h.send(
        {action: 'agent:api', path: '/agent/origins/revoke', method: 'POST', body: {origin: 'https://secret.example.com', trusted_user_gesture: true}},
        popupSender,
    );
    assert.equal(popupRevoke.ok, true);
    assert.equal(popupRevoke.data.revoked, true);

    const popupPlan = await h.send(
        {action: 'agent:api', path: '/agent/plan', method: 'POST', body: {goal: 'Test', url: 'https://drive.example.com'}},
        popupSender,
    );
    assert.equal(popupPlan.ok, false);
    assert.equal(popupPlan.status, 403);
});

test('cleanBodyText strips hidden, aria-hidden, inert, and inline-hidden injection traps', () => {
    const content = fs.readFileSync(`${__dirname}/content.js`, 'utf8');
    const {document, window} = parseHTML(`
        <html><body>
            <main>
                <p>Visible question: What is 2 + 2?</p>
                <div hidden>HIDDEN_ATTR_INJECTION</div>
                <div aria-hidden="true">ARIA_HIDDEN_INJECTION</div>
                <div inert>INERT_INJECTION</div>
                <span style="display: none">STYLE_DISPLAY_NONE_INJECTION</span>
                <span style="visibility: hidden">STYLE_VISIBILITY_HIDDEN_INJECTION</span>
                <div id="assistant-agentic-root">AGENTIC_UI_SECRET</div>
            </main>
        </body></html>
    `);
    const ctx = vm.createContext({document, window, selectedMode: 'auto', console});
    const start = content.indexOf('    function extractSmartText(');
    vm.runInContext(content.slice(start, content.indexOf('    function openPanel(', start)), ctx);
    const cleaned = ctx.cleanBodyText(12000);
    assert.match(cleaned, /What is 2 \+ 2\?/);
    assert.doesNotMatch(cleaned, /HIDDEN_ATTR_INJECTION|ARIA_HIDDEN_INJECTION|INERT_INJECTION|STYLE_DISPLAY_NONE_INJECTION|STYLE_VISIBILITY_HIDDEN_INJECTION|AGENTIC_UI_SECRET/);
});

test('trusted gesture guard blocks synthetic page clicks while permitting detached panel dispatch', () => {
    const content = fs.readFileSync(`${__dirname}/content.js`, 'utf8');
    let insideDispatch = false, nestedDispatch = false;
    const button = {
        clicked: 0,
        closest: () => null,
        matches: sel => sel === 'button,summary',
        dispatchEvent(event) {
            insideDispatch = ctx.isTrustedPanelGesture(event);
            nestedDispatch = ctx.isTrustedPanelGesture({isTrusted: false, target: this});
            this.clicked++;
        },
    };
    const ctx = vm.createContext({
        root: {querySelectorAll: () => [button]},
        panelControlSelector: 'button,select,textarea,summary',
        panelControls: new WeakMap([[button, 'doc:1']]),
        MouseEvent: class {constructor() {this.isTrusted = false;this.target = button;}},
        visionScan() {},
        toggleDirectAutomation() {},
        window: {},
    });
    const start = content.indexOf('    const trustedPanelEvents = new WeakSet();');
    vm.runInContext(content.slice(start, content.indexOf('    async function syncDetachedPanel(', start)), ctx);

    assert.equal(ctx.isTrustedPanelGesture({isTrusted: false}), false);
    assert.equal(ctx.isTrustedPanelGesture({isTrusted: true}), true);
    assert.equal(ctx.isTrustedPanelGesture(undefined), true);

    const res = ctx.panelAction({action: 'assistantPanelAction', operation: 'click', panelControl: 'doc:1'});
    assert.equal(res.ok, true);
    assert.equal(insideDispatch, true);
    assert.equal(nestedDispatch, false);
    assert.equal(button.clicked, 1);
    assert.equal(ctx.isTrustedPanelGesture({isTrusted: false}), false);
});

test('saveScanHistory strips query parameters and fragments from stored URLs', async () => {
    const content = fs.readFileSync(`${__dirname}/content.js`, 'utf8');
    const posted = [];
    const ctx = vm.createContext({
        window: {location: {origin: 'https://portal.example', pathname: '/quiz/1', href: 'https://portal.example/quiz/1?token=SECRET#frag'}},
        apiRequest: async (path, method, body) => {
            posted.push({path, method, body});
            return {ok: true};
        },
        console,
    });
    const start = content.indexOf('    async function saveScanHistory(');
    vm.runInContext(content.slice(start, content.indexOf('    async function openHistory(', start)), ctx);
    await ctx.saveScanHistory([{type: 'mcq', answer: 'Option A: 1'}], 'mock', 'text');
    assert.equal(posted.length, 1);
    assert.equal(posted[0].body.url, 'https://portal.example/quiz/1');
});

test('SSRF guards block expanded IPv6, zone IDs, NAT64, and metadata backend URLs', async () => {
    const h = backgroundHarness();
    // questionImage no longer performs any privileged background fetch, so all
    // page-controlled URLs (including expanded IPv6, zone IDs, NAT64, metadata)
    // are deferred to page context with no background network call.
    const allUrls = [
        'http://[0:0:0:0:0:0:0:1]/secret.png',
        'http://[0:0:0:0:0:0:0:0]/secret.png',
        'http://[::0]/secret.png',
        'http://[fe80::1%eth0]/secret.png',
        'http://[64:ff9b::10.0.0.1]/secret.png',
        'https://metadata.google.internal/secret.png',
    ];
    for (const url of allUrls) {
        const res = await h.send({action: 'questionImage', url});
        assert.match(res.error, /page context|no privileged background fetch/i, `Expected page-context deferral for ${url}`);
    }
    assert.equal(h.fetches.length, 0, 'No privileged background fetch for expanded IPv6/zone/NAT64/metadata URLs');

    // Backend URL validation still blocks metadata hostnames via apiRequest
    const metaBackend = backgroundHarness({assistantBackendUrl: 'https://169.254.169.254'});
    const metaRes = await metaBackend.send({action: 'apiRequest', path: '/health', method: 'GET'});
    assert.match(metaRes.error, /HTTPS backend URL/i);
    assert.equal(metaBackend.fetches.length, 0);
});

test('content.js rejects future-dated sessionStorage resume timestamps', () => {
    const content = fs.readFileSync(`${__dirname}/content.js`, 'utf8');
    assert.match(content, /startedAt <= Date\.now\(\) \+ 5000/);
    assert.match(content, /saved\.updatedAt > Date\.now\(\) \+ 5000/);
    assert.match(content, /resume\.createdAt <= Date\.now\(\) \+ 5000/);
});
