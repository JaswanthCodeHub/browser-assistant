const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function loadPresentationEngine(chromeOverrides: Record<string, any> = {}) {
    const code = fs.readFileSync(`${__dirname}/presentation-workspace.js`, 'utf8');
    const localData: Record<string, any> = {};
    const sessionData: Record<string, any> = {};
    const windowUpdates: Array<{ id: number; data: any }> = [];
    const windowCreates: Array<any> = [];
    const windowRemovals: number[] = [];
    const openDetachedCalls: Array<{ tabId: number; restore?: any }> = [];
    let releasedSession: any = null;
    let displayChangedListener: (() => void) | null = null;
    let windowRemovedListener: ((id: number) => void) | null = null;
    let windowBoundsListener: ((win: any) => void) | null = null;

    const liveWindows = new Map<number, any>();
    let nextWindowId = 400;

    const defaultChrome = {
        runtime: {
            id: 'ours',
            lastError: null as any,
            getURL: (p: string) => `chrome-extension://ours/${p}`,
            getManifest: () => ({ version: '3.0.7' }),
        },
        permissions: {
            contains: async () => true,
            request: async () => true,
            onAdded: { addListener() {} },
        },
        storage: {
            local: {
                get: async (keys: any) => {
                    if (typeof keys === 'string') return { [keys]: localData[keys] };
                    return { ...localData };
                },
                set: async (items: Record<string, any>) => {
                    Object.assign(localData, items);
                },
            },
            session: {
                get: async (keys: any) => {
                    if (typeof keys === 'string') return { [keys]: sessionData[keys] };
                    return { ...sessionData };
                },
                set: async (items: Record<string, any>) => {
                    Object.assign(sessionData, items);
                },
                remove: async (key: string) => {
                    delete sessionData[key];
                },
            },
        },
        tabs: {
            query: async () => [{ id: 12, windowId: 10, url: 'http://127.0.0.1:8000/practice', title: 'Practice Quiz', active: true }],
            get: async (id: number) => ({ id, windowId: 10, url: 'http://127.0.0.1:8000/practice', title: 'Practice Quiz', active: true }),
        },
        windows: {
            getLastFocused: async () => ({ id: 10, left: 0, top: 0, width: 1920, height: 1032 }),
            get: async (id: number) => liveWindows.get(id) ?? null,
            create: async (opts: any) => {
                const win = { id: ++nextWindowId, ...opts };
                liveWindows.set(win.id, win);
                windowCreates.push(win);
                return win;
            },
            update: async (id: number, data: any) => {
                windowUpdates.push({ id, data });
                const prev = liveWindows.get(id) || { id };
                const updated = { ...prev, ...data };
                liveWindows.set(id, updated);
                return updated;
            },
            remove: async (id: number) => {
                windowRemovals.push(id);
                liveWindows.delete(id);
            },
            onRemoved: {
                addListener(fn: (id: number) => void) {
                    windowRemovedListener = fn;
                },
            },
            onBoundsChanged: {
                addListener(fn: (win: any) => void) {
                    windowBoundsListener = fn;
                },
            },
        },
        system: {
            display: {
                getInfo: (cb: (info: any[]) => void) => cb([
                    {
                        id: 'disp-1',
                        name: 'Laptop Built-in',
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
                        id: 'disp-2',
                        name: 'External DELL 4K',
                        isPrimary: false,
                        isEnabled: true,
                        isInternal: false,
                        bounds: { left: 1920, top: 0, width: 2560, height: 1440 },
                        workArea: { left: 1920, top: 0, width: 2560, height: 1400 },
                        dpiX: 144,
                        dpiY: 144,
                        displayZoomFactor: 1.5,
                        rotation: 0,
                    },
                ]),
                onDisplayChanged: {
                    addListener(fn: () => void) {
                        displayChangedListener = fn;
                    },
                },
            },
        },
        ...chromeOverrides,
    };

    const ctx = vm.createContext({
        chrome: defaultChrome,
        DETACHED_PANEL_KEY: 'detachedPanel',
        DETACHED_PANEL_MODE: 'assistantPanelMode',
        serializeDetachedPanel: <T>(task: () => Promise<T>) => task(),
        openDetachedPanel: async (tabId: number, restore?: any) => {
            openDetachedCalls.push({ tabId, restore });
            const existingId = sessionData.detachedPanel?.windowId;
            if (existingId && liveWindows.has(existingId)) {
                await defaultChrome.windows.update(existingId, { focused: true, state: 'normal', ...restore });
                return { ok: true };
            }
            const win = await defaultChrome.windows.create({ url: 'detached-panel.html', type: 'popup', ...restore });
            sessionData.detachedPanel = { windowId: win.id, targetTabId: tabId, token: 'tok-1' };
            return { ok: true };
        },
        releasePanelTab: async (session: any) => {
            releasedSession = session;
        },
        setTimeout,
        clearTimeout,
        console,
        Math,
        Number,
        Object,
        Array,
        Set,
        Error,
        Date,
    });

    vm.runInContext(code, ctx);
    ctx.initPresentationWorkspaceBackground();

    return {
        ctx,
        PW: ctx.PresentationWorkspace,
        localData,
        sessionData,
        liveWindows,
        windowUpdates,
        windowCreates,
        windowRemovals,
        openDetachedCalls,
        getReleasedSession: () => releasedSession,
        triggerDisplayChanged: () => displayChangedListener?.(),
        triggerWindowRemoved: (id: number) => windowRemovedListener?.(id),
        triggerWindowBounds: (win: any) => windowBoundsListener?.(win),
        sendMessage: (req: any) => new Promise<any>(resolve => ctx.handlePresentationWorkspaceMessage(req, resolve)),
    };
}

