const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { existsSync } = require('node:fs');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const extension = path.resolve(process.env.ASSISTANT_TEST_EXTENSION || path.join(root, 'extension'));

function startMockServer() {
    const requests = [];
    return new Promise(resolve => {
        const server = createServer((req, res) => {
            let body = '';
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => {
                requests.push({ method: req.method, url: req.url, headers: req.headers, body });
                if (req.url === '/health') {
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({
                        status: 'ok',
                        version: '3.5.0',
                        groq_configured: true,
                        gemini_configured: false,
                        assistant_modes_supported: ['normal', 'privacy', 'collaborative', 'recording'],
                        collaborative_mode_supported: true,
                        recording_privacy_mode_supported: true,
                    }));
                    return;
                }
                if (req.url === '/ask') {
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ answer: 'Collaborative AI response OK', provider: 'mock' }));
                    return;
                }
                res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
                res.end('<!doctype html><html><head><title>Collaborative Demo</title></head><body><h1>Authorized Screen Share</h1><p>Practice question page.</p></body></html>');
            });
        });
        server.listen(0, '127.0.0.1', () => resolve({ server, requests }));
    });
}

async function runCollaborativeE2E(label, launchOpts) {
    const { server, requests } = await startMockServer();
    const profile = await mkdtemp(path.join(tmpdir(), `ba-collab-${label.toLowerCase()}-`));
    let context;
    try {
        context = await chromium.launchPersistentContext(profile, {
            ...launchOpts,
            headless: true,
            args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
        });
        context.setDefaultTimeout(15_000);
        const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
        const base = worker.url().replace(/\/[^/]+$/, '');
        const port = server.address().port;
        const pageUrl = `http://127.0.0.1:${port}/demo`;

        const sharedTab = await context.newPage();
        await sharedTab.goto(pageUrl);
        await sharedTab.waitForSelector('#assistant-root');

        const popup = await context.newPage();
        await popup.setViewportSize({ width: 390, height: 920 });
        await popup.goto(base + '/popup.html', { waitUntil: 'domcontentloaded' });
        await popup.locator('#backend-url').fill(`http://127.0.0.1:${port}`);
        await popup.locator('#save-backend').click();
        await popup.waitForFunction(() => document.getElementById('server-status')?.textContent?.includes('v3.5.0'));

        // 1. Refuse activation without consent checkbox
        await popup.locator('#collaborative-mode-btn').click();
        await popup.waitForFunction(() => document.getElementById('privacy-action-status')?.textContent?.includes('consent'));
        assert.equal((await popup.locator('#privacy-status-badge').textContent()).trim(), 'Normal Mode');

        // 2. Consent + activate Collaborative Mode -> exact status panel values verified
        await popup.locator('#collaborative-consent-checkbox').check();
        await popup.locator('#collaborative-mode-btn').click();
        await popup.waitForFunction(() => document.getElementById('privacy-status-badge')?.textContent?.trim() === 'Collaborative Mode');
        await popup.waitForFunction(() => document.getElementById('col-val-backend')?.textContent?.trim() === 'CONNECTED');
        assert.equal((await popup.locator('#col-val-mode').textContent()).trim(), 'ACTIVE');
        assert.equal((await popup.locator('#col-val-ai').textContent()).trim(), 'RUNNING');
        assert.equal((await popup.locator('#col-val-auto').textContent()).trim(), 'ENABLED');
        assert.equal((await popup.locator('#col-val-privacy').textContent()).trim(), 'ACTIVE');

        // 3. Visible disclosure banner rendered on shared webpage
        await sharedTab.waitForSelector('#assistant-collaborative-disclosure');
        const disclosureText = await sharedTab.locator('#assistant-collaborative-disclosure').textContent();
        assert.match(disclosureText || '', /Collaborative Mode.*AI Running.*Automation Enabled/i);

        // 4. Actual AI request (/ask) succeeds during active Collaborative Mode with X-Assistant-Mode: collaborative
        const askRes = await popup.evaluate(async () => chrome.runtime.sendMessage({
            action: 'apiRequest',
            path: '/ask',
            method: 'POST',
            body: { question: 'Verify active AI in collaborative mode' },
        }));
        assert.equal(askRes.ok, true, `${label}: /ask must succeed during Collaborative Mode`);
        const askHttp = requests.filter(r => r.url === '/ask').at(-1);
        assert.ok(askHttp, `${label}: backend must receive /ask`);
        assert.equal(askHttp.headers['x-assistant-mode'], 'collaborative');

        // 5. Pause AI Processing / Resume AI Processing (backend stays CONNECTED)
        await popup.locator('#col-ai-toggle-btn').click();
        await popup.waitForFunction(() => document.getElementById('col-val-ai')?.textContent?.trim() === 'PAUSED');
        assert.equal((await popup.locator('#col-val-backend').textContent()).trim(), 'CONNECTED');
        await popup.locator('#col-ai-toggle-btn').click();
        await popup.waitForFunction(() => document.getElementById('col-val-ai')?.textContent?.trim() === 'RUNNING');

        // 6. Stop Automation / Enable Automation
        await popup.locator('#col-auto-toggle-btn').click();
        await popup.waitForFunction(() => document.getElementById('col-val-auto')?.textContent?.trim() === 'DISABLED');
        assert.match((await sharedTab.locator('#assistant-collaborative-disclosure').textContent()) || '', /Automation Disabled/i);
        await popup.locator('#col-auto-toggle-btn').click();
        await popup.waitForFunction(() => document.getElementById('col-val-auto')?.textContent?.trim() === 'ENABLED');

        // 7. Reload preserves Collaborative Mode state and visible disclosure
        await popup.reload({ waitUntil: 'domcontentloaded' });
        await popup.waitForFunction(() => document.getElementById('privacy-status-badge')?.textContent?.trim() === 'Collaborative Mode');
        await popup.waitForFunction(() => document.getElementById('col-val-ai')?.textContent?.trim() === 'RUNNING');

        // 8. End Collaborative Session cleanly returns to Normal Mode & removes disclosure
        await popup.locator('#col-end-btn').click();
        await popup.waitForFunction(() => document.getElementById('privacy-status-badge')?.textContent?.trim() === 'Normal Mode');
        await sharedTab.waitForFunction(() => !document.getElementById('assistant-collaborative-disclosure'));

        // 9. Privacy Mode still works independently
        await popup.locator('#privacy-toggle-btn').click();
        await popup.waitForFunction(() => document.getElementById('privacy-status-badge')?.textContent?.trim() === 'Privacy Mode');
        assert.equal((await popup.locator('#server-status').textContent()).trim(), 'paused (Privacy Mode)');
    } finally {
        await context?.close().catch(() => {});
        await new Promise(resolve => server.close(resolve));
        await rm(profile, { recursive: true, force: true }).catch(() => {});
    }
}

const playwrightChromiumPath = chromium.executablePath();
test('Collaborative Mode active AI & controls in Chromium', {
    timeout: 120_000,
    skip: !existsSync(playwrightChromiumPath) ? 'Playwright Chromium binary not installed (branded Chrome 137+ disables --load-extension)' : false,
}, async () => {
    await runCollaborativeE2E('Chromium', { channel: 'chromium' });
});

const edgePath = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
test('Collaborative Mode active AI & controls in Microsoft Edge', {
    timeout: 120_000,
    skip: !existsSync(edgePath) ? 'Microsoft Edge executable not found' : false,
}, async () => {
    await runCollaborativeE2E('Edge', { executablePath: edgePath });
});
