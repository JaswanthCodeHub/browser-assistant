const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {parseHTML} = require('linkedom');

function erpBgHarness(storageValues = {}) {
    let listener;
    const fetches = [];
    const savedWrites = {};
    const chrome = {
        alarms: {create() {}, onAlarm: {addListener() {}}},
        runtime: {
            id: 'ours',
            getURL: p => `chrome-extension://ours/${p}`,
            getManifest: () => ({version: '2.9.62'}),
            onInstalled: {addListener() {}},
            onMessage: {addListener(fn) { listener = fn; }},
        },
        storage: {
            local: {
                get: async keys => {
                    if (Array.isArray(keys)) {
                        const out = {};
                        for (const k of keys) if (k in storageValues) out[k] = storageValues[k];
                        return out;
                    }
                    return typeof keys === 'string' ? {[keys]: storageValues[keys]} : storageValues;
                },
                set: async vals => { Object.assign(savedWrites, vals); Object.assign(storageValues, vals); },
            },
        },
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
        fetch: async (url, options) => {
            fetches.push({url, options});
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({discovered_count: 1, new_count: 1}),
            };
        },
    });
    vm.runInContext(fs.readFileSync(`${__dirname}/background.js`, 'utf8'), context);
    const send = (request, sender = {id: 'ours', url: 'https://erp.edu/tasks?token=abc', tab: {id: 1, windowId: 1, url: 'https://erp.edu/tasks?token=abc'}}) =>
        new Promise(resolve => listener(request, sender, resolve));
    return {send, fetches, savedWrites};
}

test('erp-monitor stays dormant when assistantErpEnabled is false or origin is not opted in', async () => {
    const sent = [];
    const {document, window} = parseHTML(`
        <html><body>
            <table><tbody>
                <tr data-erp-submission="hw1"><td>DBMS Lab</td><td>CS301</td><td>2026-12-15</td><td>Pending</td></tr>
            </tbody></table>
        </body></html>
    `);
    window.location = {origin: 'https://erp.edu', pathname: '/tasks', href: 'https://erp.edu/tasks'};
    const chrome = {
        storage: {local: {get: async () => ({assistantErpEnabled: false, assistantErpOrigins: ['https://erp.edu']}), onChanged: {addListener() {}}}},
        runtime: {sendMessage: async m => { sent.push(m); return {ok: true}; }, onMessage: {addListener() {}}},
    };
    const ctx = vm.createContext({chrome, URL, window, document, MutationObserver: class { observe() {} disconnect() {} }});
    vm.runInContext(fs.readFileSync(`${__dirname}/erp-monitor.js`, 'utf8'), ctx);
    await new Promise(r => setTimeout(r, 15));
    assert.equal(sent.length, 0);

    // Enabled globally, but origin NOT opted in -> still zero sync calls
    chrome.storage.local.get = async () => ({assistantErpEnabled: true, assistantErpOrigins: ['https://other.edu']});
    const res = await window.BrowserAssistantErpMonitor.syncNow(true);
    assert.equal(res.ok, false);
    assert.equal(sent.length, 0);
});

test('erp-monitor automatically extracts submissions without manual input and ignores password traps', () => {
    const {document, window} = parseHTML(`
        <html><body>
            <main>
                <table>
                    <thead><tr><th>Title</th><th>Subject</th><th>Due</th><th>Status</th></tr></thead>
                    <tbody>
                        <tr data-erp-submission="sub-101">
                            <td><a href="https://erp.edu/assign/101?sid=secret">Graph Algorithms Lab</a></td>
                            <td>CS302</td>
                            <td>2026-12-20 18:00</td>
                            <td>Pending</td>
                        </tr>
                        <tr id="login-trap">
                            <td>Password Prompt</td>
                            <td><input type="password" value="my-secret-pw"></td>
                            <td>2026-12-21</td>
                            <td>Pending</td>
                        </tr>
                    </tbody>
                </table>
            </main>
        </body></html>
    `);
    const ctx = vm.createContext({chrome: {}, URL, window, document});
    vm.runInContext(fs.readFileSync(`${__dirname}/erp-monitor.js`, 'utf8'), ctx);
    const items = window.BrowserAssistantErpMonitor.extractErpSubmissionsFromDom(document, {
        origin: 'https://erp.edu',
        pathname: '/portal',
        href: 'https://erp.edu/portal?sid=SECRET',
    });
    assert.equal(items.length, 1);
    assert.equal(items[0].title, 'Graph Algorithms Lab');
    assert.equal(items[0].subject, 'CS302');
    assert.equal(items[0].url, 'https://erp.edu/assign/101');
    assert.doesNotMatch(JSON.stringify(items), /my-secret-pw|SECRET/);
});