test('default settings stay disabled and corrupted settings sanitize safely', () => {
    const { PW } = loadPresentationEngine();
    const defaults = PW.defaultSettings();
    assert.equal(defaults.enabled, false);
    assert.equal(defaults.theme, 'light');
    assert.equal(defaults.panelWidth, 440);
    assert.equal(defaults.panelHeight, 720);

    const repaired = PW.sanitizeSettings({
        enabled: 'yes',
        theme: 'neon-pink',
        panelWidth: NaN,
        panelHeight: 99999,
        shareAppPreset: 'unknown-app',
        savedBounds: {
            ok: { left: 100.6, top: -40.2, width: 420, height: 680 },
            broken: { left: Infinity, top: 10, width: 10, height: 10 },
            '': { left: 0, top: 0, width: 400, height: 500 },
        },
    });
    assert.equal(repaired.enabled, false);
    assert.equal(repaired.theme, 'light');
    assert.equal(repaired.panelWidth, 440);
    assert.equal(repaired.panelHeight, 1080);
    assert.equal(repaired.shareAppPreset, 'teams');
    assert.deepEqual(JSON.parse(JSON.stringify(repaired.savedBounds.ok)), { left: 101, top: -40, width: 420, height: 680 });
    assert.equal(repaired.savedBounds.broken, undefined);
    assert.equal(repaired.savedBounds[''], undefined);
});

