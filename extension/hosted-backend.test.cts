const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function fixture(saved = {}) {
    let listener;
    const requests = [];
    const chrome = {
        alarms: {create() {}, onAlarm: {addListener() {}}},
        runtime: {id: 'ours', getURL: path => `chrome-extension://ours/${path}`,
            getManifest: () => ({version: 'fixture'}), onInstalled: {addListener() {}},
            onMessage: {addListener(fn) {listener = fn;}}},
        storage: {local: {get: async () => saved}},
        tabs: {query: async () => []},
    };
    const context = vm.createContext({chrome, URL, importScripts() {}, console,
        setTimeout(fn) {fn();}, setInterval() {return 1;}, clearInterval() {},
        AbortSignal: {timeout: () => ({})},
        fetch: async (url, options) => {
            requests.push({url, options});
            return {ok: true, status: 200, text: async () => '{"status":"ok"}'};
        }});
    vm.runInContext(fs.readFileSync(`${__dirname}/background.js`, 'utf8'), context);
    const send = (path='/health', method='GET', sender={id: 'ours', url: 'https://example.test'}) =>
        new Promise(resolve => listener({action: 'apiRequest', path, method, body: method === 'POST' ? {text:'fixture'} : undefined}, sender, resolve));
    return {send, requests};
}

test('saved hosted backend and password are used for health and inference', async () => {
    const h = fixture({assistantBackendUrl: ' https://browser-assistant.onrender.com/ ', assistantBackendToken: ' fixture-password '});
    assert.equal((await h.send()).ok, true);
    assert.equal((await h.send('/solve', 'POST')).ok, true);
    assert.deepEqual(h.requests.map(r => r.url), [
        'https://browser-assistant.onrender.com/health', 'https://browser-assistant.onrender.com/solve']);
    for (const {options} of h.requests) {
        assert.equal(options.headers.Authorization, 'Bearer fixture-password');
        assert.equal(options.redirect, 'error');
    }
});

test('empty settings retain loopback without sending a stale hosted password', async () => {
    const h = fixture({assistantBackendToken: 'stale-hosted-password'});
    assert.equal((await h.send()).ok, true);
    assert.equal(h.requests[0].url, 'http://127.0.0.1:8000/health');
    assert.equal(h.requests[0].options.headers.Authorization, undefined);
});

test('invalid remote settings are blocked instead of silently reaching a local server', async () => {
    for (const url of ['http://remote.example', 'https://user:pass@remote.example', 'https://remote.example/path',
        'https://remote.example/?secret=1', 'https://remote.example/#fragment', 'not-a-url']) {
        const h = fixture({assistantBackendUrl: url, assistantBackendToken: 'private'});
        assert.ok((await h.send()).error);
        assert.equal(h.requests.length, 0);
    }
});

test('hosted settings preserve the private history and sender guards', async () => {
    const h = fixture({assistantBackendUrl: 'https://browser-assistant.onrender.com', assistantBackendToken: 'private'});
    assert.ok((await h.send('/history')).error);
    assert.ok((await h.send('/health', 'GET', {id: 'other'})).error);
    assert.equal(h.requests.length, 0);
    assert.equal((await h.send('/history', 'GET', {id: 'ours', url: 'chrome-extension://ours/history.html'})).ok, true);
    assert.equal(h.requests.length, 1);
});