test('background enforces default-off, origin opt-in, sender ID, and Bearer tokens for ERP/Mobile routes', async () => {
    const off = erpBgHarness({});
    const statusOff = await off.send({action: 'erp:status'});
    assert.equal(statusOff.ok, true);
    assert.equal(statusOff.enabled, false);
    assert.equal((await off.send({action: 'erp:sync', items: []})).ok, false);
    assert.equal((await off.send({action: 'mobile:api', path: '/mobile/devices', method: 'GET'})).ok, false);
    assert.equal(off.fetches.length, 0);

    const on = erpBgHarness({
        assistantErpEnabled: true,
        assistantMobileEnabled: true,
        assistantErpToken: 'erp-tok',
        assistantMobileToken: 'mob-tok',
        assistantErpOrigins: ['https://erp.edu'],
    });
    const deniedOrigin = await on.send(
        {action: 'erp:sync', items: [{title: 'Task', subject: 'CS', status: 'Pending'}]},
        {id: 'ours', url: 'https://unlisted.edu/home', tab: {id: 2, windowId: 1, url: 'https://unlisted.edu/home'}},
    );
    assert.equal(deniedOrigin.ok, false);
    assert.match(deniedOrigin.error, /not opted in/i);

    const synced = await on.send({
        action: 'erp:sync',
        items: [{title: 'HW 1', subject: 'CS101', due_at: '2026-12-20T12:00:00Z', status: 'Pending'}],
    });
    assert.equal(synced.ok, true);
    assert.equal(on.fetches.length, 1);
    assert.equal(on.fetches[0].options.headers.Authorization, 'Bearer erp-tok');
    assert.equal(on.fetches[0].options.redirect, 'error');
    const body = JSON.parse(on.fetches[0].options.body);
    assert.equal(body.origin_url, 'https://erp.edu/tasks');

    const badRoute = await on.send({action: 'mobile:api', path: '/history', method: 'GET'});
    assert.equal(badRoute.ok, false);
});

test('popup.html exposes standalone Mobile Connection section with all seven required controls', () => {
    const html = fs.readFileSync(`${__dirname}/popup.html`, 'utf8');
    const {document} = parseHTML(html);
    const section = document.getElementById('mobile-connection-section');
    assert.ok(section);
    for (const label of [
        'Mobile Connection',
        'Generate QR Code',
        'Pair Mobile Device',
        'Connection Status',
        'Send Test Notification',
        'Disconnect Device',
        'ERP Synchronization Status',
        'Notification Preferences',
    ]) {
        assert.ok(section.textContent.includes(label), `Missing Mobile Connection UI text: ${label}`);
    }
    assert.equal(document.getElementById('erp-mobile-enabled').hasAttribute('checked'), false);
    assert.equal(document.getElementById('erp-token').getAttribute('type'), 'password');
    assert.equal(document.getElementById('mobile-token').getAttribute('type'), 'password');
    const publicUrlInput = document.getElementById('mobile-public-url');
    assert.ok(publicUrlInput, 'Expected optional HTTPS mobile gateway URL input (#mobile-public-url)');
    assert.equal(publicUrlInput.getAttribute('type'), 'url');
});

test('erp-monitor extracts Moodle timeline, nested assignment cards (deduped), and ARIA grid rows with AM/PM deadlines', () => {
    const {document, window} = parseHTML(`
        <html><body>
            <main>
                <div class="timeline-event-list-item">
                    <a href="https://lms.edu/mod/assign/view.php?id=55&token=leak">Compiler Design Project</a>
                    <span class="course-name">CS401</span>
                    <time>Dec 22, 2026 11:59 PM</time>
                    <span class="badge">Pending</span>
                </div>
                <div class="assignment-card">
                    <div class="assignment-title">Operating Systems Lab 4</div>
                    <div class="assignment-meta">CS305 · Due 2026-12-23 09:30 AM · Not submitted</div>
                    <a href="https://lms.edu/assign/lab4">Open</a>
                </div>
                <div role="grid">
                    <div role="row">
                        <div role="cell">Computer Networks Quiz Prep</div>
                        <div role="cell">CS310</div>
                        <div role="cell">2026-12-24 05:00 PM</div>
                        <div role="cell">Due soon</div>
                    </div>
                </div>
            </main>
        </body></html>
    `);
    const ctx = vm.createContext({chrome: {}, URL, window, document});
    vm.runInContext(fs.readFileSync(`${__dirname}/erp-monitor.js`, 'utf8'), ctx);
    const items = window.BrowserAssistantErpMonitor.extractErpSubmissionsFromDom(document, {
        origin: 'https://lms.edu',
        pathname: '/my/',
        href: 'https://lms.edu/my/?sesskey=SECRET',
    });
    assert.equal(items.length, 3);
    assert.equal(items[0].title, 'Compiler Design Project');
    assert.equal(items[0].url, 'https://lms.edu/mod/assign/view.php');
    assert.equal(items[1].title, 'Operating Systems Lab 4');
    assert.equal(items[2].title, 'Computer Networks Quiz Prep');
    assert.doesNotMatch(JSON.stringify(items), /leak|SECRET/);
});