test('multi-display normalization, portrait rotation, DPI scaling, and strict workArea clamping', () => {
    const { PW } = loadPresentationEngine();
    const displays = PW.normalizeDisplays([
        {
            id: 'left-portrait',
            name: 'Side Vertical',
            isPrimary: false,
            isEnabled: true,
            bounds: { left: -1080, top: -200, width: 1080, height: 1920 },
            workArea: { left: -1080, top: -200, width: 1080, height: 1872 },
            dpiX: 96,
            rotation: 90,
        },
        {
            id: 'main-4k',
            name: 'Main 4K',
            isPrimary: true,
            isEnabled: true,
            bounds: { left: 0, top: 0, width: 2560, height: 1440 },
            workArea: { left: 0, top: 0, width: 2560, height: 1392 },
            displayZoomFactor: 1.5,
            rotation: 0,
        },
    ]);

    assert.equal(displays.length, 2);
    assert.equal(displays[0].id, 'main-4k');
    assert.equal(displays[0].scaleFactor, 1.5);
    assert.equal(displays[0].orientation, 'landscape');
    assert.equal(displays[1].id, 'left-portrait');
    assert.equal(displays[1].orientation, 'portrait');
    assert.equal(displays[1].rotation, 90);

    // Out-of-bounds saved rect (left: 5000, top: 3000) must clamp strictly inside left-portrait (-1080..-200)
    const settings = PW.sanitizeSettings({
        enabled: true,
        presentationDisplayId: 'main-4k',
        workspaceDisplayId: 'left-portrait',
        panelWidth: 500,
        panelHeight: 700,
        savedBounds: {
            'left-portrait': { left: 5000, top: 3000, width: 500, height: 700 },
        },
    });
    const plan = PW.resolveWorkspacePlan(displays, settings);
    assert.equal(plan.singleDisplayMode, false);
    assert.equal(plan.wasClamped, true);
    assert.ok(plan.bounds.left >= -1080);
    assert.ok(plan.bounds.left + plan.bounds.width <= 0);
    assert.ok(plan.bounds.top >= -200);
    assert.ok(plan.bounds.top + plan.bounds.height <= 1672);

    const layout = PW.computeArrangementLayout(displays, 'main-4k', 'left-portrait');
    assert.equal(layout.length, 2);
    assert.equal(layout.find((b: any) => b.id === 'main-4k')?.role, 'presentation');
    assert.equal(layout.find((b: any) => b.id === 'left-portrait')?.role, 'workspace');
});

test('mirrored displays trigger clean single-display fallback and share guidance adapts to all 5 apps', () => {
    const { PW } = loadPresentationEngine();
    const mirrored = PW.normalizeDisplays([
        {
            id: 'd1',
            name: 'Internal',
            isPrimary: true,
            isEnabled: true,
            bounds: { left: 0, top: 0, width: 1920, height: 1080 },
            workArea: { left: 0, top: 0, width: 1920, height: 1032 },
        },
        {
            id: 'd2',
            name: 'Projector Mirror',
            isPrimary: false,
            isEnabled: true,
            mirroringSourceId: 'd1',
            bounds: { left: 0, top: 0, width: 1920, height: 1080 },
            workArea: { left: 0, top: 0, width: 1920, height: 1032 },
        },
    ]);

    const plan = PW.resolveWorkspacePlan(mirrored, PW.defaultSettings());
    assert.equal(plan.singleDisplayMode, true);
    assert.match(plan.recoveryNotice, /mirrored/i);

    for (const preset of ['teams', 'meet', 'zoom', 'obs', 'windows']) {
        const single = PW.getShareAppGuidance(preset, true, 'Internal');
        const dual = PW.getShareAppGuidance(preset, false, 'Internal');
        assert.ok(single.steps.length >= 3);
        assert.ok(dual.steps.length >= 3);
        assert.match(dual.note, /never intercepts/i);
    }
});

