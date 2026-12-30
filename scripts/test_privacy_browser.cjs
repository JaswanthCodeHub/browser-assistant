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

function startMockBackend() {
    const requests = [];
    return new Promise(resolve => {
        const server = createServer((req, res) => {
            let body = '';
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => {
                requests.push({ method: req.method, url: req.url, body });
                if (req.url === '/health') {
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ status: 'ok', version: '3.2.0', groq_configured: false }));
                    return;
                }
                if (req.url === '/history' && req.method === 'DELETE') {
                    res.writeHead(204);
                    res.end();
                    return;
                }
                res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
                res.end('<!doctype html><html><head><title>Privacy QA Fixture</title></head><body><h1>Fixture Page</h1><input type="password" value="secret123"><p>What is 2 + 2?</p></body></html>');
            });
        });
        server.listen(0, '127.0.0.1', () => resolve({ server, requests }));
    });
}

async function runPrivacyFlowInBrowser(browserLabel, launchOpts) {
    const { server, requests } = await startMockBackend();
    const profile = await mkdtemp(path.join(tmpdir(), `ba-priv-${browserLabel.toLowerCase()}-`));
    let context;
    try {
        context = await chromium.launchPersistentContext(profile, {
            ...launchOpts,
            headless: true,
            args: [
                '--disable-extensions-except=' + extension,
                '--load-extension=' + extension,
            ],
        });
        context.setDefaultTimeout(15_000);
        const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
        const base = worker.url().replace(/\/[^/]+$/, '');
        const port = server.address().port;
        const pageUrl = `http://127.0.0.1:${port}/practice`;

        // Seed preferences AND temporary sensitive cache
        await worker.evaluate(async (backendUrl) => {
            await chrome.storage.local.set({
                assistantBackendUrl: backendUrl,
                assistantBackendToken: 'keep-me',
                assistantAskMemory: { thread: [{ role: 'user', content: 'sensitive' }], rememberedContext: { screenshotDataUrl: 'data:image/png;base64,SENSITIVE' } },
                assistantLastGeneratedCode: { code: 'temp secret code' },
            });
        }, `http://127.0.0.1:${port}`);

        const webTab = await context.newPage();
        await webTab.goto(pageUrl);
        await webTab.waitForSelector('#assistant-root');
        // Open floating panel on the webpage first
        await webTab.keyboard.press('Backquote');
        await webTab.waitForSelector('#assistant-panel');

        const popup = await context.newPage();
        await popup.setViewportSize({ width: 380, height: 860 });
        await popup.goto(base + '/popup.html', { waitUntil: 'domcontentloaded' });

        // 1. Initial state is Normal Mode
        await popup.waitForFunction(() => document.getElementById('privacy-status-badge')?.textContent?.trim() === 'Normal Mode');
        assert.equal((await popup.locator('#privacy-subtitle').textContent()).trim(), 'AI Processing Ready');

        // Expand Privacy Settings and confirm honest limitation notice + capabilities
        await popup.locator('#privacy-settings-details summary').click();
        assert.ok((await popup.locator('#privacy-capabilities-list li').count()) >= 3);
        assert.match((await popup.locator('#privacy-limitation-note').textContent()) || '', /cannot|do not provide/i);

        // 2. Activate Privacy Mode -> closes webpage sidebar, clears temp data, keeps preferences!
        await popup.locator('#privacy-toggle-btn').click();
        await popup.waitForFunction(() => document.getElementById('privacy-status-badge')?.textContent?.trim() === 'Privacy Mode');
        assert.equal((await popup.locator('#privacy-subtitle').textContent()).trim(), 'AI Processing Paused');
        assert.equal(await popup.locator('#privacy-restore-btn').isVisible(), true);

        const sidebarDisplay = await webTab.evaluate(() => getComputedStyle(document.getElementById('assistant-root')).display);
        assert.equal(sidebarDisplay, 'none', `${browserLabel}: sidebar must close on Privacy Mode`);

        const storedAfterPause = await worker.evaluate(async () => chrome.storage.local.get([
            'assistantAskMemory',
            'assistantLastGeneratedCode',
            'assistantBackendUrl',
            'assistantBackendToken',
            'assistantPrivacyState',
        ]));
        assert.equal(storedAfterPause.assistantAskMemory, undefined, `${browserLabel}: ask memory must be cleared`);
        assert.equal(storedAfterPause.assistantLastGeneratedCode, undefined, `${browserLabel}: temp code must be cleared`);
        assert.equal(storedAfterPause.assistantBackendToken, 'keep-me', `${browserLabel}: preferences must be preserved`);
        assert.equal(storedAfterPause.assistantPrivacyState.phase, 'WAITING_FOR_USER_AUTH');

        // 3. Reopening floating panel on the webpage shows Privacy-Locked UI with zero AI buttons
        await webTab.keyboard.press('Backquote');
        await webTab.waitForSelector('.assistant-privacy-locked');
        assert.equal(await webTab.locator('#assistant-scan-btn').count(), 0);
        assert.equal(await webTab.locator('#assistant-privacy-restore-btn').count(), 1);

        // 4. Reload webpage while paused -> stays locked, sends zero AI/health requests!
        const reqsBeforeReload = requests.filter(r => r.url === '/health' || r.url === '/solve' || r.url === '/ask').length;
        await webTab.reload();
        await webTab.waitForSelector('#assistant-root', { state: 'attached' });
        await new Promise(r => setTimeout(r, 400));
        const postReloadDisplay = await webTab.evaluate(() => getComputedStyle(document.getElementById('assistant-root')).display);
        assert.equal(postReloadDisplay, 'none', `${browserLabel}: sidebar must stay closed after reload while paused`);
        const reqsAfterReload = requests.filter(r => r.url === '/health' || r.url === '/solve' || r.url === '/ask').length;
        assert.equal(reqsAfterReload, reqsBeforeReload, `${browserLabel}: zero /health or AI requests while paused`);

        // 5. Restore Assistant explicitly via popup -> returns to Normal Mode
        await popup.locator('#privacy-restore-btn').click();
        await popup.waitForFunction(() => document.getElementById('privacy-status-badge')?.textContent?.trim() === 'Normal Mode');
        assert.equal((await popup.locator('#privacy-subtitle').textContent()).trim(), 'AI Processing Ready');

        // 6. Activate Share-Safe Mode via button & verify status indicator
        await popup.locator('#share-safe-toggle-btn').click();
        await popup.waitForFunction(() => document.getElementById('privacy-status-badge')?.textContent?.trim() === 'Share-Safe Mode');

        // 7. Configure custom keyboard shortcut & verify persistence
        await popup.locator('#privacy-shortcut-input').fill('Alt+Shift+K');
        await popup.locator('#privacy-shortcut-input').dispatchEvent('change');
        await popup.waitForFunction(() => document.getElementById('popup-privacy-shortcut-kbd')?.textContent?.trim() === 'Alt+Shift+K');

        // 8. Close and reopen popup -> Share-Safe state & custom shortcut persist!
        await popup.reload({ waitUntil: 'domcontentloaded' });
        await popup.waitForFunction(() => document.getElementById('privacy-status-badge')?.textContent?.trim() === 'Share-Safe Mode');
        assert.equal((await popup.locator('#popup-privacy-shortcut-kbd').textContent()).trim(), 'Alt+Shift+K');

        // 9. Restore cleanly via webTab custom keyboard shortcut Alt+Shift+K
        await webTab.bringToFront();
        await webTab.keyboard.press('Alt+Shift+K');
        await popup.waitForFunction(() => document.getElementById('privacy-status-badge')?.textContent?.trim() === 'Normal Mode');

        // 10. Verify history page banner & temp cache cleanup button
        await popup.locator('#share-safe-toggle-btn').click();
        await popup.waitForFunction(() => document.getElementById('privacy-status-badge')?.textContent?.trim() === 'Share-Safe Mode');
        const historyPage = await context.newPage();
        await historyPage.goto(base + '/history.html', { waitUntil: 'domcontentloaded' });
        await historyPage.waitForSelector('#history-privacy-banner:not([hidden])');
        assert.match((await historyPage.locator('#history-privacy-banner').textContent()) || '', /Share-Safe Mode/i);
    } finally {
        await context?.close().catch(() => {});
        await new Promise(resolve => server.close(resolve));
        await rm(profile, { recursive: true, force: true }).catch(() => {});
    }
}

const playwrightChromiumPath = chromium.executablePath();
test('Privacy & Share-Safe end-to-end flow in Chromium', {
    timeout: 120_000,
    skip: !existsSync(playwrightChromiumPath) ? 'Playwright Chromium binary not installed (branded Chrome 137+ disables --load-extension); run npx playwright install chromium' : false,
}, async () => {
    await runPrivacyFlowInBrowser('Chromium', { channel: 'chromium' });
});

const edgePath = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
test('Privacy & Share-Safe end-to-end flow in Microsoft Edge', {
    timeout: 120_000,
    skip: !existsSync(edgePath) ? 'Microsoft Edge executable not found' : false,
}, async () => {
    await runPrivacyFlowInBrowser('Edge', { executablePath: edgePath });
});
