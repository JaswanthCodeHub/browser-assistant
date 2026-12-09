const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {createServer} = require('node:http');
const {mkdtemp, rm} = require('node:fs/promises');
const net = require('node:net');
const {tmpdir} = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {chromium} = require('playwright');

const root = path.resolve(__dirname, '..');
const extension = path.resolve(root, 'extension');

function freePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            srv.close(() => resolve(addr.port));
        });
        srv.on('error', reject);
    });
}

function erpPortalFixture() {
    let submitted = false;
    return new Promise(resolve => {
        const server = createServer((req, res) => {
            if (req.url.startsWith('/submit-hw')) {
                submitted = true;
            }
            res.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
            res.end(`<!doctype html>
                <meta charset="utf-8">
                <title>University ERP Submissions</title>
                <body>
                    <main>
                        <h1>Course Submissions Portal</h1>
                        <table>
                            <thead><tr><th>Assignment</th><th>Course</th><th>Due</th><th>Status</th></tr></thead>
                            <tbody>
                                <tr data-erp-submission="alg-hw4">
                                    <td><a href="/assign/alg-hw4?token=secret">Algorithms HW 4</a></td>
                                    <td>CS204</td>
                                    <td data-erp-due="2026-12-25T18:00:00Z">2026-12-25T18:00:00Z</td>
                                    <td data-erp-status>${submitted ? 'Submitted' : 'Pending'}</td>
                                </tr>
                            </tbody>
                        </table>
                        <input type="password" id="erp-pass" value="hidden-pass">
                    </main>
                </body>`);
        });
        server.listen(0, '127.0.0.1', () => resolve({server, markSubmitted: () => { submitted = true; }}));
    });
}

