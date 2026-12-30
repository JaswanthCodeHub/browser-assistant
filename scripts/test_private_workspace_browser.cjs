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
            requests.push({ method: req.method, url: req.url });
            if (req.url === '/health') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ status: 'ok', version: '3.4.0', groq_configured: true, gemini_configured: false }));
                return;
            }
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end('<!doctype html><html><head><title>Shared Deck</title></head><body><h1>Shared Presentation</h1><p>Public slide content only.</p></body></html>');
        });
        server.listen(0, '127.0.0.1', () => resolve({ server, requests }));
    });
}

async function runPrivateWorkspaceE2E(label, launchOpts) {
    const { server, requests } = await startMockServer();
    const profile = await mkdtemp(path.join(tmpdir(), `ba-pws-${label.toLowerCase()}-`));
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
        const sharedUrl = `http://127.0.0.1:${port}/practice`;

        const sharedTab = await context.newPage();
        await sharedTab.goto(sharedUrl);
        await sharedTab.waitForSelector('#assistant-root');
        await sharedTab.keyboard.press('Backquote');
        await sharedTab.waitForSelector('#assistant-panel');

        // 1. Open popup and launch independent Private Workspace window
        const popup = await context.newPage();
        await popup.setViewportSize({ width: 380, height: 860 });
        await popup.goto(base + '/popup.html', { waitUntil: 'domcontentloaded' });
        const pwsPagePromise = context.waitForEvent('page', p => p.url().endsWith('/private-workspace.html'));
        await popup.locator('#open-private-workspace-btn').click();
        const pwsPage = await pwsPagePromise;
        await pwsPage.waitForSelector('#pws-panel-overview');

        // Confirm honest OS capture-exclusion disclosure is visible
        assert.match((await pwsPage.locator('#pws-capture-disclosure').textContent()) || '', /does not provide OS or browser screen-capture exclusion/i);

        // 2. Create a Private Note and verify it persists & never leaks into Shared Workspace webpage DOM/storage
        await pwsPage.locator('#pws-tab-notes').click();
        await pwsPage.locator('#pws-note-title').fill('Private Cue Card');
        await pwsPage.locator('#pws-note-tags').fill('demo,private');
        await pwsPage.locator('#pws-note-body').fill('SUPER_PRIVATE_PRESENTER_NOTE_DO_NOT_SHARE_123');
        await pwsPage.locator('#pws-note-save-btn').click();
        await pwsPage.waitForFunction(() => document.getElementById('pws-notes-list')?.textContent?.includes('Private Cue Card'));

        const sharedLeakCheck = await sharedTab.evaluate(() => ({
            dom: document.documentElement.innerHTML.includes('SUPER_PRIVATE_PRESENTER_NOTE_DO_NOT_SHARE_123'),
            local: JSON.stringify(localStorage).includes('SUPER_PRIVATE_PRESENTER_NOTE_DO_NOT_SHARE_123'),
            session: JSON.stringify(sessionStorage).includes('SUPER_PRIVATE_PRESENTER_NOTE_DO_NOT_SHARE_123'),
        }));
        assert.deepEqual(sharedLeakCheck, { dom: false, local: false, session: false }, `${label}: private note must never appear in shared webpage`);

        // 3. Configure API settings inside Private Workspace and verify Test Connection
        await pwsPage.locator('#pws-tab-config').click();
        await pwsPage.locator('#pws-backend-url').fill(`http://127.0.0.1:${port}`);
        await pwsPage.locator('#pws-backend-token').fill('pws-secret-pass');
        await pwsPage.locator('#pws-save-config-btn').click();
        await pwsPage.waitForFunction(() => document.getElementById('pws-config-status')?.textContent?.includes('saved'));
        await pwsPage.locator('#pws-test-conn-btn').click();
        await pwsPage.waitForFunction(() => document.getElementById('pws-config-status')?.textContent?.includes('v3.4.0'));

        // 4. Activate Share-Safe Mode from Private Workspace -> closes Shared Workspace floating panel & stops AI calls
        await pwsPage.locator('#pws-tab-overview').click();
        await pwsPage.locator('#pws-share-safe-btn').click();
        await pwsPage.waitForFunction(() => document.getElementById('pws-mode-badge')?.textContent?.trim() === 'Share-Safe Mode');
        assert.equal((await pwsPage.locator('#pws-ai-state').textContent()).trim(), 'AI Paused');

        const panelDisplay = await sharedTab.evaluate(() => getComputedStyle(document.getElementById('assistant-root')).display);
        assert.equal(panelDisplay, 'none', `${label}: shared floating panel must close on Share-Safe`);

        const reqsPausedBefore = requests.filter(r => r.url === '/health' || r.url === '/solve' || r.url === '/ask').length;
        await pwsPage.locator('#pws-tab-config').click();
        await pwsPage.locator('#pws-test-conn-btn').click();
        await pwsPage.waitForFunction(() => document.getElementById('pws-config-status')?.textContent?.includes('Privacy Mode'));
        const reqsPausedAfter = requests.filter(r => r.url === '/health' || r.url === '/solve' || r.url === '/ask').length;
        assert.equal(reqsPausedAfter, reqsPausedBefore, `${label}: zero backend health/AI requests while paused`);

        // 5. Restore Assistant & confirm Private Note + API config survived intact
        await pwsPage.locator('#pws-tab-overview').click();
        await pwsPage.locator('#pws-end-restore-btn').click();
        await pwsPage.waitForFunction(() => document.getElementById('pws-mode-badge')?.textContent?.trim() === 'Normal Mode');

        await pwsPage.reload({ waitUntil: 'domcontentloaded' });
        await pwsPage.locator('#pws-tab-notes').click();
        await pwsPage.waitForFunction(() => document.getElementById('pws-notes-list')?.textContent?.includes('Private Cue Card'));
        await pwsPage.locator('#pws-tab-config').click();
        assert.equal(await pwsPage.locator('#pws-backend-url').inputValue(), `http://127.0.0.1:${port}`);
        assert.equal(await pwsPage.locator('#pws-backend-token').inputValue(), 'pws-secret-pass');
    } finally {
        await context?.close().catch(() => {});
        await new Promise(resolve => server.close(resolve));
        await rm(profile, { recursive: true, force: true }).catch(() => {});
    }
}

const playwrightChromiumPath = chromium.executablePath();
test('Private Workspace isolation & Share-Safe lifecycle in Chromium', {
    timeout: 120_000,
    skip: !existsSync(playwrightChromiumPath) ? 'Playwright Chromium binary not installed (branded Chrome 137+ disables --load-extension)' : false,
}, async () => {
    await runPrivateWorkspaceE2E('Chromium', { channel: 'chromium' });
});

const edgePath = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
test('Private Workspace isolation & Share-Safe lifecycle in Microsoft Edge', {
    timeout: 120_000,
    skip: !existsSync(edgePath) ? 'Microsoft Edge executable not found' : false,
}, async () => {
    await runPrivateWorkspaceE2E('Edge', { executablePath: edgePath });
});
