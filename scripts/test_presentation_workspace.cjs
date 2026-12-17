const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { mkdir, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const extension = path.resolve(process.env.ASSISTANT_TEST_EXTENSION || path.join(root, 'extension'));
const screenshotDir = process.env.PW_SCREENSHOT_DIR || '';

function startFixtureServer() {
    return new Promise(resolve => {
        const server = createServer((req, res) => {
            if (req.url === '/health') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ status: 'ok', groq_configured: false }));
                return;
            }
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Presentation Fixture Page</title></head>
                <body style="font-family:system-ui;padding:24px;"><h1>Presentation Slides</h1><p>What is 2 + 2? A. 3 B. 4</p></body></html>`);
        });
        server.listen(0, '127.0.0.1', () => resolve(server));
    });
}

test('Presentation Workspace UI, themes, dual-display mock, disconnect fallback, and accessibility in Chromium', { timeout: 120_000 }, async () => {
    const server = await startFixtureServer();
    const profile = await mkdtemp(path.join(tmpdir(), 'ba-pw-'));
    const context = await chromium.launchPersistentContext(profile, {
        channel: 'chromium',
        headless: true,
        args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
    });

    try {
        context.setDefaultTimeout(12_000);
        const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
        const base = worker.url().replace(/\/[^/]+$/, '');
        const pageUrl = `http://127.0.0.1:${server.address().port}/practice`;

        // Open a real web tab first so Start Workspace has a target tab.
        const targetTab = await context.newPage();
        await targetTab.goto(pageUrl);
        await targetTab.waitForSelector('#assistant-root');

        const popup = await context.newPage();
        await popup.setViewportSize({ width: 380, height: 820 });
        await popup.goto(base + '/popup.html', { waitUntil: 'domcontentloaded' });

        // 1. Presentation Workspace must be OFF by default.
        const enabledCheckbox = popup.locator('#pw-enabled');
        await enabledCheckbox.waitFor();
        assert.equal(await enabledCheckbox.isChecked(), false);
        assert.equal(await popup.locator('#pw-body').isHidden(), true);
        assert.equal((await popup.locator('#pw-status-badge').textContent()).trim(), 'Inactive');

        // 2. Enable Presentation Workspace cleanly -> verify Single-Display mode on Chromium headless.
        await enabledCheckbox.click();
        await popup.locator('#pw-body').waitFor({ state: 'visible' });
        await popup.waitForFunction(() => document.getElementById('pw-display-summary')?.textContent?.includes('1 display active'));
        assert.match((await popup.locator('#pw-display-summary').textContent()) || '', /1 display active/i);

        // Verify share app guides switch across all 5 apps.
        await popup.locator('#pw-share-guide summary').click();
        for (const preset of ['teams', 'meet', 'zoom', 'obs', 'windows']) {
            await popup.locator('#pw-share-app').selectOption(preset);
            const stepsCount = await popup.locator('#pw-share-steps li').count();
            assert.ok(stepsCount >= 3, `Expected guidance steps for ${preset}`);
        }
        await popup.locator('#pw-share-app').selectOption('teams');

        if (screenshotDir) {
            await mkdir(screenshotDir, { recursive: true });
            await popup.screenshot({ path: path.join(screenshotDir, 'v307_popup_single_light.png'), fullPage: true });
        }

        // 3. Inject mocked Dual-Display topology into the real SW (mocked display API inside Chrome SW; NOT dual physical hardware).
        await worker.evaluate(() => {
            let mockedDisplays = [
                {
                    id: 'mock-primary',
                    name: 'Laptop Display',
                    isPrimary: true,
                    isEnabled: true,
                    isInternal: true,
                    bounds: { left: 0, top: 0, width: 1920, height: 1080 },
                    workArea: { left: 0, top: 0, width: 1920, height: 1032 },
                    dpiX: 120,
                    dpiY: 120,
                    displayZoomFactor: 1.25,
                    rotation: 0,
                },
                {
                    id: 'mock-external',
                    name: 'External 1440p Monitor',
                    isPrimary: false,
                    isEnabled: true,
                    isInternal: false,
                    bounds: { left: 1920, top: 0, width: 2560, height: 1440 },
                    workArea: { left: 1920, top: 0, width: 2560, height: 1392 },
                    dpiX: 96,
                    dpiY: 96,
                    displayZoomFactor: 1,
                    rotation: 0,
                },
            ];
            let displayCb = null;
            chrome.system = {
                display: {
                    getInfo: cb => cb(mockedDisplays),
                    onDisplayChanged: {
                        addListener(fn) {
                            displayCb = fn;
                        },
                    },
                },
            };
            // Expose helper on globalThis inside test SW for live disconnect simulation.
            globalThis.__pwTestSetDisplays = next => {
                mockedDisplays = next;
                if (typeof displayCb === 'function') displayCb();
            };
            // Avoid out-of-bounds OS window creation failure on headless 1920x1080 desktop by wrapping windows.create/update safely.
            const origCreate = chrome.windows.create.bind(chrome.windows);
            const origUpdate = chrome.windows.update.bind(chrome.windows);
            globalThis.__pwLastRequestedBounds = null;
            chrome.windows.create = async opts => {
                globalThis.__pwLastRequestedBounds = { left: opts.left, top: opts.top, width: opts.width, height: opts.height };
                return origCreate({ ...opts, left: 40, top: 40 });
            };
            chrome.windows.update = async (id, opts) => {
                globalThis.__pwLastRequestedBounds = {
                    left: opts.left ?? globalThis.__pwLastRequestedBounds?.left,
                    top: opts.top ?? globalThis.__pwLastRequestedBounds?.top,
                    width: opts.width ?? globalThis.__pwLastRequestedBounds?.width,
                    height: opts.height ?? globalThis.__pwLastRequestedBounds?.height,
                };
                const safeOpts = { ...opts };
                // Map virtual multi-monitor coords safely inside headless Chromium's virtual desktop while preserving __pwLastRequestedBounds.
                if (typeof safeOpts.left === 'number' && safeOpts.left > 240) safeOpts.left = 40;
                if (typeof safeOpts.width === 'number' && safeOpts.width > 520) safeOpts.width = 480;
                if (typeof safeOpts.height === 'number' && safeOpts.height > 540) safeOpts.height = 520;
                return origUpdate(id, safeOpts);
            };
        });

        await popup.locator('#pw-detect-displays').click();
        await popup.waitForFunction(() => document.getElementById('pw-display-summary')?.textContent?.includes('2 extended displays'));
        assert.equal(await popup.locator('.pw-preview-box').count(), 2);

        // Adjust dimensions and Dark Theme, then verify Dark Theme styling + arrangement preview.
        await popup.locator('#pw-theme').selectOption('dark');
        await popup.locator('#pw-width').fill('480');
        await popup.locator('#pw-width').dispatchEvent('change');
        await popup.locator('#pw-height').fill('680');
        await popup.locator('#pw-height').dispatchEvent('change');

        await popup.waitForFunction(() => document.body.dataset.tone === 'dark');
        if (screenshotDir) {
            await popup.screenshot({ path: path.join(screenshotDir, 'v307_popup_dual_dark.png'), fullPage: true });
        }

        // Start Workspace -> must verify single workspace window positioned on Secondary Display bounds + Dark theme applied!
        const [tabId] = await worker.evaluate(async url => {
            const list = await chrome.tabs.query({ url });
            return [list[0]?.id];
        }, pageUrl);
        assert.ok(tabId);

        const workspacePagePromise = context.waitForEvent('page', p => p.url().endsWith('/detached-panel.html'));
        const startResp = await popup.evaluate(id => chrome.runtime.sendMessage({ action: 'presentation:start', targetTabId: id }), tabId);
        assert.equal(startResp.ok, true);
        assert.equal(startResp.state.status, 'active');
        assert.equal(startResp.state.resolvedWorkspaceDisplayId, 'mock-external');

        const requestedBounds = await worker.evaluate(() => globalThis.__pwLastRequestedBounds);
        assert.ok(requestedBounds.left >= 1920 && requestedBounds.left + requestedBounds.width <= 4480);

        const workspacePage = await workspacePagePromise;
        await workspacePage.locator('#pw-detached-bar').waitFor({ state: 'visible' });
        await workspacePage.locator('#assistant-scan-btn').waitFor();
        await workspacePage.waitForFunction(() => document.body.dataset.tone === 'dark');
        assert.match((await workspacePage.locator('#pw-detached-badge').textContent()) || '', /External 1440p Monitor/i);

        if (screenshotDir) {
            await workspacePage.screenshot({ path: path.join(screenshotDir, 'v307_workspace_dark.png'), fullPage: true });
        }

        // Toggle Theme inside workspace window -> Dark -> Light updates both workspace & popup!
        await workspacePage.locator('#pw-detached-theme').click();
        await workspacePage.waitForFunction(() => document.body.dataset.tone === 'light');
        await popup.waitForFunction(() => document.body.dataset.tone === 'light');

        if (screenshotDir) {
            await workspacePage.screenshot({ path: path.join(screenshotDir, 'v307_workspace_light.png'), fullPage: true });
        }

        // Keyboard accessibility check: Tab navigates focusable workspace bar controls cleanly.
        await workspacePage.locator('#pw-detached-theme').focus();
        await workspacePage.keyboard.press('Tab');
        const focusedId = await workspacePage.evaluate(() => document.activeElement?.id);
        assert.equal(focusedId, 'pw-detached-fit');

        // Simulate Secondary Monitor Disconnection while workspace is open!
        await worker.evaluate(() => {
            globalThis.__pwTestSetDisplays([
                {
                    id: 'mock-primary',
                    name: 'Laptop Display',
                    isPrimary: true,
                    isEnabled: true,
                    isInternal: true,
                    bounds: { left: 0, top: 0, width: 1920, height: 1080 },
                    workArea: { left: 0, top: 0, width: 1920, height: 1032 },
                    dpiX: 120,
                    dpiY: 120,
                    displayZoomFactor: 1.25,
                    rotation: 0,
                },
            ]);
        });
        try {
            await popup.waitForFunction(() => (document.getElementById('pw-status-badge')?.textContent || '').includes('Single-Display'));
        } catch (err) {
            const dbg = await worker.evaluate(async () => ({
                displayCb: typeof globalThis.__pwTestSetDisplays,
                state: await chrome.storage.session.get('assistantPresentationWorkspaceState'),
            })).catch(() => null);
            const badge = await popup.locator('#pw-status-badge').textContent().catch(() => null);
            throw new Error(`${err.message} (badge=${JSON.stringify(badge)}, dbg=${JSON.stringify(dbg)})`);
        }
        let afterDisconnectBounds = null;
        for (let i = 0; i < 30; i++) {
            afterDisconnectBounds = await worker.evaluate(() => globalThis.__pwLastRequestedBounds);
            if (afterDisconnectBounds && afterDisconnectBounds.left >= 0 && afterDisconnectBounds.left + afterDisconnectBounds.width <= 1920) break;
            await new Promise(r => setTimeout(r, 100));
        }
        assert.ok(
            afterDisconnectBounds && afterDisconnectBounds.left >= 0 && afterDisconnectBounds.left + afterDisconnectBounds.width <= 1920,
            `Unexpected afterDisconnectBounds: ${JSON.stringify(afterDisconnectBounds)}`,
        );

        // Restore Default Layout & Stop Workspace cleanly.
        await popup.locator('#pw-restore-default').click();
        await popup.waitForFunction(() => (document.getElementById('pw-notice')?.textContent || '').includes('Restored default'));
        const closePromise = workspacePage.waitForEvent('close');
        await popup.locator('#pw-stop').click();
        await closePromise;
        await popup.waitForFunction(() => (document.getElementById('pw-status-badge')?.textContent || '').includes('Ready'));
    } finally {
        await context.close();
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(resolve));
        await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    }
});