test('mobile-ui validates HTTPS #mobile-public-url, passes base_url to /mobile/pairing/start, and distinguishes foreground vs background push status', async () => {
    const html = fs.readFileSync(`${__dirname}/popup.html`, 'utf8');
    const {document, window} = parseHTML(html);
    window.HTMLInputElement = window.HTMLInputElement || function () {};
    window.HTMLButtonElement = window.HTMLButtonElement || function () {};
    window.HTMLSelectElement = window.HTMLSelectElement || function () {};
    window.Event = window.Event || class { constructor(type) { this.type = type; } };
    window.CustomEvent = window.CustomEvent || class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } };

    const storageState = {
        assistantErpEnabled: true,
        assistantMobileEnabled: true,
        assistantErpToken: 'erp-tok',
        assistantMobileToken: 'mob-tok',
        assistantErpOrigins: ['https://erp.edu'],
        assistantMobilePublicUrl: 'https://gateway.example:8443',
    };
    const runtimeMessages = [];
    const chrome = {
        storage: {
            local: {
                get: async keys => {
                    if (Array.isArray(keys)) {
                        const out = {};
                        for (const k of keys) if (k in storageState) out[k] = storageState[k];
                        return out;
                    }
                    return typeof keys === 'string' ? {[keys]: storageState[keys]} : {...storageState};
                },
                set: async vals => { Object.assign(storageState, vals); },
                onChanged: {addListener() {}},
            },
        },
        tabs: {query: async (q, cb) => {
            const tabs = [{id: 1, url: 'https://erp.edu/tasks'}];
            if (typeof cb === 'function') cb(tabs);
            return tabs;
        }},
        runtime: {
            lastError: null,
            sendMessage: (msg, cb) => {
                runtimeMessages.push(msg);
                let out = {ok: true, data: {}};
                if (msg.action === 'erp:status') {
                    out = {ok: true, enabled: true, mobileEnabled: true, origins: ['https://erp.edu']};
                } else if (msg.action === 'mobile:api' && msg.path === '/erp/status') {
                    out = {
                        ok: true,
                        data: {
                            counts: {pending: 2, overdue: 0, submitted: 1, active_reminders: 4},
                            cloud_readonly_configured: false,
                        },
                    };
                } else if (msg.action === 'mobile:api' && msg.path === '/mobile/devices') {
                    out = {
                        ok: true,
                        data: {
                            items: [
                                {device_id: 'dev1', device_name: 'Pixel', connected: true, push_channel: 'pwa_inbox', supports_background_push: false},
                                {device_id: 'dev2', device_name: 'Phone', connected: true, push_channel: 'web_push', supports_background_push: true},
                            ],
                        },
                    };
                } else if (msg.action === 'mobile:api' && msg.path === '/mobile/preferences') {
                    out = {
                        ok: true,
                        data: {
                            lead_hours: [24, 6, 1],
                            daily_summary_enabled: true,
                            daily_summary_hour_utc: 3,
                            notify_new_assignments: true,
                            notify_deadline_changes: true,
                        },
                    };
                } else if (msg.action === 'mobile:api' && msg.path === '/mobile/pairing/start') {
                    out = {
                        ok: true,
                        data: {
                            pair_url: `${msg.body.base_url}/mobile/app?pair=p1&code=c1`,
                            qr_data_url: 'data:image/svg+xml;base64,PHN2Zy8+',
                            expires_at: '2026-12-31T23:59:59Z',
                        },
                    };
                }
                if (typeof cb === 'function') {
                    queueMicrotask(() => cb(out));
                    return undefined;
                }
                return Promise.resolve(out);
            },
        },
    };
    const ctx = vm.createContext({chrome, URL, window, document, console, setTimeout, clearTimeout, btoa, atob, encodeURIComponent, decodeURIComponent});
    vm.runInContext(fs.readFileSync(`${__dirname}/mobile-ui.js`, 'utf8'), ctx);
    await new Promise(r => setTimeout(r, 30));

    const qrBtn = document.getElementById('mobile-generate-qr-btn');
    assert.ok(qrBtn);
    qrBtn.click();
    await new Promise(r => setTimeout(r, 30));
    const pairReq = runtimeMessages.find(m => m.action === 'mobile:api' && m.path === '/mobile/pairing/start');
    assert.ok(pairReq, 'Expected /mobile/pairing/start message');
    assert.equal(pairReq.body.base_url, 'https://gateway.example:8443');
    assert.equal(document.getElementById('mobile-qr-img').getAttribute('src'), 'data:image/svg+xml;base64,PHN2Zy8+');

    const statusText = document.getElementById('mobile-connection-section').textContent;
    assert.match(statusText, /Pending: 2/);
    assert.match(statusText, /Foreground Sync Only/i);
    assert.match(statusText, /Background Push/i);

    const publicUrlInput = document.getElementById('mobile-public-url');
    const saveSettingsBtn = document.getElementById('save-erp-mobile');
    publicUrlInput.value = 'http://insecure.example:8443';
    saveSettingsBtn.click();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(storageState.assistantMobilePublicUrl, 'https://gateway.example:8443');

    publicUrlInput.value = 'https://tunnel.example.org/base';
    saveSettingsBtn.click();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(storageState.assistantMobilePublicUrl, 'https://tunnel.example.org');

    const syncCloudCheckbox = document.getElementById('mobile-sync-to-cloud');
    assert.ok(syncCloudCheckbox);
    assert.equal(syncCloudCheckbox.hasAttribute('checked'), false);
    syncCloudCheckbox.checked = true;
    saveSettingsBtn.click();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(storageState.assistantErpCloudGatewaySync, true);
});