test('background coordinator positions on secondary monitor, deduplicates starts, recovers on monitor disconnect, and resets on close', async () => {
    let activeDisplays = [
        {
            id: 'disp-1',
            name: 'Laptop',
            isPrimary: true,
            isEnabled: true,
            bounds: { left: 0, top: 0, width: 1920, height: 1080 },
            workArea: { left: 0, top: 0, width: 1920, height: 1032 },
            dpiX: 120,
            rotation: 0,
        },
        {
            id: 'disp-2',
            name: 'Secondary 1440p',
            isPrimary: false,
            isEnabled: true,
            bounds: { left: 1920, top: 0, width: 2560, height: 1440 },
            workArea: { left: 1920, top: 0, width: 2560, height: 1400 },
            dpiX: 96,
            rotation: 0,
        },
    ];

    const h = loadPresentationEngine();
    // Point mock display API to mutable activeDisplays
    h.ctx.chrome.system.display.getInfo = (cb: (info: any[]) => void) => cb(activeDisplays);

    const started = await h.sendMessage({ action: 'presentation:start', targetTabId: 12 });
    assert.equal(started.ok, true);
    assert.equal(started.state.status, 'active');
    assert.equal(started.state.resolvedWorkspaceDisplayId, 'disp-2');
    assert.ok(started.plan.bounds.left >= 1920 && started.plan.bounds.left + started.plan.bounds.width <= 4480);
    assert.equal(h.windowCreates.length, 1);

    // Calling presentation:start again must reuse the single window (no duplicate window)
    const restarted = await h.sendMessage({ action: 'presentation:start', targetTabId: 12 });
    assert.equal(restarted.ok, true);
    assert.equal(h.windowCreates.length, 1);

    // Simulate secondary monitor disconnection
    activeDisplays = [activeDisplays[0]];
    const synced = await h.sendMessage({ action: 'presentation:syncDisplays' });
    assert.equal(synced.ok, true);
    assert.equal(synced.state.status, 'single-display-fallback');
    assert.equal(synced.state.resolvedWorkspaceDisplayId, 'disp-1');
    assert.ok(synced.plan.bounds.left >= 0 && synced.plan.bounds.left + synced.plan.bounds.width <= 1920);
    assert.match(synced.state.recoveryNotice, /disconnected/i);

    // Restore Default Layout
    const restored = await h.sendMessage({ action: 'presentation:restoreDefault' });
    assert.equal(restored.ok, true);
    assert.match(restored.state.recoveryNotice, /Restored default/i);

    // Simulate OS closing the workspace window unexpectedly
    const winId = restored.state.activeWindowId;
    h.liveWindows.delete(winId);
    h.triggerWindowRemoved(winId);
    await new Promise(resolve => setTimeout(resolve, 25));
    const afterClose = await h.sendMessage({ action: 'presentation:getState' });
    assert.equal(afterClose.state.status, 'inactive');
    assert.equal(afterClose.state.activeWindowId, null);

    // Reopen + explicit Stop releases tab session and closes window cleanly
    await h.sendMessage({ action: 'presentation:start', targetTabId: 12 });
    const stopped = await h.sendMessage({ action: 'presentation:stop' });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.state.status, 'inactive');
    assert.ok(h.windowRemovals.length >= 1);
    assert.ok(h.getReleasedSession());
});

test('missing system.display optional permission falls back cleanly using sender screenHint and rejects non-extension messages', () => {
    const h = loadPresentationEngine({
        system: {},
        permissions: { contains: async () => false, onAdded: { addListener() {} } },
    });
    const code = fs.readFileSync(`${__dirname}/background.js`, 'utf8');
    let bgListener: any;
    const bgCtx = vm.createContext({
        chrome: {
            alarms: { create() {}, onAlarm: { addListener() {} } },
            runtime: {
                id: 'ours',
                getManifest: () => ({ version: '3.0.7' }),
                onInstalled: { addListener() {} },
                onMessage: { addListener(fn: any) { bgListener = fn; } },
            },
            storage: { local: { get: async () => ({}) } },
            tabs: { query: async () => [] },
        },
        URL,
        importScripts() {},
        console,
        fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    });
    vm.runInContext(code, bgCtx);

    return (async () => {
        const blocked = await new Promise<any>(resolve =>
            bgListener({ action: 'presentation:getState' }, { id: 'untrusted-ext' }, resolve));
        assert.match(blocked.error, /Blocked untrusted/i);

        const state = await h.sendMessage({
            action: 'presentation:getState',
            screenHint: { width: 1366, height: 768, availWidth: 1366, availHeight: 728, devicePixelRatio: 1 },
        });
        assert.equal(state.ok, true);
        assert.equal(state.state.hasDisplayPermission, false);
        assert.equal(state.state.singleDisplayMode, true);
        assert.equal(state.plan.presentationDisplay.bounds.width, 1366);
    })();
});