async function startBackend(port, tmpDir) {
    const pyExe = path.join(root, '.venv', 'Scripts', 'python.exe');
    const env = {
        ...process.env,
        BROWSER_ASSISTANT_DISABLE_DOTENV: '1',
        SERVER_API_TOKEN: '',
        SERVER_HOST: '127.0.0.1',
        SERVER_PORT: String(port),
        HISTORY_DB_PATH: path.join(tmpDir, 'scan_history.db'),
        AGENT_MEMORY_DB_PATH: path.join(tmpDir, 'agent_memory.db'),
        ERP_MONITOR_DB_PATH: path.join(tmpDir, 'erp_monitor.db'),
        ERP_MONITOR_ENABLED: 'true',
        MOBILE_REMINDERS_ENABLED: 'true',
        ERP_API_TOKEN: 'phase3-erp-tok',
        MOBILE_API_TOKEN: 'phase3-mob-tok',
    };
    const stderrChunks = [];
    const child = spawn(pyExe, ['-m', 'uvicorn', 'main:app', '--host', '127.0.0.1', '--port', String(port)], {
        cwd: path.join(root, 'server'),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr?.on('data', chunk => stderrChunks.push(String(chunk)));
    const baseUrl = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 120; i++) {
        if (child.exitCode !== null) {
            throw new Error(`Phase 3 test backend exited early (${child.exitCode}): ${stderrChunks.join('').slice(-600)}`);
        }
        try {
            const res = await fetch(`${baseUrl}/health`, {signal: AbortSignal.timeout(1500)});
            if (res.ok) return child;
        } catch {}
        await new Promise(r => setTimeout(r, 250));
    }
    child.kill();
    throw new Error(`Phase 3 test backend failed to start within 30s: ${stderrChunks.join('').slice(-600)}`);
}

test('Phase 3 end-to-end ERP discovery, Mobile Connection UI QR pairing, PWA sync, test notification, auto-cancel on submit, and disconnect in Chrome', {timeout: 120_000}, async () => {
    const tmpDir = await mkdtemp(path.join(tmpdir(), 'ba-phase3-e2e-'));
    const backendPort = await freePort();
    const backendProc = await startBackend(backendPort, tmpDir);
    const {server: erpServer, markSubmitted} = await erpPortalFixture();
    const profile = await mkdtemp(path.join(tmpdir(), 'ba-phase3-chrome-'));
    const context = await chromium.launchPersistentContext(profile, {
        channel: 'chromium',
        headless: true,
        args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
    });
    const backendBase = `http://127.0.0.1:${backendPort}`;
    const erpOrigin = `http://127.0.0.1:${erpServer.address().port}`;
    try {
        context.setDefaultTimeout(15_000);
        const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
        const extBase = worker.url().replace(/\/[^/]+$/, '');

        // 1. Open ERP tab while Phase 3 is OFF by default -> zero sync records in backend
        const erpPage = await context.newPage();
        await erpPage.goto(`${erpOrigin}/portal?session_token=do_not_store`);
        await erpPage.waitForSelector('[data-erp-submission="alg-hw4"]');
        const emptySubs = await fetch(`${backendBase}/erp/submissions`, {headers: {Authorization: 'Bearer phase3-erp-tok'}}).then(r => r.json());
        assert.equal(emptySubs.items.length, 0);

        // 2. Open Extension Popup -> point Backend to isolated test server & open Mobile Connection section
        const popup = await context.newPage();
        await popup.goto(`${extBase}/popup.html`);
        await popup.locator('#backend-url').fill(backendBase);
        await popup.locator('#save-backend').click();

        const mobileSection = popup.locator('#mobile-connection-section');
        await mobileSection.locator('summary').click();
        assert.equal(await popup.locator('#erp-mobile-enabled').isChecked(), false);
        assert.match(await popup.locator('#mobile-connection-status').textContent(), /Disabled/i);

        // Enable Phase 3 with tokens, authorize ERP origin explicitly, and trigger automatic sync
        await popup.locator('#erp-mobile-enabled').check();
        await popup.locator('#erp-token').fill('phase3-erp-tok');
        await popup.locator('#mobile-token').fill('phase3-mob-tok');
        await popup.locator('#save-erp-mobile').click();
        await popup.locator('#erp-mobile-settings-status').getByText(/enabled/i).waitFor();

        // Grant ERP origin explicitly in storage for erpPage and sync via erpPage tab
        await popup.evaluate(async origin => {
            await chrome.storage.local.set({assistantErpOrigins: [origin]});
        }, erpOrigin);
        await erpPage.bringToFront();
        await erpPage.reload();
        // Poll backend briefly for passive erp-monitor observer sync
        let syncedItems = [];
        for (let i = 0; i < 20; i++) {
            const resp = await fetch(`${backendBase}/erp/submissions`, {headers: {Authorization: 'Bearer phase3-erp-tok'}}).then(r => r.json());
            if (resp.items?.length) {
                syncedItems = resp.items;
                break;
            }
            await new Promise(r => setTimeout(r, 200));
        }
        assert.equal(syncedItems.length, 1);
        assert.equal(syncedItems[0].title, 'Algorithms HW 4');
        assert.equal(syncedItems[0].subject, 'CS204');
        assert.equal(syncedItems[0].status, 'PENDING');
        assert.doesNotMatch(syncedItems[0].page_url, /do_not_store/);

        // 3. Generate QR Code -> verify crisp SVG QR + Pair Mobile Device opens PWA
        await popup.bringToFront();
        await popup.reload();
        await popup.locator('#mobile-connection-section summary').click();
        await popup.locator('#erp-sync-status').getByText(/Pending: 1/i).waitFor();

        await popup.locator('#mobile-generate-qr-btn').click();
        await popup.locator('#mobile-qr-preview').waitFor({state: 'visible'});
        const qrSrc = await popup.locator('#mobile-qr-img').getAttribute('src');
        assert.match(qrSrc || '', /^data:image\/svg\+xml;base64,/);
        const pairUrl = (await popup.locator('#mobile-pair-url').textContent())?.trim();
        assert.ok(pairUrl && pairUrl.includes('/mobile/app?pair='));

        // Open Mobile PWA from pairing flow & confirm auto-pairing + summary + manifest
        const pwaPromise = context.waitForEvent('page');
        await popup.locator('#mobile-pair-btn').click();
        const pwaPage = await pwaPromise;
        await pwaPage.waitForLoadState('domcontentloaded');
        await pwaPage.locator('#conn-state').getByText(/Connected: Mobile PWA/i).waitFor();
        await pwaPage.locator('#summary-text').getByText(/Algorithms HW 4/i).waitFor();

        // 4. Send Test Notification & Save Preferences from extension Mobile Connection UI
        await popup.bringToFront();
        await popup.locator('#mobile-generate-qr-btn').waitFor();
        await popup.reload();
        await popup.locator('#mobile-connection-section summary').click();
        await popup.locator('#mobile-connection-status').getByText(/Connected: Mobile PWA/i).waitFor();
        await popup.locator('#mobile-test-notif-btn').click();
        await popup.locator('#mobile-action-status').getByText(/Test notification sent/i).waitFor();
        await popup.locator('#mobile-prefs-lead').fill('48,12,1');
        await popup.locator('#mobile-save-prefs-btn').click();
        await popup.locator('#mobile-action-status').getByText(/preferences saved/i).waitFor();

        await pwaPage.bringToFront();
        await pwaPage.locator('#refresh-btn').click();
        await pwaPage.locator('#notif-list').getByText(/Browser Assistant Test Notification/i).waitFor();

        // 5. Verified submission completion automatically cancels active reminders
        markSubmitted();
        await erpPage.bringToFront();
        await erpPage.reload();
        let cancelledSeen = false;
        for (let i = 0; i < 20; i++) {
            const st = await fetch(`${backendBase}/erp/status`, {headers: {Authorization: 'Bearer phase3-erp-tok'}}).then(r => r.json());
            if (st.counts.submitted === 1 && st.counts.scheduled_reminders === 0 && st.counts.cancelled_reminders >= 1) {
                cancelledSeen = true;
                break;
            }
            await new Promise(r => setTimeout(r, 200));
        }
        assert.equal(cancelledSeen, true);

        // 6. Disconnect Device from Mobile Connection UI revokes PWA token cleanly
        await popup.bringToFront();
        await popup.locator('#mobile-disconnect-btn').click();
        await popup.locator('#mobile-connection-status').getByText(/Disconnected/i).waitFor();
        await pwaPage.bringToFront();
        await pwaPage.locator('#refresh-btn').click();
        await pwaPage.locator('#conn-state').getByText(/disconnected or token revoked/i).waitFor();
    } finally {
        await context.close();
        erpServer.close();
        backendProc.kill();
        await rm(profile, {recursive: true, force: true});
        await rm(tmpDir, {recursive: true, force: true});
    }
});