test('background routes ERP/Mobile traffic to opt-in HTTPS gateway while blocking SSRF and keeping local solver private', async () => {
    const cloudBg = erpBgHarness({
        assistantBackendUrl: 'http://127.0.0.1:8010',
        assistantErpEnabled: true,
        assistantMobileEnabled: true,
        assistantErpToken: 'cloud-erp-tok',
        assistantMobileToken: 'cloud-mob-tok',
        assistantErpOrigins: ['https://erp.edu'],
        assistantMobilePublicUrl: 'https://ba-gateway.onrender.com',
        assistantErpCloudGatewaySync: true,
    });
    const syncRes = await cloudBg.send({
        action: 'erp:sync',
        items: [{title: 'Distributed Systems Lab', subject: 'CS410', due_at: '2026-12-26T10:00:00Z', status: 'Pending'}],
    });
    assert.equal(syncRes.ok, true);
    assert.equal(cloudBg.fetches[0].url, 'https://ba-gateway.onrender.com/erp/sync/local');
    assert.equal(cloudBg.fetches[0].options.headers.Authorization, 'Bearer cloud-erp-tok');

    const pairRes = await cloudBg.send({action: 'mobile:api', path: '/mobile/pairing/start', method: 'POST', body: {}});
    assert.equal(pairRes.ok, true);
    assert.equal(cloudBg.fetches[1].url, 'https://ba-gateway.onrender.com/mobile/pairing/start');
    assert.equal(cloudBg.fetches[1].options.headers.Authorization, 'Bearer cloud-mob-tok');

    // SSRF: metadata / private LAN IP rejected when syncing directly to cloud gateway
    const ssrfBg = erpBgHarness({
        assistantErpEnabled: true,
        assistantMobileEnabled: true,
        assistantErpToken: 'cloud-erp-tok',
        assistantMobileToken: 'cloud-mob-tok',
        assistantMobilePublicUrl: 'https://169.254.169.254',
        assistantErpCloudGatewaySync: true,
    });
    const blocked = await ssrfBg.send({action: 'mobile:api', path: '/mobile/devices', method: 'GET'});
    assert.equal(blocked.ok, false);
    assert.equal(ssrfBg.fetches.length, 0);
});
