const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const extDir = __dirname;
const answerRequestsSrc = fs.readFileSync(path.join(extDir, 'answer-requests.js'), 'utf8');
const backgroundSrc = fs.readFileSync(path.join(extDir, 'background.js'), 'utf8');

test('answer-requests does not retry 402 upgrade_required or 429 quota_exceeded', () => {
    const ctx = vm.createContext({ window: undefined, console, Error, Number, RegExp, Array, String });
    ctx.window = ctx;
    vm.runInContext(answerRequestsSrc, ctx);
    const api = ctx.BrowserAssistantAnswerRequests;

    const upgradeErr = api.failure({
        status: 402,
        data: { detail: { code: 'upgrade_required', message: 'Vision Scan requires Pro.' } },
    });
    assert.equal(api.temporary(upgradeErr), false);

    const quotaErr = api.failure({
        status: 429,
        data: { detail: { code: 'quota_exceeded', message: 'Daily free Text Scan limit reached (10/day).' } },
    });
    assert.equal(api.temporary(quotaErr), false);
});

test('background propagates X-Client-Id / X-License-Key and blocks billing routes from content scripts', async () => {
    let listener = null;
    const store = { assistantLicenseKey: 'BA-PRO-TEST-1234-5678' };
    const fetchCalls = [];
    const createdTabs = [];
    const chrome = {
        runtime: {
            id: 'ext-1',
            getURL: (p = '') => `chrome-extension://ext-1/${p}`,
            onMessage: { addListener(fn) { listener = fn; } },
            onInstalled: { addListener() {} },
            onStartup: { addListener() {} },
        },
        storage: {
            local: {
                async get(keys) {
                    const out = {};
                    for (const k of Array.isArray(keys) ? keys : [keys]) if (k in store) out[k] = store[k];
                    return out;
                },
                async set(obj) { Object.assign(store, obj); },
                async remove(k) { delete store[k]; },
            },
            session: { async get() { return {}; }, async set() {}, async remove() {} },
        },
        tabs: {
            create: async opts => { createdTabs.push(opts); },
            onUpdated: { addListener() {} },
            onRemoved: { addListener() {} },
        },
        commands: { onCommand: { addListener() {} } },
        alarms: { onAlarm: { addListener() {} }, create() {}, clear: async () => true },
        system: { display: { getInfo: async () => [], onDisplayChanged: { addListener() {} } } },
    };
    const ctx = vm.createContext({
        chrome,
        URL,
        Date,
        Set,
        Map,
        console,
        setTimeout,
        clearTimeout,
        AbortSignal,
        crypto: { randomUUID: () => 'client-uuid-1234-5678' },
        importScripts() {},
        fetch: async (url, init) => {
            fetchCalls.push({ url, init });
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({ licensing_enabled: true, plan: 'pro', license_valid: true }),
            };
        },
        globalThis: undefined,
    });
    ctx.globalThis = ctx;
    vm.runInContext(backgroundSrc, ctx);

    const send = (msg, sender) => new Promise(resolve => listener(msg, sender, resolve));
    const tabSender = { id: 'ext-1', url: 'https://example.com', tab: { id: 1 } };
    const popupSender = { id: 'ext-1', url: 'chrome-extension://ext-1/popup.html' };

    // Content script cannot read license status or open checkout.
    const tabBilling = await send({ action: 'apiRequest', path: '/billing/status', method: 'GET' }, tabSender);
    assert.match(tabBilling.error, /popup/i);
    const tabCheckout = await send({ action: 'billing:openCheckout' }, tabSender);
    assert.equal(tabCheckout.ok, false);

    // Popup succeeds and forwards X-Client-Id + X-License-Key headers.
    const popupBilling = await send({ action: 'apiRequest', path: '/billing/status', method: 'GET' }, popupSender);
    assert.equal(popupBilling.ok, true);
    assert.equal(fetchCalls[0].init.headers['X-License-Key'], 'BA-PRO-TEST-1234-5678');
    assert.equal(fetchCalls[0].init.headers['X-Client-Id'], 'client-uuid-1234-5678');

    const checkout = await send({ action: 'billing:openCheckout' }, popupSender);
    assert.equal(checkout.ok, true);
    assert.equal(createdTabs[0].url, 'http://127.0.0.1:8000/billing/checkout');
});
