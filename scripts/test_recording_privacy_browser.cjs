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
            requests.push({ method: req.method, url: req.url, headers: req.headers });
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
                res.end(JSON.stringify({ answer: 'ok', provider: 'mock' }));
                return;
            }
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end('<!doctype html><html><head><title>Recording Demo</title></head><body><h1>Tutorial Page</h1></body></html>');
        });
        server.listen(0, '127.0.0.1', () => resolve({ server, requests }));
    });
}

async function runRecordingPrivacyE2E(label, launchOpts) {
    const { server, requests } = await startMockServer();
    const profile = await mkdtemp(path.join(tmpdir(), `ba-rec-${label.toLowerCase()}-`));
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

        // Seed temp sensitive cache + preserved preference
        await worker.evaluate(async url => {
            await chrome.storage.local.set({
                assistantAskMemory: { turns: ['hide-this-during-recording'] },
                assistantLastGeneratedCode: 'secret-demo-code',
                assistantBackendUrl: url,
                assistantBackendToken: 'keep-recording-pref',
            });
        }, `http://127.0.0.1:${port}`);

        const webTab = await context.newPage();
        await webTab.goto(`http://127.0.0.1:${port}/demo`);
        await webTab.waitForSelector('#assistant-root');
        await webTab.keyboard.press('Backquote');
        await webTab.waitForSelector('#assistant-panel');

        const popup = await context.newPage();
        await popup.setViewportSize({ width: 400, height: 960 });
        await popup.goto(`${base}/popup.html`, { waitUntil: 'domcontentloaded' });
        await popup.waitForFunction(() => document.getElementById('server-status')?.textContent?.includes('v3.5.0'));

        // Open Private Workspace window to confirm auxiliary window closure
        const pwsPromise = context.waitForEvent('page', p => p.url().endsWith('/private-workspace.html'));
        await popup.locator('#open-private-workspace-btn').click();
        const pwsPage = await pwsPromise;
        await pwsPage.waitForSelector('#pws-panel-overview');
        const pwsClosePromise = new Promise(resolve => pwsPage.once('close', () => resolve(true)));

        // 1. Start Recording Privacy Mode
        await popup.locator('#recording-start-btn').click();
        await popup.waitForFunction(() => document.getElementById('privacy-status-badge')?.textContent?.trim() === 'Recording Privacy Mode');
        await popup.waitForFunction(() => document.getElementById('rec-val-state')?.textContent?.trim() === 'ACTIVE');
        assert.equal((await popup.locator('#rec-val-ai').textContent()).trim(), 'PAUSED');
        assert.equal((await popup.locator('#rec-val-auto').textContent()).trim(), 'STOPPED');
        assert.equal((await popup.locator('#server-status').textContent()).trim(), 'paused (Recording Privacy Mode)');

        // Floating panel closed and Private Workspace auxiliary window closed
        assert.equal(await pwsClosePromise, true);
        const sidebarDisplay = await webTab.evaluate(() => getComputedStyle(document.getElementById('assistant-root')).display);
        assert.equal(sidebarDisplay, 'none', `${label}: sidebar must close on Recording Privacy Mode`);

        // Temp data cleared; user preferences preserved
        const stored = await worker.evaluate(async () => chrome.storage.local.get([
            'assistantAskMemory',
            'assistantLastGeneratedCode',
            'assistantBackendToken',
        ]));
        assert.equal(stored.assistantAskMemory, undefined);
        assert.equal(stored.assistantLastGeneratedCode, undefined);
        assert.equal(stored.assistantBackendToken, 'keep-recording-pref');

        // AI request blocked with 423 recording_privacy_mode_active
        const blocked = await popup.evaluate(async () => chrome.runtime.sendMessage({
            action: 'apiRequest',
            path: '/ask',
            method: 'POST',
            body: { question: 'Blocked during recording?' },
        }));
        assert.equal(blocked.status, 423);
        assert.equal(blocked.data.detail.code, 'recording_privacy_mode_active');

        // 2. Toggle View Recording Mode Status
        await popup.locator('#recording-status-toggle-btn').click();
        assert.equal(await popup.locator('#recording-status-grid').isVisible(), false);
        await popup.locator('#recording-status-toggle-btn').click();
        assert.equal(await popup.locator('#recording-status-grid').isVisible(), true);

        // 3. Reload popup -> Recording Privacy Mode persists cleanly
        await popup.reload({ waitUntil: 'domcontentloaded' });
        await popup.waitForFunction(() => document.getElementById('privacy-status-badge')?.textContent?.trim() === 'Recording Privacy Mode');

        // 4. Stop Recording Privacy Mode -> stays paused awaiting confirmation
        await popup.locator('#recording-stop-btn').click();
        await popup.waitForFunction(() => document.getElementById('rec-val-state')?.textContent?.trim() === 'STOPPED');
        assert.equal((await popup.locator('#privacy-status-badge').textContent()).trim(), 'Recording Privacy Mode');

        // 5. Restore Assistant -> Cancel keeps locked -> Confirm restores, verifies /health, unhides UI
        await popup.locator('#recording-restore-btn').click();
        assert.equal(await popup.locator('#recording-restore-confirm').isVisible(), true);
        await popup.locator('#recording-restore-confirm-no').click();
        assert.equal((await popup.locator('#privacy-status-badge').textContent()).trim(), 'Recording Privacy Mode');

        const healthBefore = requests.filter(r => r.url === '/health').length;
        await popup.locator('#recording-restore-btn').click();
        await popup.locator('#recording-restore-confirm-yes').click();
        await popup.waitForFunction(() => document.getElementById('privacy-status-badge')?.textContent?.trim() === 'Normal Mode');
        await popup.waitForFunction(() => document.getElementById('server-status')?.textContent?.includes('v3.5.0'));
        assert.ok(requests.filter(r => r.url === '/health').length > healthBefore, `${label}: restore must verify backend /health`);

        await webTab.waitForFunction(() => getComputedStyle(document.getElementById('assistant-root')).display !== 'none');
        const restoredDisplay = await webTab.evaluate(() => getComputedStyle(document.getElementById('assistant-root')).display);
        assert.notEqual(restoredDisplay, 'none', `${label}: assistant trigger should be restored after confirmation`);
    } finally {
        await context?.close().catch(() => {});
        await new Promise(resolve => server.close(resolve));
        await rm(profile, { recursive: true, force: true }).catch(() => {});
    }
}

const playwrightChromiumPath = chromium.executablePath();
test('Recording Privacy Mode lifecycle in Chromium', {
    timeout: 120_000,
    skip: !existsSync(playwrightChromiumPath) ? 'Playwright Chromium binary not installed (branded Chrome 137+ disables --load-extension)' : false,
}, async () => {
    await runRecordingPrivacyE2E('Chromium', { channel: 'chromium' });
});

const edgePath = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
test('Recording Privacy Mode lifecycle in Microsoft Edge', {
    timeout: 120_000,
    skip: !existsSync(edgePath) ? 'Microsoft Edge executable not found' : false,
}, async () => {
    await runRecordingPrivacyE2E('Edge', { executablePath: edgePath });
});
