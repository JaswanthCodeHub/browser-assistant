// Background script for Browser Assistant
importScripts('privacy-core.js', 'private-workspace-core.js', 'editor-bridge.js', 'presentation-workspace.js', 'detached-panel-background.js');
if (typeof initPresentationWorkspaceBackground === 'function') initPresentationWorkspaceBackground();
// A local build writes its release marker after all the scripts are ready.
// Read the files from Chrome's own extension folder, independently of FastAPI.
let updateCheckRunning = false;
let lastWorkspaceCheck = -Infinity;

// ── Privacy & Share-Safe authoritative service-worker controller ─────────────
const privacyApi = () => (typeof globalThis !== 'undefined' ? (globalThis as any).BrowserAssistantPrivacy : undefined);
let privacyStateCache: any = privacyApi()?.defaultState?.() || {
    phase: 'NORMAL', mode: 'normal', aiPaused: false, shareSafeActive: false,
    shareSessionActive: false, shareSessionSource: '', activeSessionId: '',
    activationReason: '', revision: 0, activatedAt: null, lastClearedAt: null,
    lastClearedItems: [], interruptedTasksCount: 0, interruptedTaskSummary: '',
    awaitingRestoreAfterShare: false, lastError: '', updatedAt: 0, transitions: [],
};
let privacySettingsCache: any = privacyApi()?.defaultSettings?.() || {
    shortcut: 'Alt+Shift+P', closeSidebarOnPrivacy: true, closeAuxiliaryWindowsOnRecording: true, clearTempDataOnPrivacy: true,
    autoPauseOnPresentationStart: false, redactApiKeys: true, redactPasswords: true,
    redactEmails: true, redactPhones: true, redactSensitiveScreenRegions: true, updatedAt: 0,
};
let privacyLoadedPromise: Promise<void> | null = null;
let privacyLoadedDone = false;
let privacyTransitionQueue: Promise<unknown> = Promise.resolve();
let activeAiRequestSeq = 0;
const activeAiControllers = new Map<number, { controller: AbortController; path: string; tabId?: number; origin?: string; dedupeKey?: string; revision: number }>();
const activeAiDedupeKeys = new Map<string, number>();
const recoveringTaskIds = new Set<string>();
const privateWorkspaceApi = () => (typeof globalThis !== 'undefined' ? (globalThis as any).BrowserAssistantPrivateWorkspace : undefined);

function isTrustedExtensionOrigin(sender: chrome.runtime.MessageSender): boolean {
    const extBase = typeof chrome.runtime?.getURL === 'function' ? chrome.runtime.getURL('') : '';
    return sender?.id === chrome.runtime?.id && Boolean(extBase && typeof sender.url === 'string' && sender.url.startsWith(extBase));
}

async function loadPrivateNotes(): Promise<any[]> {
    const api = privateWorkspaceApi();
    if (!chrome.storage?.local?.get) return [];
    const key = api?.PRIVATE_NOTES_KEY || 'assistantPrivateNotes';
    const saved = await chrome.storage.local.get(key).catch(() => ({} as Record<string, unknown>));
    return api?.sanitizeNotesList ? api.sanitizeNotesList(saved?.[key]) : (Array.isArray(saved?.[key]) ? saved[key] : []);
}

async function savePrivateNotes(notes: any[]): Promise<void> {
    const api = privateWorkspaceApi();
    const key = api?.PRIVATE_NOTES_KEY || 'assistantPrivateNotes';
    if (chrome.storage?.local?.set) await chrome.storage.local.set({ [key]: notes });
}

async function loadInterruptedTasks(): Promise<any[]> {
    const api = privateWorkspaceApi();
    if (!chrome.storage?.local?.get) return [];
    const key = api?.INTERRUPTED_TASKS_KEY || 'assistantInterruptedTasks';
    const saved = await chrome.storage.local.get(key).catch(() => ({} as Record<string, unknown>));
    return api?.sanitizeInterruptedTasks ? api.sanitizeInterruptedTasks(saved?.[key]) : (Array.isArray(saved?.[key]) ? saved[key] : []);
}

async function saveInterruptedTasks(tasks: any[]): Promise<void> {
    const api = privateWorkspaceApi();
    const key = api?.INTERRUPTED_TASKS_KEY || 'assistantInterruptedTasks';
    if (chrome.storage?.local?.set) await chrome.storage.local.set({ [key]: tasks }).catch(() => {});
}

async function recordInterruptedMetadata(input: { kind: string; path?: string; label?: string; tabId?: number | null; origin?: string; dedupeKey?: string }): Promise<void> {
    const api = privateWorkspaceApi();
    if (!api?.createInterruptedTaskEntry || !api?.recordInterruptedTask) return;
    const current = await loadInterruptedTasks();
    const entry = api.createInterruptedTaskEntry(input);
    const next = api.recordInterruptedTask(current, entry);
    await saveInterruptedTasks(next);
}

async function getPrivateWorkspaceWindowState(): Promise<{ windowId: number | null; openedAt: number | null; lastDisplayId: string; captureExclusionVerified: false }> {
    const api = privateWorkspaceApi();
    const key = api?.PRIVATE_WORKSPACE_WINDOW_KEY || 'assistantPrivateWorkspaceWindow';
    const store = chrome.storage?.session || chrome.storage?.local;
    if (!store?.get) return { windowId: null, openedAt: null, lastDisplayId: '', captureExclusionVerified: false };
    const saved = await store.get(key).catch(() => ({} as Record<string, unknown>));
    const val = saved?.[key] as Record<string, unknown> | undefined;
    const winId = typeof val?.windowId === 'number' ? val.windowId : null;
    if (winId !== null && chrome.windows?.get) {
        const live = await chrome.windows.get(winId).catch(() => null);
        if (!live?.id) {
            await store.remove?.(key).catch(() => {});
            return { windowId: null, openedAt: null, lastDisplayId: '', captureExclusionVerified: false };
        }
    }
    return {
        windowId: winId,
        openedAt: typeof val?.openedAt === 'number' ? val.openedAt : null,
        lastDisplayId: typeof val?.lastDisplayId === 'string' ? val.lastDisplayId : '',
        captureExclusionVerified: false,
    };
}

async function openOrFocusPrivateWorkspaceWindow() {
    const api = privateWorkspaceApi();
    const key = api?.PRIVATE_WORKSPACE_WINDOW_KEY || 'assistantPrivateWorkspaceWindow';
    const store = chrome.storage?.session || chrome.storage?.local;
    const pageUrl = chrome.runtime.getURL('private-workspace.html');
    const existing = await getPrivateWorkspaceWindowState();
    if (existing.windowId !== null && chrome.windows?.update) {
        await chrome.windows.update(existing.windowId, { focused: true, state: 'normal' });
        return { ok: true, windowId: existing.windowId, reused: true };
    }
    let displays: any[] = [];
    let presDisplayId = '';
    if (typeof pwQueryRawSystemDisplays === 'function') {
        const res = await pwQueryRawSystemDisplays().catch(() => ({ displays: [] }));
        displays = res?.displays || [];
    }
    if (typeof pwLoadSettings === 'function') {
        const pwSet = await pwLoadSettings().catch(() => null);
        presDisplayId = pwSet?.presentationDisplayId || '';
    }
    const bounds = api?.resolvePrivateWorkspaceBounds
        ? api.resolvePrivateWorkspaceBounds(displays, presDisplayId)
        : { left: 80, top: 60, width: 560, height: 740, displayId: 'default' };
    const created = await chrome.windows.create({
        url: pageUrl,
        type: 'popup',
        left: bounds.left,
        top: bounds.top,
        width: bounds.width,
        height: bounds.height,
        focused: true,
    });
    const windowId = created?.id ?? null;
    if (windowId !== null && store?.set) {
        await store.set({
            [key]: { windowId, openedAt: Date.now(), lastDisplayId: bounds.displayId, captureExclusionVerified: false },
        }).catch(() => {});
    }
    return { ok: true, windowId, reused: false, bounds };
}

chrome.windows?.onRemoved?.addListener?.(windowId => {
    void (async () => {
        const api = privateWorkspaceApi();
        const key = api?.PRIVATE_WORKSPACE_WINDOW_KEY || 'assistantPrivateWorkspaceWindow';
        const store = chrome.storage?.session || chrome.storage?.local;
        if (!store?.get) return;
        const saved = await store.get(key).catch(() => ({} as Record<string, unknown>));
        if ((saved?.[key] as { windowId?: number } | undefined)?.windowId === windowId) {
            await store.remove?.(key).catch(() => {});
        }
    })().catch(() => {});
});

function isCollaborativeNow(): boolean {
    const api = privacyApi();
    if (api?.isCollaborative) return api.isCollaborative(privacyStateCache);
    return privacyStateCache?.phase === 'COLLABORATIVE_ACTIVE' || privacyStateCache?.mode === 'collaborative' || privacyStateCache?.collaborativeActive === true;
}

function isFullPrivacyLockedNow(): boolean {
    const api = privacyApi();
    if (api?.isFullPrivacyLocked) return api.isFullPrivacyLocked(privacyStateCache);
    return Boolean(privacyStateCache?.phase && privacyStateCache.phase !== 'NORMAL' && privacyStateCache.phase !== 'COLLABORATIVE_ACTIVE');
}

function isRecordingPrivacyNow(): boolean {
    const api = privacyApi();
    if (api?.isRecordingPrivacy) return api.isRecordingPrivacy(privacyStateCache);
    return isFullPrivacyLockedNow() && Boolean(privacyStateCache?.recordingPrivacyActive || privacyStateCache?.mode === 'recording');
}

function isAutomationBlockedNow(): boolean {
    if (isFullPrivacyLockedNow()) return true;
    if (isCollaborativeNow()) return privacyStateCache?.automationEnabled === false;
    return isPrivacyPausedNow();
}

function isPrivacyPausedNow(): boolean {
    const api = privacyApi();
    if (api?.isPaused) return api.isPaused(privacyStateCache);
    if (privacyStateCache?.phase === 'COLLABORATIVE_ACTIVE') return privacyStateCache?.aiPaused === true;
    return Boolean(privacyStateCache?.aiPaused || (privacyStateCache?.phase && privacyStateCache.phase !== 'NORMAL'));
}

function serializePrivacyTransition<T>(action: () => Promise<T>): Promise<T> {
    const result = privacyTransitionQueue.then(action);
    privacyTransitionQueue = result.catch(() => undefined);
    return result;
}

async function ensurePrivacyLoaded(recoverRestart = false): Promise<void> {
    if (!chrome.storage?.local?.get) return;
    if (!privacyLoadedPromise || recoverRestart) {
        const loader = (async () => {
            const api = privacyApi();
            const stateKey = api?.STATE_KEY || 'assistantPrivacyState';
            const settingsKey = api?.SETTINGS_KEY || 'assistantPrivacySettings';
            const saved = await chrome.storage.local.get([stateKey, settingsKey]).catch(() => ({} as Record<string, unknown>));
            if (saved && stateKey in saved && api?.sanitizeState) {
                privacyStateCache = api.sanitizeState(saved[stateKey], { recoverRestart });
            } else if (saved && saved[stateKey] && typeof saved[stateKey] === 'object') {
                privacyStateCache = { ...privacyStateCache, ...(saved[stateKey] as object) };
            }
            if (saved && settingsKey in saved && api?.sanitizeSettings) {
                privacySettingsCache = api.sanitizeSettings(saved[settingsKey]);
            }
            if (recoverRestart && isPrivacyPausedNow()) {
                await persistPrivacyState(privacyStateCache);
                void updatePrivacyBadge();
            }
        })();
        if (!recoverRestart) privacyLoadedPromise = loader;
        await loader;
        privacyLoadedDone = true;
        return;
    }
    if (!privacyLoadedDone) await privacyLoadedPromise;
}

async function persistPrivacyState(nextState: any): Promise<void> {
    privacyStateCache = nextState;
    const key = privacyApi()?.STATE_KEY || 'assistantPrivacyState';
    if (chrome.storage?.local?.set) {
        await chrome.storage.local.set({ [key]: nextState }).catch(() => {});
    }
}

async function persistPrivacySettings(nextSettings: any): Promise<void> {
    privacySettingsCache = nextSettings;
    const key = privacyApi()?.SETTINGS_KEY || 'assistantPrivacySettings';
    if (chrome.storage?.local?.set) {
        await chrome.storage.local.set({ [key]: nextSettings }).catch(() => {});
    }
}

function privacyCapabilitiesPayload() {
    return privacyApi()?.getShareCapabilities?.() || {
        items: [],
        limitationNotice: 'External screen-sharing or recording software cannot be universally detected by browser extensions. Activate Share-Safe Mode manually before sharing externally.',
    };
}

function privacyStatusPayload() {
    return {
        ok: true,
        state: privacyStateCache,
        settings: privacySettingsCache,
        capabilities: privacyCapabilitiesPayload(),
        activeRequestCount: activeAiControllers.size,
    };
}

let aiPauseEpoch = 0;

function createRequestAbortScope(requestTimeoutMs: number, path: string, tabId?: number, origin?: string, dedupeKey?: string) {
    const timeoutSignal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(requestTimeoutMs) : undefined;
    const pauseEpoch = aiPauseEpoch;
    if (typeof AbortController !== 'function') {
        return {
            id: ++activeAiRequestSeq,
            revision: privacyStateCache?.revision ?? 0,
            pauseEpoch,
            signal: timeoutSignal as AbortSignal,
            isTimedOut: () => Boolean(timeoutSignal?.aborted),
            isAborted: () => Boolean(timeoutSignal?.aborted) || pauseEpoch !== aiPauseEpoch,
            dispose: () => {},
        };
    }
    const controller = new AbortController();
    const id = ++activeAiRequestSeq;
    const revision = privacyStateCache?.revision ?? 0;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let signal: AbortSignal;
    if (timeoutSignal && typeof (AbortSignal as any).any === 'function') {
        timeoutSignal.addEventListener?.('abort', () => { timedOut = true; }, { once: true });
        signal = (AbortSignal as any).any([controller.signal, timeoutSignal]);
    } else {
        signal = controller.signal;
        timer = setTimeout(() => {
            timedOut = true;
            try { controller.abort(new DOMException('Request timed out', 'TimeoutError')); }
            catch { controller.abort(); }
        }, requestTimeoutMs);
    }
    activeAiControllers.set(id, { controller, path, tabId, origin, dedupeKey, revision });
    if (dedupeKey) activeAiDedupeKeys.set(dedupeKey, id);
    return {
        id,
        revision,
        pauseEpoch,
        signal,
        isTimedOut: () => timedOut,
        isAborted: () => controller.signal.aborted,
        dispose: () => {
            if (timer !== null) clearTimeout(timer);
            activeAiControllers.delete(id);
            if (dedupeKey && activeAiDedupeKeys.get(dedupeKey) === id) activeAiDedupeKeys.delete(dedupeKey);
        },
    };
}

function abortActiveAiRequests(reason = 'Privacy Mode activated'): Array<{ path: string; tabId?: number; origin?: string; dedupeKey?: string }> {
    aiPauseEpoch += 1;
    const cancelled: Array<{ path: string; tabId?: number; origin?: string; dedupeKey?: string }> = [];
    for (const [id, entry] of [...activeAiControllers.entries()]) {
        if (!entry.controller.signal.aborted) {
            try { entry.controller.abort(new DOMException(reason, 'AbortError')); }
            catch { entry.controller.abort(); }
            cancelled.push({ path: entry.path, tabId: entry.tabId, origin: entry.origin, dedupeKey: entry.dedupeKey });
        }
        activeAiControllers.delete(id);
    }
    activeAiDedupeKeys.clear();
    return cancelled;
}

async function updatePrivacyBadge(): Promise<void> {
    if (!chrome.action) return;
    if (isCollaborativeNow()) {
        const pausedByUser = isPrivacyPausedNow();
        const text = pausedByUser ? 'C·P' : 'COL';
        const color = pausedByUser ? '#b45309' : '#0f766e';
        const title = pausedByUser
            ? 'Browser Assistant · Collaborative Mode (AI Paused by User)'
            : 'Browser Assistant · Collaborative Mode Active (AI Running · Disclosure Visible)';
        await Promise.all([
            chrome.action.setBadgeText?.({ text })?.catch?.(() => {}),
            chrome.action.setBadgeBackgroundColor?.({ color })?.catch?.(() => {}),
            chrome.action.setTitle?.({ title })?.catch?.(() => {}),
        ]);
        return;
    }
    if (!isPrivacyPausedNow()) {
        await updateJournalBadge();
        return;
    }
    if (isRecordingPrivacyNow()) {
        const stopped = privacyStateCache?.recordingSessionActive === false;
        const text = stopped ? 'REC·S' : 'REC';
        const color = stopped ? '#b45309' : '#991b1b';
        const title = stopped
            ? 'Browser Assistant · Recording Stopped (Confirm Restore Assistant)'
            : 'Browser Assistant · Recording Privacy Mode Active (AI Paused)';
        await Promise.all([
            chrome.action.setBadgeText?.({ text })?.catch?.(() => {}),
            chrome.action.setBadgeBackgroundColor?.({ color })?.catch?.(() => {}),
            chrome.action.setTitle?.({ title })?.catch?.(() => {}),
        ]);
        return;
    }
    const isShareSafe = Boolean(privacyStateCache?.shareSafeActive || privacyStateCache?.mode === 'share-safe');
    const text = isShareSafe ? 'SHS' : 'PRV';
    const color = isShareSafe ? '#0369a1' : '#b45309';
    const title = isShareSafe
        ? 'Browser Assistant · Share-Safe Mode Active (AI Paused)'
        : 'Browser Assistant · Privacy Mode Active (AI Paused)';
    await Promise.all([
        chrome.action.setBadgeText?.({ text })?.catch?.(() => {}),
        chrome.action.setBadgeBackgroundColor?.({ color })?.catch?.(() => {}),
        chrome.action.setTitle?.({ title })?.catch?.(() => {}),
    ]);
}

async function clearTemporarySensitiveStorage(): Promise<string[]> {
    const api = privacyApi();
    const localKeys: string[] = [...(api?.TEMP_SENSITIVE_LOCAL_KEYS || [
        'assistantAskMemory',
        'assistantLastGeneratedCode',
        'assistantBackendSolutionsByKey',
        'assistantRememberedBackendQuestions',
    ])];
    const cleared: string[] = [];
    if (chrome.storage?.local?.remove) {
        await chrome.storage.local.remove(localKeys).catch(() => {});
        cleared.push(...localKeys);
    }
    return cleared;
}

async function broadcastPrivacyState(command?: 'stop' | 'restored', options?: { restoreUi?: boolean }): Promise<{ tabCount: number; stoppedAutomation: number }> {
    let tabCount = 0;
    let stoppedAutomation = 0;
    if (chrome.tabs?.query) {
        const tabs = await chrome.tabs.query({}).catch(() => []);
        const results = await Promise.all(tabs.map(async tab => {
            if (!Number.isInteger(tab?.id)) return null;
            tabCount++;
            try {
                const payload = command === 'stop'
                    ? {
                        action: 'privacy:enforceStop',
                        state: privacyStateCache,
                        closeSidebar: privacySettingsCache.closeSidebarOnPrivacy !== false,
                        clearTempData: privacySettingsCache.clearTempDataOnPrivacy !== false,
                    }
                    : {
                        action: 'privacy:stateChanged',
                        state: privacyStateCache,
                        ...(options?.restoreUi ? { restoreUi: true } : {}),
                    };
                return await Promise.race([
                    chrome.tabs.sendMessage(tab.id!, payload, { frameId: 0 }),
                    new Promise(resolve => setTimeout(() => resolve(null), 250)),
                ]);
            } catch {
                return null;
            }
        }));
        for (const res of results) {
            if (res && typeof res === 'object') {
                const r = res as { cancelledTasks?: number };
                if (Number.isFinite(r.cancelledTasks)) stoppedAutomation += Number(r.cancelledTasks);
            }
        }
    }
    if (typeof chrome.runtime?.sendMessage === 'function') {
        try {
            const p = chrome.runtime.sendMessage({ action: 'privacy:stateChanged', state: privacyStateCache });
            if (p && typeof (p as Promise<unknown>).catch === 'function') (p as Promise<unknown>).catch(() => {});
        } catch { /* No open popup/extension pages. */ }
    }
    return { tabCount, stoppedAutomation };
}

async function closeDetachedPanelForPrivacy(): Promise<boolean> {
    if (typeof detachedPanelSession !== 'function' || !chrome.storage?.session?.remove) return false;
    try {
        const session = await detachedPanelSession();
        if (!session) return false;
        await chrome.storage.session.remove(DETACHED_PANEL_KEY).catch(() => {});
        await chrome.storage.local?.set?.({ [DETACHED_PANEL_MODE]: 'floating' }).catch(() => {});
        await releasePanelTab(session).catch(() => {});
        if (chrome.windows?.remove && typeof session.windowId === 'number') {
            await chrome.windows.remove(session.windowId).catch(() => {});
        }
        return true;
    } catch {
        return false;
    }
}

async function advancePrivacyPhase(targetPhase: string, reason: string, patch?: Record<string, unknown>, authorized = false) {
    const api = privacyApi();
    if (!api?.transitionState) {
        privacyStateCache = {
            ...privacyStateCache,
            ...(patch || {}),
            phase: targetPhase,
            aiPaused: targetPhase !== 'NORMAL',
            revision: (privacyStateCache.revision || 0) + 1,
            updatedAt: Date.now(),
        };
        await persistPrivacyState(privacyStateCache);
        return privacyStateCache;
    }
    const result = api.transitionState(privacyStateCache, targetPhase, { reason, patch, authorized });
    if (!result.ok) throw new Error(result.error);
    await persistPrivacyState(result.state);
    return result.state;
}

async function closeAuxiliaryWindowsForRecording(): Promise<number> {
    let closed = 0;
    if (privacySettingsCache.closeAuxiliaryWindowsOnRecording === false) return 0;
    try {
        const pwsState = await getPrivateWorkspaceWindowState();
        if (typeof pwsState?.windowId === 'number' && chrome.windows?.remove) {
            await chrome.windows.remove(pwsState.windowId).catch(() => {});
            const store = chrome.storage?.session;
            const key = privateWorkspaceApi()?.PRIVATE_WORKSPACE_WINDOW_KEY || 'assistantPrivateWorkspaceWindow';
            await store?.remove?.(key)?.catch?.(() => {});
            closed += 1;
        }
    } catch { /* Window may already be closed. */ }
    try {
        if (chrome.tabs?.query && chrome.tabs?.remove && typeof chrome.runtime?.getURL === 'function') {
            const historyUrl = chrome.runtime.getURL('history.html');
            const pwsUrl = chrome.runtime.getURL('private-workspace.html');
            const tabs = await chrome.tabs.query({}).catch(() => []);
            for (const tab of tabs) {
                if (!Number.isInteger(tab?.id) || typeof tab?.url !== 'string') continue;
                if (tab.url === historyUrl || tab.url === pwsUrl) {
                    await chrome.tabs.remove(tab.id!).catch(() => {});
                    closed += 1;
                }
            }
        }
    } catch { /* Optional in minimal unit harnesses. */ }
    return closed;
}

async function probeBackendHealthForSync(): Promise<{ ok: boolean; status: 'connected' | 'auth_required' | 'offline' | 'unknown'; version: string; checkedAt: number }> {
    const checkedAt = Date.now();
    try {
        const conn = await backendConnection();
        const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(5000) : undefined;
        const response = await fetch(`${conn.url}/health`, {
            method: 'GET',
            headers: conn.token ? { Authorization: `Bearer ${conn.token}` } : {},
            redirect: 'error',
            ...(signal ? { signal } : {}),
        });
        if (response.status === 401 || response.status === 403) {
            return { ok: false, status: 'auth_required', version: '', checkedAt };
        }
        if (!response.ok) {
            return { ok: false, status: 'offline', version: '', checkedAt };
        }
        let data: any = {};
        try {
            const txt = await response.text();
            data = txt ? JSON.parse(txt) : {};
        } catch { data = {}; }
        return {
            ok: true,
            status: 'connected',
            version: typeof data?.version === 'string' ? data.version.slice(0, 32) : '',
            checkedAt,
        };
    } catch {
        return { ok: false, status: 'offline', version: '', checkedAt };
    }
}

async function activatePrivacyMode(options: {
    mode?: 'privacy' | 'share-safe' | 'recording';
    reason?: string;
    shareSessionSource?: string;
    sessionId?: string;
    closeDetached?: boolean;
    closeAuxiliaryWindows?: boolean;
}) {
    return serializePrivacyTransition(async () => {
        await ensurePrivacyLoaded();
        const mode: 'privacy' | 'share-safe' | 'recording' =
            options.mode === 'recording'
                ? 'recording'
                : (options.mode === 'share-safe' ? 'share-safe' : 'privacy');
        const isRecording = mode === 'recording';
        const defaultReason = isRecording
            ? 'Recording Privacy Mode started (manual)'
            : (mode === 'share-safe' ? 'Share-Safe Mode activated' : 'Privacy Mode activated');
        const reason = String(options.reason || defaultReason).slice(0, 180);
        const shareSessionSource = typeof options.shareSessionSource === 'string' ? options.shareSessionSource.slice(0, 64) : 'manual';
        const shareSessionActive = shareSessionSource === 'presentation-workspace' || shareSessionSource === 'media-stream';
        const sessionId = typeof options.sessionId === 'string' && options.sessionId
            ? options.sessionId.slice(0, 80)
            : (shareSessionActive ? (typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `share_${Date.now()}`) : '');
        const activatedAt = Date.now();

        await advancePrivacyPhase('PRIVACY_ACTIVATED', reason, {
            mode,
            aiPaused: true,
            shareSafeActive: mode === 'share-safe' || (!isRecording && Boolean(privacyStateCache.shareSafeActive && isPrivacyPausedNow())),
            recordingPrivacyActive: isRecording,
            recordingSessionActive: isRecording,
            recordingSource: isRecording ? shareSessionSource : '',
            recordingStoppedAt: isRecording ? null : privacyStateCache.recordingStoppedAt,
            shareSessionActive: shareSessionActive || Boolean(privacyStateCache.shareSessionActive),
            shareSessionSource: shareSessionActive ? shareSessionSource : (privacyStateCache.shareSessionSource || shareSessionSource),
            activeSessionId: sessionId || privacyStateCache.activeSessionId || '',
            activationReason: reason,
            activatedAt: privacyStateCache.activatedAt || activatedAt,
            awaitingRestoreAfterShare: false,
            lastError: '',
        });
        void updatePrivacyBadge();

        const cancelledEntries = abortActiveAiRequests(reason);
        const cancelledAi = cancelledEntries.length;
        for (const entry of cancelledEntries) {
            await recordInterruptedMetadata({
                kind: entry.path.startsWith('/agent') ? 'agentic' : 'ai-request',
                path: entry.path,
                label: `Interrupted request (${entry.path}) during ${isRecording ? 'Recording Privacy' : (mode === 'share-safe' ? 'Share-Safe' : 'Privacy')} Mode`,
                tabId: entry.tabId ?? null,
                origin: entry.origin || '',
                dedupeKey: entry.dedupeKey,
            });
        }
        await advancePrivacyPhase('STOPPING_AI', `Cancelled ${cancelledAi} active AI request(s)`);

        const broadcastRes = await broadcastPrivacyState('stop');
        if (broadcastRes.stoppedAutomation > 0) {
            await recordInterruptedMetadata({
                kind: 'automation',
                label: `${broadcastRes.stoppedAutomation} tab automation task(s) stopped on pause`,
            });
        }
        const shouldCloseDetached = options.closeDetached !== false && shareSessionSource !== 'presentation-workspace';
        const closedDetached = shouldCloseDetached ? await closeDetachedPanelForPrivacy() : false;
        const closedAux = isRecording && options.closeAuxiliaryWindows !== false
            ? await closeAuxiliaryWindowsForRecording()
            : 0;
        const closedWindowsCount = (closedDetached ? 1 : 0) + closedAux;
        await advancePrivacyPhase('CANCELLING_AUTOMATION', `Stopped automation on ${broadcastRes.tabCount} tab(s)${closedWindowsCount ? `; closed ${closedWindowsCount} window(s)` : ''}`);

        let clearedItems: string[] = [];
        if (privacySettingsCache.clearTempDataOnPrivacy !== false) {
            clearedItems = await clearTemporarySensitiveStorage();
            if (isRecording && chrome.tabs?.query) {
                const tabs = await chrome.tabs.query({}).catch(() => []);
                await Promise.all(tabs.map(tab => Number.isInteger(tab?.id)
                    ? chrome.tabs.sendMessage(tab.id!, { action: 'privacy:clearTabTempData' }, { frameId: 0 }).catch(() => null)
                    : null));
            }
        }
        const totalInterrupted = cancelledAi + broadcastRes.stoppedAutomation + closedWindowsCount;
        const summaryParts: string[] = [];
        if (cancelledAi) summaryParts.push(`${cancelledAi} AI request${cancelledAi === 1 ? '' : 's'} cancelled`);
        if (broadcastRes.stoppedAutomation) summaryParts.push(`${broadcastRes.stoppedAutomation} tab task${broadcastRes.stoppedAutomation === 1 ? '' : 's'} stopped`);
        if (closedDetached) summaryParts.push('separate panel closed');
        if (closedAux) summaryParts.push(`${closedAux} auxiliary window${closedAux === 1 ? '' : 's'} closed`);
        const interruptedTaskSummary = summaryParts.length ? summaryParts.join(', ') : 'All AI & automation gates paused';
        await advancePrivacyPhase('CLEARING_DATA', clearedItems.length ? `Cleared ${clearedItems.length} temp cache key(s)` : 'Temp cache cleanup skipped per setting', {
            closedWindowsCount,
            lastClearedAt: clearedItems.length ? Date.now() : privacyStateCache.lastClearedAt,
            lastClearedItems: clearedItems.length ? clearedItems : privacyStateCache.lastClearedItems,
            interruptedTasksCount: totalInterrupted,
            interruptedTaskSummary,
        });

        await advancePrivacyPhase('WAITING_FOR_USER_AUTH', isRecording
            ? 'Recording Privacy Mode locked — stop recording & confirm restore when done'
            : 'Waiting for explicit user authorization to restore');
        void updatePrivacyBadge();
        await broadcastPrivacyState();
        return privacyStatusPayload();
    });
}

async function stopRecordingPrivacySession(source = 'manual', _sessionId?: string) {
    return serializePrivacyTransition(async () => {
        await ensurePrivacyLoaded();
        if (!isRecordingPrivacyNow()) {
            return { ok: false, status: 409, error: 'Recording Privacy Mode is not active.' };
        }
        const now = Date.now();
        const api = privacyApi();
        const detail = `Recording stopped (${source}) — awaiting explicit confirmation to restore`;
        const nextActivity = api?.appendActivity
            ? api.appendActivity(privacyStateCache, 'RECORDING_STOPPED', detail, now)
            : (privacyStateCache.activityLog || []);
        privacyStateCache = {
            ...privacyStateCache,
            recordingSessionActive: false,
            recordingStoppedAt: now,
            shareSessionActive: false,
            activeSessions: [],
            awaitingRestoreAfterShare: true,
            activationReason: 'Recording stopped. Confirm Restore Assistant to reconnect backend and show UI.',
            updatedAt: now,
            activityLog: nextActivity,
        };
        await persistPrivacyState(privacyStateCache);
        void updatePrivacyBadge();
        await broadcastPrivacyState();
        return privacyStatusPayload();
    });
}

async function activateCollaborativeMode(options: {
    consentAccepted?: boolean;
    reason?: string;
    session?: { id?: string; source?: string; label?: string };
    automationEnabled?: boolean;
}) {
    return serializePrivacyTransition(async () => {
        await ensurePrivacyLoaded();
        if (options.consentAccepted !== true) {
            return { ok: false, status: 403, error: 'Explicit consent is required to activate Collaborative Mode.' };
        }
        const api = privacyApi();
        const existingSessions: any[] = Array.isArray(privacyStateCache.activeSessions) ? [...privacyStateCache.activeSessions] : [];
        if (options.session?.source) {
            const sessionId = (typeof options.session.id === 'string' && options.session.id.trim())
                ? options.session.id.trim().slice(0, 80)
                : (typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `col_${Date.now()}`);
            if (!existingSessions.some(s => s.id === sessionId)) {
                existingSessions.push({
                    id: sessionId,
                    source: String(options.session.source).slice(0, 48),
                    label: String(options.session.label || 'Authorized sharing session').slice(0, 120),
                    startedAt: Date.now(),
                });
            }
        }
        const reason = String(options.reason || 'Collaborative Mode activated (AI active with visible disclosure)').slice(0, 180);
        await advancePrivacyPhase('COLLABORATIVE_ACTIVE', reason, {
            mode: 'collaborative',
            collaborativeActive: true,
            aiPaused: false,
            disclosureVisible: true,
            privacyProtectionActive: true,
            userConsentAccepted: true,
            automationEnabled: options.automationEnabled !== undefined ? Boolean(options.automationEnabled) : true,
            activeSessions: existingSessions,
            shareSessionActive: existingSessions.length > 0,
            shareSessionSource: existingSessions.at(-1)?.source || privacyStateCache.shareSessionSource || 'manual',
            activeSessionId: existingSessions.at(-1)?.id || '',
            activationReason: reason,
            activatedAt: privacyStateCache.activatedAt || Date.now(),
        }, true);
        void api;
        void updatePrivacyBadge();
        await broadcastPrivacyState();
        return privacyStatusPayload();
    });
}

async function setCollaborativeAiPaused(paused: boolean, reason?: string) {
    return serializePrivacyTransition(async () => {
        await ensurePrivacyLoaded();
        if (!isCollaborativeNow()) {
            return { ok: false, status: 409, error: 'Collaborative Mode is not active.' };
        }
        if (paused) {
            abortActiveAiRequests(reason || 'AI paused by user in Collaborative Mode');
        }
        await advancePrivacyPhase('COLLABORATIVE_ACTIVE', reason || (paused ? 'AI processing paused by user' : 'AI processing resumed by user'), {
            aiPaused: paused,
        }, true);
        void updatePrivacyBadge();
        await broadcastPrivacyState();
        return privacyStatusPayload();
    });
}

async function setCollaborativeAutomation(enabled: boolean) {
    return serializePrivacyTransition(async () => {
        await ensurePrivacyLoaded();
        if (!isCollaborativeNow()) {
            return { ok: false, status: 409, error: 'Collaborative Mode is not active.' };
        }
        await advancePrivacyPhase('COLLABORATIVE_ACTIVE', enabled ? 'Automation enabled in Collaborative Mode' : 'Automation stopped in Collaborative Mode', {
            automationEnabled: enabled,
        }, true);
        if (!enabled && chrome.tabs?.query) {
            const tabs = await chrome.tabs.query({}).catch(() => []);
            await Promise.all(tabs.map(tab => Number.isInteger(tab?.id)
                ? chrome.tabs.sendMessage(tab.id!, { action: 'privacy:stopAutomationOnly', state: privacyStateCache }, { frameId: 0 }).catch(() => null)
                : null));
        }
        await broadcastPrivacyState();
        return privacyStatusPayload();
    });
}

async function addCollaborativeSession(session: { id?: string; source?: string; label?: string }) {
    return serializePrivacyTransition(async () => {
        await ensurePrivacyLoaded();
        if (!isCollaborativeNow()) {
            return { ok: false, status: 409, error: 'Activate Collaborative Mode before attaching a collaborative session.' };
        }
        const id = (typeof session.id === 'string' && session.id.trim())
            ? session.id.trim().slice(0, 80)
            : (typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `col_${Date.now()}`);
        const source = String(session.source || 'media-stream').slice(0, 48);
        const label = String(session.label || (source === 'presentation-workspace' ? 'Presentation Workspace' : 'Browser screen share')).slice(0, 120);
        const current: any[] = Array.isArray(privacyStateCache.activeSessions) ? [...privacyStateCache.activeSessions] : [];
        const nextSessions = current.some(s => s.id === id) ? current : [...current, { id, source, label, startedAt: Date.now() }];
        await advancePrivacyPhase('COLLABORATIVE_ACTIVE', `Sharing session started: ${label}`, {
            activeSessions: nextSessions,
            shareSessionActive: nextSessions.length > 0,
            shareSessionSource: source,
            activeSessionId: id,
        }, true);
        void updatePrivacyBadge();
        await broadcastPrivacyState();
        return privacyStatusPayload();
    });
}

async function removeCollaborativeSession(sessionId?: string, source?: string) {
    return serializePrivacyTransition(async () => {
        await ensurePrivacyLoaded();
        if (!isCollaborativeNow()) return privacyStatusPayload();
        const current: any[] = Array.isArray(privacyStateCache.activeSessions) ? [...privacyStateCache.activeSessions] : [];
        const nextSessions = sessionId
            ? current.filter(s => s.id !== sessionId)
            : (source ? current.filter(s => s.source !== source) : []);
        const latest = nextSessions.at(-1);
        await advancePrivacyPhase('COLLABORATIVE_ACTIVE', 'Sharing session ended (AI state unchanged)', {
            activeSessions: nextSessions,
            shareSessionActive: nextSessions.length > 0,
            shareSessionSource: latest?.source || '',
            activeSessionId: latest?.id || '',
        }, true);
        void updatePrivacyBadge();
        await broadcastPrivacyState();
        return privacyStatusPayload();
    });
}

async function endCollaborativeMode(authorized = true) {
    return serializePrivacyTransition(async () => {
        await ensurePrivacyLoaded();
        if (!authorized) {
            return { ok: false, status: 403, error: 'Explicit user authorization is required to end Collaborative Mode.' };
        }
        if (privacyStateCache.phase === 'NORMAL') return privacyStatusPayload();
        if (!isCollaborativeNow()) {
            return { ok: false, status: 409, error: `Cannot end Collaborative Mode while in state ${privacyStateCache.phase}.` };
        }
        await advancePrivacyPhase('NORMAL', 'Collaborative session ended cleanly', {}, true);
        void updatePrivacyBadge();
        await broadcastPrivacyState('restored');
        return privacyStatusPayload();
    });
}

async function markShareSessionEnded(source = 'media-stream', sessionId?: string) {
    if (isCollaborativeNow()) {
        return removeCollaborativeSession(sessionId, source);
    }
    return serializePrivacyTransition(async () => {
        await ensurePrivacyLoaded();
        if (isCollaborativeNow()) {
            return privacyStatusPayload();
        }
        if (!isPrivacyPausedNow()) {
            return privacyStatusPayload();
        }
        // Never auto-restore Normal Mode when sharing ends in Privacy Mode.
        privacyStateCache = {
            ...privacyStateCache,
            shareSessionActive: false,
            activeSessions: [],
            awaitingRestoreAfterShare: true,
            activationReason: `${source === 'presentation-workspace' ? 'Presentation Workspace' : 'Screen sharing'} ended. Review before restoring Assistant.`,
            updatedAt: Date.now(),
        };
        await persistPrivacyState(privacyStateCache);
        void updatePrivacyBadge();
        await broadcastPrivacyState();
        return privacyStatusPayload();
    });
}

async function restoreNormalMode(
    authorized: boolean,
    source = 'user',
    options?: { verifyHealth?: boolean; restoreUi?: boolean },
) {
    return serializePrivacyTransition(async () => {
        await ensurePrivacyLoaded();
        if (authorized !== true) {
            return { ok: false, status: 403, error: 'Explicit user authorization is required to restore Normal Mode.' };
        }
        if (privacyStateCache.phase === 'NORMAL') {
            return privacyStatusPayload();
        }
        if (privacyStateCache.phase !== 'WAITING_FOR_USER_AUTH') {
            return { ok: false, status: 409, error: `Cannot restore while Assistant is in state ${privacyStateCache.phase}.` };
        }
        const wasRecording = isRecordingPrivacyNow();
        await advancePrivacyPhase('RESTORING_NORMAL', `Authorized by ${source}`, {}, true);
        const backendHealth = (options?.verifyHealth || wasRecording)
            ? await probeBackendHealthForSync()
            : null;
        await advancePrivacyPhase(
            'NORMAL',
            wasRecording
                ? `Restored from Recording Privacy Mode (backend: ${backendHealth?.status || 'unchecked'}; queued tasks not auto-restarted)`
                : 'Restored Normal Mode (queued tasks are not auto-restarted)',
            backendHealth ? { lastBackendHealthCheck: backendHealth } : {},
            true,
        );
        void updatePrivacyBadge();
        await broadcastPrivacyState('restored', { restoreUi: Boolean(options?.restoreUi || wasRecording) });
        return { ...privacyStatusPayload(), ...(backendHealth ? { backendHealth } : {}) };
    });
}

async function userClearSensitiveData(scope: string, sender: chrome.runtime.MessageSender) {
    await ensurePrivacyLoaded();
    const cleared: string[] = [];
    if (scope === 'temp' || scope === 'all-local') {
        cleared.push(...await clearTemporarySensitiveStorage());
        if (chrome.tabs?.query) {
            const tabs = await chrome.tabs.query({}).catch(() => []);
            await Promise.all(tabs.map(tab => Number.isInteger(tab?.id)
                ? chrome.tabs.sendMessage(tab.id!, { action: 'privacy:clearTabTempData' }, { frameId: 0 }).catch(() => null)
                : null));
        }
        privacyStateCache = {
            ...privacyStateCache,
            lastClearedAt: Date.now(),
            lastClearedItems: cleared,
            updatedAt: Date.now(),
        };
        await persistPrivacyState(privacyStateCache);
        await broadcastPrivacyState();
        return { ok: true, cleared, state: privacyStateCache };
    }
    if (scope === 'history') {
        const extBase = typeof chrome.runtime.getURL === 'function' ? chrome.runtime.getURL('') : '';
        if (!extBase || !sender.url?.startsWith(extBase)) {
            return { ok: false, status: 403, error: 'Open the extension popup or history page to delete saved history.' };
        }
        const connection = await backendConnection();
        const response = await fetch(`${connection.url}/history`, {
            signal: AbortSignal.timeout(8000),
            method: 'DELETE',
            headers: connection.token ? { Authorization: `Bearer ${connection.token}` } : {},
            redirect: 'error',
        });
        if (!response.ok) return { ok: false, status: response.status, error: 'Could not delete saved history from backend.' };
        return { ok: true, cleared: ['backend:scan_history'], state: privacyStateCache };
    }
    return { ok: false, status: 400, error: 'Unsupported deletion scope.' };
}

(globalThis as any).onPresentationWorkspaceSessionChanged = async (event: 'started' | 'stopped') => {
    await ensurePrivacyLoaded();
    if (isCollaborativeNow()) {
        if (event === 'started') {
            await addCollaborativeSession({ source: 'presentation-workspace', label: 'Presentation Workspace' });
        } else {
            await removeCollaborativeSession(undefined, 'presentation-workspace');
        }
        return;
    }
    if (event === 'started' && privacySettingsCache.autoPauseOnPresentationStart === true) {
        await activatePrivacyMode({
            mode: 'share-safe',
            reason: 'Presentation Workspace session started',
            shareSessionSource: 'presentation-workspace',
            closeDetached: false,
        });
    } else if (event === 'stopped' && privacyStateCache.shareSessionSource === 'presentation-workspace' && isPrivacyPausedNow()) {
        await markShareSessionEnded('presentation-workspace');
    }
};

chrome.storage?.local?.onChanged?.addListener?.(changes => {
    const settingsKey = privacyApi()?.SETTINGS_KEY || 'assistantPrivacySettings';
    const stateKey = privacyApi()?.STATE_KEY || 'assistantPrivacyState';
    if (changes[settingsKey]) {
        const api = privacyApi();
        privacySettingsCache = api?.sanitizeSettings ? api.sanitizeSettings(changes[settingsKey].newValue) : privacySettingsCache;
    }
    if (changes[stateKey] && changes[stateKey].newValue) {
        const api = privacyApi();
        if (api?.sanitizeState) privacyStateCache = api.sanitizeState(changes[stateKey].newValue);
    }
});
void ensurePrivacyLoaded(true);
function parseIpv4Host(hostname: string): number[] | null {
    const clean = hostname.replace(/\.$/, '').toLowerCase();
    if (/^\d+$/.test(clean)) {
        const num = Number(clean);
        if (!Number.isInteger(num) || num < 0 || num > 0xFFFFFFFF) return null;
        return [(num >>> 24) & 255, (num >>> 16) & 255, (num >>> 8) & 255, num & 255];
    }
    const parts = clean.split('.');
    if (parts.length !== 4) return null;
    const octets: number[] = [];
    for (const part of parts) {
        if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
        const n = Number(part);
        if (n < 0 || n > 255) return null;
        octets.push(n);
    }
    return octets;
}

function normalizeHostForSsrf(hostname: string): string {
    return hostname.replace(/^\[|\]$/g, '').split('%')[0].replace(/\.$/, '').toLowerCase();
}

function isLoopbackHost(hostname: string): boolean {
    const host = normalizeHostForSsrf(hostname);
    if (!host) return false;
    if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
    const ipv4 = parseIpv4Host(host);
    return Boolean(ipv4 && ipv4[0] === 127);
}

function isPrivateOrBlockedHost(hostname: string): 'loopback' | 'private' | null {
    const host = normalizeHostForSsrf(hostname);
    if (!host) return 'private';
    if (isLoopbackHost(host)) return 'loopback';
    if (host === '0.0.0.0' || host === '::' || host.endsWith('.local') || host.endsWith('.internal')
        || host === 'metadata' || host === 'metadata.google.internal') return 'private';
    const ipv4 = parseIpv4Host(host);
    if (ipv4) {
        const [a, b] = ipv4;
        return a === 0 || a === 10 || (a === 100 && b >= 64 && b <= 127)
            || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
            || (a === 192 && b === 168) || a >= 224 ? 'private' : null;
    }
    if (host.includes(':')) {
        if (host.startsWith('::ffff:')) {
            const mapped = host.slice(7);
            const mappedIpv4 = parseIpv4Host(mapped);
            if (mappedIpv4) return isPrivateOrBlockedHost(mappedIpv4.join('.'));
            const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
            if (hexMatch) {
                const hi = parseInt(hexMatch[1], 16);
                const lo = parseInt(hexMatch[2], 16);
                return isPrivateOrBlockedHost(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
            }
            return 'private';
        }
        if (host.startsWith('64:ff9b:') || /^(?:fc|fd)[0-9a-f]{2}:/i.test(host)
            || /^fe[89ab][0-9a-f]:/i.test(host) || /^ff[0-9a-f]{2}:/i.test(host)) return 'private';
    }
    return null;
}

async function isAgenticEnabled(): Promise<boolean> {
    if (!chrome.storage?.local) return false;
    const saved = await chrome.storage.local.get('assistantAgenticEnabled');
    return saved?.assistantAgenticEnabled === true;
}

async function agenticConnection(): Promise<{url: string; token: string}> {
    const base = await backendConnection();
    if (!chrome.storage?.local) return {url: base.url, token: ''};
    const saved = await chrome.storage.local.get('assistantAgenticToken');
    return {url: base.url, token: typeof saved.assistantAgenticToken === 'string' ? saved.assistantAgenticToken.trim() : ''};
}
const LOCAL_BACKEND_URL = 'http://127.0.0.1:8000';

async function backendConnection() {
    if (!chrome.storage?.local) return {url: LOCAL_BACKEND_URL, token: ''};
    const saved = await chrome.storage.local.get(['assistantBackendUrl', 'assistantBackendToken']);
    const rawUrl = typeof saved.assistantBackendUrl === 'string' ? saved.assistantBackendUrl.trim() : '';
    const token = typeof saved.assistantBackendToken === 'string' ? saved.assistantBackendToken.trim() : '';
    if (!rawUrl) return {url: LOCAL_BACKEND_URL, token: ''};
    let parsed: URL;
    try { parsed = new URL(rawUrl); }
    catch { throw Error('Invalid backend URL. Open Backend connection and save a valid server URL.'); }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
    if (parsed.username || parsed.password || !['http:', 'https:'].includes(parsed.protocol)
        || (!local && parsed.protocol !== 'https:') || parsed.pathname !== '/' || parsed.search || parsed.hash
        || (!local && isPrivateOrBlockedHost(parsed.hostname))) {
        throw Error('Use a plain HTTPS backend URL, or an HTTP loopback URL for a local server.');
    }
    return {url: parsed.origin, token};
}
async function workspaceVersionFile(file: string) {
    const response = await fetch(`${chrome.runtime.getURL(file)}?workspace=${Date.now()}`, {
        cache: 'no-store', signal: AbortSignal.timeout(4000),
    });
    return response.ok ? (await response.json()).version : null;
}
async function checkWorkspaceUpdate() {
    if (updateCheckRunning || isPrivacyPausedNow() || Date.now() - lastWorkspaceCheck < 2500) return;
    updateCheckRunning = true;
    lastWorkspaceCheck = Date.now();
    let preparedAny = false;
    try {
        const current = chrome.runtime.getManifest().version;
        const ready = await workspaceVersionFile('workspace-release.json');
        if (typeof ready !== 'string' || !/^\d+(?:\.\d+){1,3}$/.test(ready) || ready === current) return;
        if (await workspaceVersionFile('manifest.json') !== ready) return;
        const tabs = (await chrome.tabs.query({})).filter(tab=>/^https?:\/\//.test(tab.url || ''));
        const states = await Promise.all(tabs.map(async tab=>{
            try {return {tab,state:await chrome.tabs.sendMessage(tab.id,{action:'assistantUpdateStatus'},{frameId:0})};}
            catch {return {tab,state:null};}
        }));
        if (states.some(item=>item.state?.busy)) return;
        for (const {tab,state} of states) {
            if (!state) continue;
            const prepared = await chrome.tabs.sendMessage(tab.id,{action:'assistantPrepareUpdate'},{frameId:0});
            if (!prepared?.ready) {await attachUpdatedPanels();return;}
            preparedAny = true;
        }
        await rememberDetachedPanelForUpdate(ready);
        chrome.runtime.reload();
    } catch {
        // A tab can navigate between the idle and prepare checks.
        if (preparedAny) await attachUpdatedPanels();
    }
    finally {updateCheckRunning=false;}
}
const attachingTabs = new Set<number>();

async function cleanupAndAttachTab(tabId: number) {
    const manifest = chrome.runtime.getManifest();
    const groups = manifest?.content_scripts || [];
    if (!groups.length || !chrome.scripting?.executeScript) return false;
    if (attachingTabs.has(tabId)) return false;
    attachingTabs.add(tabId);
    try {
        const ping = await chrome.tabs.sendMessage(tabId, {action: 'assistantPanelPing'}, {frameId: 0}).catch(() => null);
        if (ping?.ok) return false;
        await chrome.scripting.executeScript({
            target: {tabId},
            func: () => {
                document.dispatchEvent(new CustomEvent('browser-assistant-cleanup'));
                for (const id of ['assistant-root', 'assistant-journal', 'assistant-journal-countdown-badge', 'assistant-automation-notice']) {
                    document.getElementById(id)?.remove();
                }
            },
        });
        for (const group of groups) {
            if (group.css?.length) {
                await chrome.scripting.insertCSS({target: {tabId}, files: group.css});
            }
            if (group.js?.length) {
                await chrome.scripting.executeScript({target: {tabId}, files: group.js});
            }
        }
        return true;
    } catch {
        /* Chrome may restrict particular sites; leave them alone. */
        return false;
    } finally {
        attachingTabs.delete(tabId);
    }
}

async function ensureTabAttached(tabId: number) {
    if (!Number.isInteger(tabId) || !chrome.scripting?.executeScript) return;
    try {
        const tab = await chrome.tabs.get(tabId);
        if (!/^https?:\/\//.test(tab?.url || '')) return;
        await cleanupAndAttachTab(tabId);
    } catch { /* Tab may have closed or be restricted. */ }
}

async function attachUpdatedPanels() {
    if (!chrome.scripting?.executeScript) return;
    const tabs = (await chrome.tabs.query({})).filter(tab => /^https?:\/\//.test(tab.url || ''));
    await Promise.all(tabs.map(tab => cleanupAndAttachTab(tab.id)));
}
let activeAttachAndRestore: Promise<void> | null = null;
function ensurePanelsAttachedAndRestored() {
    if (!activeAttachAndRestore) {
        activeAttachAndRestore = attachUpdatedPanels()
            .then(() => restoreDetachedPanelAfterUpdate())
            .catch(() => {})
            .finally(() => { activeAttachAndRestore = null; });
    }
    return activeAttachAndRestore;
}

chrome.alarms.create('assistant-workspace-update',{periodInMinutes:0.5});
chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name !== 'assistant-workspace-update') return;
    if (isPrivacyPausedNow()) {
        void updatePrivacyBadge();
        return;
    }
    void checkWorkspaceUpdate();
    void updateJournalBadge();
});
chrome.runtime.onInstalled.addListener(details => {
    void ensurePrivacyLoaded(true).then(() => ensurePanelsAttachedAndRestored());
    if (details.reason === 'update') void clearRetiredReminderSettings();
});
chrome.runtime.onStartup?.addListener(() => {
    void ensurePrivacyLoaded(true).then(() => ensurePanelsAttachedAndRestored());
});
chrome.tabs?.onActivated?.addListener(info => {
    void ensureTabAttached(info.tabId);
});
chrome.windows?.onFocusChanged?.addListener(windowId => {
    if (!chrome.tabs?.query || windowId === -1) return;
    void chrome.tabs.query({active: true, windowId}).then(tabs => {
        if (tabs[0]?.id !== undefined) return ensureTabAttached(tabs[0].id);
    }).catch(() => {});
});
if (chrome.scripting?.executeScript && chrome.tabs?.query) {
    void ensurePanelsAttachedAndRestored();
}

async function clearRetiredReminderSettings() {
    try {
        const storage = chrome.storage.local;
        const keys = Object.keys(await storage.get()).filter(key =>
            key === 'assistantJournalReminderConfig' || key.startsWith('assistantJournalReminder:'));
        if (keys.length) await storage.remove(keys);
    } catch (error) {
        console.warn('Could not remove retired journal reminder settings.', error);
    }
}

let journalBadgeRevision = 0;
function activeJournalTimers(data: AssistantJournalTimerData, now = Date.now()): AssistantJournalTimer[] {
    const prefix = 'assistantJournalTimer:';
    const timers = new Map<string, number>();
    const last = data.assistantJournalTimer;
    if (typeof last?.path === 'string') timers.set(last.path.replace(/\/$/, ''), last.deadline);
    for (const [key, deadline] of Object.entries(data)) {
        if (key.startsWith(prefix) && typeof deadline === 'number') timers.set(key.slice(prefix.length), deadline);
    }
    return [...timers].filter(([path, deadline]) => /^\/modules\/reflective-journal\/[^/]+$/.test(path) &&
        Number.isFinite(deadline) && deadline > now && !data[`assistantJournalConfirmed:${path}`])
        .map(([path, deadline]) => ({path, deadline})).sort((a, b) => a.deadline - b.deadline);
}

async function updateJournalBadge() {
    if (isPrivacyPausedNow()) return;
    const storage = chrome.storage?.local;
    if (!storage || !chrome.action) return;
    const revision = ++journalBadgeRevision;
    try {
        const timers = activeJournalTimers(await storage.get<AssistantJournalTimerData>());
        const remaining = timers[0]?.deadline - Date.now();
        if (revision !== journalBadgeRevision) return;
        const minutes = Math.ceil(remaining / 60000);
        const active = Number.isFinite(minutes) && minutes > 0;
        const text = active ? (remaining < 60000 ? '<1m' : minutes > 999 ? '999+' : `${minutes}m`) : '';
        await Promise.all([
            chrome.action.setBadgeText({text}),
            chrome.action.setBadgeBackgroundColor({color: '#111315'}),
            chrome.action.setTitle({title: active ? `Browser Assistant · ${timers.length > 1 ? 'Next journal' : 'Journal'}: about ${minutes} min left` : 'Browser Assistant'}),
        ]);
    } catch { /* Retry when the timer changes or on the next alarm. */ }
}

chrome.storage?.local.onChanged?.addListener(changes => {
    if (Object.keys(changes).some(key => key.startsWith('assistantJournalTimer') || key.startsWith('assistantJournalConfirmed:'))) {
        void updateJournalBadge();
    }
});
void updateJournalBadge();

// Browser-level shortcuts from manifest.commands. They still work when a site
// swallows keydown events or focus sits in a subframe.
chrome.commands?.onCommand.addListener(async (command: string) => {
    if (command === 'privacy-share-safe-toggle') {
        await ensurePrivacyLoaded();
        if (isPrivacyPausedNow()) await restoreNormalMode(true, 'command');
        else await activatePrivacyMode({ mode: 'share-safe', reason: 'Share-Safe shortcut activated', shareSessionSource: 'shortcut' });
        return;
    }
    if (command === 'agentic-toggle') {
        const [tab] = await chrome.tabs.query({active: true, lastFocusedWindow: true});
        if (!tab?.id) return;
        try { await chrome.tabs.sendMessage(tab.id, {action: 'agent:toggle'}, {frameId: 0}); }
        catch { /* Not a page running Agentic V3. */ }
        return;
    }
    const match = /^panel-(open|close|vision|minimal)$/.exec(command);
    if (!match) return;
    const [tab] = await chrome.tabs.query({active: true, lastFocusedWindow: true});
    const session = typeof detachedPanelSession === 'function' ? await detachedPanelSession().catch(() => undefined) : undefined;
    if (session && tab && (tab.windowId === session.windowId || tab.id === session.targetTabId)) {
        const panelTabs = await chrome.tabs.query({windowId: session.windowId}).catch(() => []);
        const detachedTab = panelTabs.find(item => (item.url || item.pendingUrl) === detachedPage());
        if (detachedTab?.id !== undefined) {
            if (match[1] === 'open') await chrome.windows.update(session.windowId, {focused: true}).catch(() => {});
            try { await chrome.tabs.sendMessage(detachedTab.id, {action: 'detached:command', command: match[1]}); }
            catch { /* Detached window may have closed concurrently. */ }
            return;
        }
    }
    if (!tab?.id) return;
    try { await chrome.tabs.sendMessage(tab.id, {action: `panel:${match[1]}`}, {frameId: 0}); }
    catch { /* Not a page the assistant can run on. */ }
});

chrome.runtime.onMessage.addListener((request: AssistantMessage, sender, sendResponse) => {
    if (!request || typeof request.action !== 'string') {
        sendResponse({error:'Invalid extension message'}); return false;
    }
    if (request.action === 'checkWorkspaceUpdate' && sender.id === chrome.runtime.id) {
        sendResponse({ok:true, paused: isPrivacyPausedNow()});
        if (!isPrivacyPausedNow()) void checkWorkspaceUpdate();
        return false;
    }
    if (request.action.startsWith('privateWorkspace:')) {
        // Strict boundary: Private Workspace data/config/notes are accessible ONLY to extension-origin pages.
        if (!isTrustedExtensionOrigin(sender)) {
            sendResponse({ ok: false, status: 403, error: 'Blocked: Private Workspace is isolated from webpage content scripts.' });
            return false;
        }
        (async () => {
            await ensurePrivacyLoaded();
            const pws = privateWorkspaceApi();
            if (request.action === 'privateWorkspace:open') {
                return await openOrFocusPrivateWorkspaceWindow();
            }
            if (request.action === 'privateWorkspace:getState') {
                const [notes, interruptedTasks, winState, configSaved, tabs] = await Promise.all([
                    loadPrivateNotes(),
                    loadInterruptedTasks(),
                    getPrivateWorkspaceWindowState(),
                    chrome.storage?.local?.get?.([
                        'assistantBackendUrl',
                        'assistantBackendToken',
                        'assistantPreferredCodingLanguage',
                        'assistantAgenticEnabled',
                        'assistantAgenticToken',
                        'assistantPresentationWorkspaceSettings',
                    ]).catch(() => ({} as Record<string, unknown>)) || {},
                    chrome.tabs?.query?.({ active: true }).catch(() => []) || [],
                ]);
                const activeWebTab = tabs.find(t => t.url && /^https?:\/\//.test(t.url));
                let activeOrigin = '';
                try { activeOrigin = activeWebTab?.url ? new URL(activeWebTab.url).origin : ''; } catch {}
                const cfg = configSaved as Record<string, unknown>;
                const pwSettings = cfg.assistantPresentationWorkspaceSettings as { theme?: string } | undefined;
                return {
                    ok: true,
                    privacyState: privacyStateCache,
                    privacySettings: privacySettingsCache,
                    capabilities: privacyCapabilitiesPayload(),
                    activeRequestCount: activeAiControllers.size,
                    notes,
                    interruptedTasks,
                    windowState: winState,
                    theme: pwSettings?.theme || 'light',
                    activeSharedTab: activeWebTab ? { id: activeWebTab.id, title: String(activeWebTab.title || activeOrigin).slice(0, 80), origin: activeOrigin } : null,
                    isolation: pws?.buildIsolationReport
                        ? pws.buildIsolationReport({ privateWindowState: winState, notesCount: notes.length, privacyPaused: isPrivacyPausedNow() })
                        : { captureExclusionVerified: false, privateWindowOpen: winState.windowId !== null, notesCount: notes.length },
                    config: {
                        backendUrl: typeof cfg.assistantBackendUrl === 'string' ? cfg.assistantBackendUrl : '',
                        backendToken: typeof cfg.assistantBackendToken === 'string' ? cfg.assistantBackendToken : '',
                        preferredCodingLanguage: typeof cfg.assistantPreferredCodingLanguage === 'string' ? cfg.assistantPreferredCodingLanguage : 'cpp',
                        agenticEnabled: cfg.assistantAgenticEnabled === true,
                        agenticToken: typeof cfg.assistantAgenticToken === 'string' ? cfg.assistantAgenticToken : '',
                    },
                };
            }
            if (request.action === 'privateWorkspace:saveNote') {
                if (!pws?.upsertNote) return { ok: false, error: 'Private Workspace module unavailable.' };
                const current = await loadPrivateNotes();
                const { notes, saved } = pws.upsertNote(current, request.note || {});
                await savePrivateNotes(notes);
                return { ok: true, note: saved, notes };
            }
            if (request.action === 'privateWorkspace:deleteNote') {
                if (!pws?.deleteNoteById) return { ok: false, error: 'Private Workspace module unavailable.' };
                const next = pws.deleteNoteById(await loadPrivateNotes(), String(request.noteId || ''));
                await savePrivateNotes(next);
                return { ok: true, notes: next };
            }
            if (request.action === 'privateWorkspace:clearNotes') {
                await savePrivateNotes([]);
                return { ok: true, notes: [] };
            }
            if (request.action === 'privateWorkspace:exportNotes') {
                const notes = await loadPrivateNotes();
                return { ok: true, exportJson: pws?.buildSafeNoteExport ? pws.buildSafeNoteExport(notes) : JSON.stringify({ notes }, null, 2) };
            }
            if (request.action === 'privateWorkspace:saveConfig') {
                const patch = (request.config || {}) as Record<string, unknown>;
                const updates: Record<string, unknown> = {};
                if ('backendUrl' in patch) {
                    const rawUrl = typeof patch.backendUrl === 'string' ? patch.backendUrl.trim() : '';
                    if (rawUrl) {
                        const parsed = new URL(rawUrl);
                        const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
                        if (parsed.username || parsed.password || !['http:', 'https:'].includes(parsed.protocol)
                            || (!local && parsed.protocol !== 'https:') || parsed.pathname !== '/' || parsed.search || parsed.hash
                            || (!local && isPrivateOrBlockedHost(parsed.hostname))) {
                            return { ok: false, error: 'Use a plain HTTPS server URL, or an HTTP loopback URL for a local server.' };
                        }
                    }
                    updates.assistantBackendUrl = rawUrl;
                }
                if ('backendToken' in patch) updates.assistantBackendToken = typeof patch.backendToken === 'string' ? patch.backendToken.trim() : '';
                if ('preferredCodingLanguage' in patch && typeof patch.preferredCodingLanguage === 'string' && patch.preferredCodingLanguage.trim()) {
                    updates.assistantPreferredCodingLanguage = patch.preferredCodingLanguage.trim().slice(0, 32);
                }
                if ('agenticEnabled' in patch) {
                    const enabled = patch.agenticEnabled === true;
                    const existingSaved = await chrome.storage.local.get('assistantAgenticToken').catch(() => ({} as Record<string, unknown>));
                    const nextToken = 'agenticToken' in patch
                        ? (typeof patch.agenticToken === 'string' ? patch.agenticToken.trim() : '')
                        : String(existingSaved?.assistantAgenticToken || '').trim();
                    if (enabled && !nextToken) return { ok: false, error: 'An Agentic API token is required before enabling Agentic V3.' };
                    updates.assistantAgenticEnabled = enabled;
                }
                if ('agenticToken' in patch) updates.assistantAgenticToken = typeof patch.agenticToken === 'string' ? patch.agenticToken.trim() : '';
                if (Object.keys(updates).length && chrome.storage?.local?.set) {
                    await chrome.storage.local.set(updates);
                }
                return { ok: true };
            }
            if (request.action === 'privateWorkspace:testConnection') {
                if (isFullPrivacyLockedNow()) {
                    return { ok: false, status: 423, error: 'Privacy Mode is active. Restore Assistant before testing backend health.' };
                }
                const conn = await backendConnection();
                const resp = await fetch(`${conn.url}/health`, {
                    signal: AbortSignal.timeout(8000),
                    method: 'GET',
                    headers: conn.token ? { Authorization: `Bearer ${conn.token}` } : {},
                    redirect: 'error',
                });
                const data = await resp.json().catch(() => ({}));
                if (!resp.ok) return { ok: false, status: resp.status, error: `Backend returned HTTP ${resp.status}.` };
                return {
                    ok: true,
                    version: data?.version,
                    groqConfigured: Boolean(data?.groq_configured),
                    geminiConfigured: Boolean(data?.gemini_configured),
                };
            }
            if (request.action === 'privateWorkspace:dismissTask') {
                const targetId = String(request.taskId || '');
                const tasks = await loadInterruptedTasks();
                const next = tasks.map(t => t.id === targetId ? { ...t, status: 'dismissed' } : t);
                await saveInterruptedTasks(next);
                return { ok: true, interruptedTasks: next };
            }
            if (request.action === 'privateWorkspace:clearInterruptedTasks') {
                await saveInterruptedTasks([]);
                return { ok: true, interruptedTasks: [] };
            }
            if (request.action === 'privateWorkspace:recoverTask') {
                if (isFullPrivacyLockedNow() || isPrivacyPausedNow()) {
                    return { ok: false, status: 423, error: 'Resume AI Processing / Restore Assistant before recovering an interrupted task.' };
                }
                const targetId = String(request.taskId || '');
                if (!targetId || recoveringTaskIds.has(targetId)) {
                    return { ok: false, status: 409, error: 'Recovery already in progress for this task.' };
                }
                recoveringTaskIds.add(targetId);
                try {
                    const tasks = await loadInterruptedTasks();
                    const found = tasks.find(t => t.id === targetId);
                    if (!found) return { ok: false, status: 404, error: 'Interrupted task not found.' };
                    if (found.status !== 'interrupted') {
                        return { ok: false, status: 409, error: `Task is already ${found.status}; duplicate recovery blocked.` };
                    }
                    if (typeof found.tabId === 'number' && chrome.tabs?.update) {
                        await chrome.tabs.update(found.tabId, { active: true }).catch(() => {});
                    }
                    const next = tasks.map(t => t.id === targetId ? { ...t, status: 'recovered', recoveredAt: Date.now() } : t);
                    await saveInterruptedTasks(next);
                    return { ok: true, interruptedTasks: next, message: 'Original tab focused and task marked recovered. Re-run manually when ready (no duplicate request sent).' };
                } finally {
                    recoveringTaskIds.delete(targetId);
                }
            }
            return { ok: false, error: `Unknown privateWorkspace action: ${request.action}` };
        })().then(sendResponse).catch(error => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
        return true;
    }
    if (request.action.startsWith('recording:')) {
        if (sender.id !== chrome.runtime.id) {
            sendResponse({ ok: false, error: 'Blocked untrusted recording sender.' });
            return false;
        }
        const isExtensionPage = isTrustedExtensionOrigin(sender);
        (async () => {
            await ensurePrivacyLoaded();
            if (request.action === 'recording:getStatus') {
                return privacyStatusPayload();
            }
            if (request.action === 'recording:clearTemp') {
                if (!isExtensionPage) {
                    return { ok: false, status: 403, error: 'Open popup or Private Workspace to clear temporary data.' };
                }
                return await userClearSensitiveData('temp', sender);
            }
            if (request.action === 'recording:start') {
                if (!isExtensionPage) {
                    return { ok: false, status: 403, error: 'Open popup or Private Workspace to start Recording Privacy Mode.' };
                }
                return await activatePrivacyMode({
                    mode: 'recording',
                    reason: typeof request.reason === 'string' && request.reason.trim()
                        ? request.reason
                        : 'Recording Privacy Mode started (manual)',
                    shareSessionSource: typeof request.shareSessionSource === 'string' ? request.shareSessionSource : 'manual',
                    sessionId: typeof request.sessionId === 'string' ? request.sessionId : undefined,
                    closeAuxiliaryWindows: request.closeAuxiliaryWindows !== false,
                });
            }
            if (request.action === 'recording:stop') {
                if (!isExtensionPage) {
                    return { ok: false, status: 403, error: 'Open popup or Private Workspace to stop Recording Privacy Mode.' };
                }
                return await stopRecordingPrivacySession(
                    typeof request.shareSessionSource === 'string' ? request.shareSessionSource : 'manual',
                    typeof request.sessionId === 'string' ? request.sessionId : undefined,
                );
            }
            if (request.action === 'recording:restore') {
                if (!isExtensionPage || request.confirmed !== true || request.authorized !== true) {
                    return { ok: false, status: 403, error: 'Explicit user confirmation is required to restore from Recording Privacy Mode.' };
                }
                return await restoreNormalMode(true, 'recording-restore-confirmed', { verifyHealth: true, restoreUi: true });
            }
            return { ok: false, error: `Unknown recording action: ${request.action}` };
        })().then(sendResponse).catch(error => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
        return true;
    }
    if (request.action.startsWith('collaborative:')) {
        if (sender.id !== chrome.runtime.id) {
            sendResponse({ ok: false, error: 'Blocked untrusted collaborative sender.' });
            return false;
        }
        const isExtensionPage = isTrustedExtensionOrigin(sender);
        (async () => {
            await ensurePrivacyLoaded();
            if (request.action === 'collaborative:activate') {
                if (!isExtensionPage && request.source !== 'shortcut') {
                    return { ok: false, status: 403, error: 'Open popup or Private Workspace to enable Collaborative Mode.' };
                }
                return await activateCollaborativeMode({
                    consentAccepted: request.consentAccepted === true || request.authorized === true,
                    reason: typeof request.reason === 'string' ? request.reason : undefined,
                    automationEnabled: request.enabled !== undefined ? Boolean(request.enabled) : undefined,
                    session: request.shareSessionSource
                        ? { id: request.sessionId, source: request.shareSessionSource, label: request.label }
                        : undefined,
                });
            }
            if (request.action === 'collaborative:pauseAi') {
                return await setCollaborativeAiPaused(true, typeof request.reason === 'string' ? request.reason : undefined);
            }
            if (request.action === 'collaborative:resumeAi') {
                return await setCollaborativeAiPaused(false, typeof request.reason === 'string' ? request.reason : undefined);
            }
            if (request.action === 'collaborative:setAutomation') {
                return await setCollaborativeAutomation(request.enabled === true);
            }
            if (request.action === 'collaborative:addSession') {
                return await addCollaborativeSession({
                    id: request.sessionId,
                    source: request.shareSessionSource,
                    label: request.label,
                });
            }
            if (request.action === 'collaborative:removeSession') {
                return await removeCollaborativeSession(request.sessionId, request.shareSessionSource);
            }
            if (request.action === 'collaborative:end') {
                return await endCollaborativeMode(request.authorized !== false);
            }
            return { ok: false, error: `Unknown collaborative action: ${request.action}` };
        })().then(sendResponse).catch(error => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
        return true;
    }
    if (request.action.startsWith('privacy:')) {
        if (sender.id !== chrome.runtime.id) {
            sendResponse({ ok: false, error: 'Blocked untrusted privacy sender.' });
            return false;
        }
        const isExtensionPage = isTrustedExtensionOrigin(sender);
        (async () => {
            await ensurePrivacyLoaded();
            if (request.action === 'privacy:getState') return privacyStatusPayload();
            if (request.action === 'privacy:activate') {
                return await activatePrivacyMode({
                    mode: request.mode === 'recording' ? 'recording' : (request.mode === 'share-safe' ? 'share-safe' : 'privacy'),
                    reason: typeof request.reason === 'string' ? request.reason : undefined,
                    shareSessionSource: typeof request.shareSessionSource === 'string' ? request.shareSessionSource : 'manual',
                    sessionId: typeof request.sessionId === 'string' ? request.sessionId : undefined,
                    closeAuxiliaryWindows: request.closeAuxiliaryWindows,
                });
            }
            if (request.action === 'privacy:toggle') {
                if (isFullPrivacyLockedNow()) {
                    return await restoreNormalMode(request.authorized !== false, request.source || 'shortcut');
                }
                return await activatePrivacyMode({
                    mode: request.mode === 'privacy' ? 'privacy' : 'share-safe',
                    reason: request.source === 'shortcut' ? 'Share-Safe keyboard shortcut' : 'Share-Safe Mode activated',
                    shareSessionSource: request.source === 'shortcut' ? 'shortcut' : 'manual',
                });
            }
            if (request.action === 'privacy:restore') {
                return await restoreNormalMode(request.authorized === true, isExtensionPage ? 'extension-ui' : 'user-gesture');
            }
            if (request.action === 'privacy:shareSessionStarted') {
                if (request.mode === 'collaborative' || isCollaborativeNow()) {
                    const sessionInfo = {
                        id: typeof request.sessionId === 'string' ? request.sessionId : undefined,
                        source: typeof request.shareSessionSource === 'string' ? request.shareSessionSource : 'media-stream',
                        label: typeof request.label === 'string' ? request.label : 'Browser screen share',
                    };
                    if (isCollaborativeNow()) {
                        return await addCollaborativeSession(sessionInfo);
                    }
                    return await activateCollaborativeMode({
                        consentAccepted: request.consentAccepted === true || request.authorized === true,
                        reason: typeof request.reason === 'string' ? request.reason : 'Collaborative screen-sharing session started',
                        session: sessionInfo,
                    });
                }
                return await activatePrivacyMode({
                    mode: 'share-safe',
                    reason: typeof request.reason === 'string' ? request.reason : 'Supported screen-sharing session started',
                    shareSessionSource: typeof request.shareSessionSource === 'string' ? request.shareSessionSource : 'media-stream',
                    sessionId: typeof request.sessionId === 'string' ? request.sessionId : undefined,
                });
            }
            if (request.action === 'privacy:shareSessionEnded') {
                if (isRecordingPrivacyNow()) {
                    return await stopRecordingPrivacySession(
                        typeof request.shareSessionSource === 'string' ? request.shareSessionSource : 'media-stream',
                        typeof request.sessionId === 'string' ? request.sessionId : undefined,
                    );
                }
                return await markShareSessionEnded(
                    typeof request.shareSessionSource === 'string' ? request.shareSessionSource : 'media-stream',
                    typeof request.sessionId === 'string' ? request.sessionId : undefined,
                );
            }
            if (request.action === 'privacy:updateSettings') {
                if (!isExtensionPage) {
                    return { ok: false, status: 403, error: 'Open Private Workspace or popup to update Privacy Settings.' };
                }
                const api = privacyApi();
                const merged = { ...privacySettingsCache, ...(request.settings || {}), updatedAt: Date.now() };
                const sanitized = api?.sanitizeSettings ? api.sanitizeSettings(merged) : merged;
                await persistPrivacySettings(sanitized);
                await broadcastPrivacyState();
                return privacyStatusPayload();
            }
            if (request.action === 'privacy:clearSensitiveData') {
                return await userClearSensitiveData(typeof request.scope === 'string' ? request.scope : 'temp', sender);
            }
            return { ok: false, error: `Unknown privacy action: ${request.action}` };
        })().then(sendResponse).catch(error => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
        return true;
    }
    if (request.action === 'history:open') {
        if (sender.id !== chrome.runtime.id) {
            sendResponse({error: 'History access is not authorized.'}); return false;
        }
        chrome.tabs.create({url: chrome.runtime.getURL('history.html')})
            .then(() => sendResponse({ok: true}))
            .catch(() => sendResponse({error: 'Could not open saved history. Try again from the assistant.'}));
        return true;
    }
    if (request.action.startsWith('presentation:')) {
        if (sender.id !== chrome.runtime.id) {
            sendResponse({ok: false, error: 'Blocked untrusted extension sender: Presentation access requires the extension.'});
            return false;
        }
        if (typeof handlePresentationWorkspaceMessage === 'function') {
            return handlePresentationWorkspaceMessage(request, sendResponse);
        }
        sendResponse({ok: false, error: 'Presentation Workspace module is unavailable.'});
        return false;
    }
    if (['panel:open', 'panel:snapshot', 'panel:action', 'panel:return', 'panel:target-status'].includes(request.action)) {
        if (request.action === 'panel:snapshot' && sender.id === chrome.runtime.id) void checkWorkspaceUpdate();
        return browserAssistantDetachedMessage(request, sender, sendResponse);
    }
    if (request.action === 'journalCountdowns' && sender.id === chrome.runtime.id) {
        chrome.storage.local.get<AssistantJournalTimerData>().then(data => sendResponse(activeJournalTimers(data)))
            .catch(() => sendResponse([]));
        return true;
    }
    if (request.action === 'questionImage') {
        // Question images are fetched directly in the isolated content-script
        // context (extension/src/question-visuals.ts) under page-origin CORS
        // rules. The privileged background worker no longer relays page-controlled
        // URLs, preventing DNS rebinding / SSRF through the extension service worker.
        sendResponse({error:'Question image fetch is handled by the page context. No privileged background fetch.'});
        return false;
    }
    if (request.action === 'mcqSnippets') {
        if (isPrivacyPausedNow()) { sendResponse({ ok: false, error: 'Privacy Mode is active. Page inspection is paused.' }); return false; }
        let allowed = false;
        // Chrome's document URL may retain the route where this SPA first
        // loaded. This read-only bridge must also work after in-page navigation
        // and on review routes. Keep the exact portal origin and sender checks;
        // use the tab URL only for a top frame with no document URL.
        try {
            const topFrame = sender.frameId === undefined || sender.frameId === 0;
            const url = new URL(sender.url || (topFrame ? sender.tab?.url : ''));
            allowed = url.origin === 'https://learning.ccbp.in';
        } catch {}
        if (!sender.tab || sender.id !== chrome.runtime.id || !allowed) {sendResponse({ok:false,error:'Full snippet access is unavailable on this page/frame.'});return false;}
        chrome.scripting.executeScript({target:{tabId:sender.tab.id,frameIds:[sender.frameId || 0]},world:'MAIN',func:browserAssistantReadMcqSnippets})
            .then(results=>sendResponse(results[0]?.result || {ok:false,error:(results[0] as typeof results[0] & { error?: { message?: string } })?.error?.message || 'The snippet reader returned no result. The page may still be loading.'}))
            .catch(error=>sendResponse({ok:false,error:error.message}));
        return true;
    }
    if (request.action === 'orderingDrag') {
        if (isAutomationBlockedNow()) { sendResponse({ ok: false, error: isCollaborativeNow() ? 'Automation is disabled in Collaborative Mode.' : 'Privacy Mode is active. Automation is paused.' }); return false; }
        if (!sender.tab || sender.id !== chrome.runtime.id || !sender.url?.startsWith('https://learning.ccbp.in/')) {
            sendResponse({ ok: false }); return false;
        }
        chrome.scripting.executeScript({
            target: { tabId: sender.tab.id, frameIds: [sender.frameId || 0] }, world: 'MAIN',
            func: browserAssistantOrderingDrag, args: [request.prompt, request.options, request.from, request.to],
        }).then(results => sendResponse(results[0]?.result || { ok: false }))
            .catch(error => sendResponse({ ok: false, error: error.message }));
        return true;
    }
    if (['focusOnlineIde','inspectOnlineIde','runOnlineIde','onlineIdeStatus'].includes(request.action)) {
        if (isAutomationBlockedNow()) { sendResponse({ ok: false, error: isCollaborativeNow() ? 'Automation is disabled in Collaborative Mode.' : 'Privacy Mode is active. IDE automation is paused.' }); return false; }
        const questionPath = /^\/question\/([a-f0-9-]{36})\/?$/i;
        let questionId;
        try {
            const page = new URL(sender.tab.url || sender.url);
            const source = new URL(sender.url);
            if (page.origin === 'https://learning.ccbp.in' && source.origin === page.origin) {
                questionId = page.pathname.match(questionPath)?.[1];
            }
        } catch { /* Only a portal question tab can request its IDE. */ }
        if (!questionId || sender.id !== chrome.runtime.id || sender.frameId > 0) {
            sendResponse({ok:false,error:'Online IDE access requires the portal question tab.'});
            return false;
        }
        (async () => {
            const tabs = await chrome.tabs.query({windowId: sender.tab.windowId});
            const matches = tabs.filter(tab => {
                try {
                    const url = new URL(tab.url || tab.pendingUrl);
                    return url.origin === 'https://learning.ccbp.in' && /^\/ide\/[a-z0-9]+\/?$/i.test(url.pathname)
                        && url.searchParams.get('q_id') === questionId;
                } catch { return false; }
            });
            const ide = matches.find(tab => tab.active) || matches[0];
            if (request.action !== 'focusOnlineIde') {
                if (!ide || matches.length !== 1) return {ok:false,error:'A unique IDE tab for this question is required.'};
                const workspace = new URL(ide.url || ide.pendingUrl).pathname.split('/')[2];
                if (request.workspace !== workspace || !/^[a-z0-9]{6,24}$/i.test(workspace)
                    || request.token?.length !== 36 || !/^[a-f0-9-]{36}$/.test(request.token || '')) return {ok:false,error:'The portal submit command and IDE workspace do not match.'};
                if (request.action !== 'onlineIdeStatus' && !ide.active) {
                    return {ok:false,error:'Keep the matching IDE tab active while inspecting or updating its code.'};
                }
                const validFile = typeof request.targetFile === 'string'
                    && request.targetFile === request.targetFile.trim()
                    && !request.targetFile.includes('..')
                    && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\.js$/.test(request.targetFile);
                if (request.targetFile !== undefined && !validFile) {
                    return {ok:false,error:'A safe JavaScript filename in the current workspace is required.'};
                }
                if (request.action === 'runOnlineIde' && (!ide.active || typeof request.code !== 'string'
                    || !request.code.trim() || new TextEncoder().encode(request.code).length > 12000
                    || !validFile || typeof request.expected !== 'string'
                    || new TextEncoder().encode(request.expected).length > 12000)) {
                    return {ok:false,error:'A verified target filename and original source are required; source must be at most 12 KB.'};
                }
                const results = await chrome.scripting.executeScript({target:{tabId:ide.id,allFrames:true},world:'MAIN',
                    func:browserAssistantOnlineIde,
                    args:[request.action,workspace,questionId,request.token,request.action === 'runOnlineIde' ? request.code : null,
                        request.targetFile,request.action === 'runOnlineIde' ? request.expected : null]});
                const frameResults = results.map(entry=>entry.result).filter(Boolean);
                return frameResults.length === 1 ? frameResults[0] : {ok:false,retry:true,error:'The IDE workspace is still opening.'};
            }
            if (ide && !ide.active) await chrome.tabs.update(ide.id, {active:true});
            return {ok:true,found:Boolean(ide)};
        })().then(sendResponse).catch(error=>sendResponse({ok:false,error:error.message}));
        return true;
    }
    if (request.action === 'pasteEditorCode') {
        if (isAutomationBlockedNow()) { sendResponse({ ok: false, error: isCollaborativeNow() ? 'Automation is disabled in Collaborative Mode.' : 'Privacy Mode is active. Editor actions are paused.' }); return false; }
        let senderUrl: URL | null = null;
        try { senderUrl = new URL(sender.url || sender.tab?.url || ''); } catch { /* Invalid sender rejected below. */ }
        if (!sender.tab?.id || sender.id !== chrome.runtime.id || !senderUrl
            || !['https:', 'http:'].includes(senderUrl.protocol)
            || typeof request.code !== 'string' || !request.code || request.code.length > 100000
            || (request.targetFile !== undefined && request.targetFile !== null && (typeof request.targetFile !== 'string' || request.targetFile.length > 200 || request.targetFile.includes('..')))
            || (request.language !== undefined && request.language !== null && (typeof request.language !== 'string' || request.language.length > 40))
            || (request.workspace !== undefined && request.workspace !== null && (typeof request.workspace !== 'string' || !/^[a-z0-9]{1,32}$/i.test(request.workspace)))) {
            sendResponse({ ok: false, error: 'Invalid editor paste request.' });
            return false;
        }
        const args: [string, string | null, string | null] = [
            request.code,
            request.targetFile ?? null,
            request.language ?? null,
        ];
        const runPasteInTab = async (tabId: number): Promise<AssistantMessageResponse | null> => {
            const results = await chrome.scripting.executeScript({
                target: { tabId, allFrames: true },
                world: 'MAIN',
                func: browserAssistantPasteEditor,
                args,
            });
            const frameResults = results.map(entry => entry.result as AssistantMessageResponse | null | undefined).filter((item): item is AssistantMessageResponse => Boolean(item));
            return frameResults.find(item => item.ok) || frameResults[0] || null;
        };
        (async () => {
            const direct = await runPasteInTab(sender.tab.id);
            if (direct) return direct;
            if (senderUrl.origin === 'https://learning.ccbp.in' && typeof chrome.tabs?.query === 'function') {
                const questionId = senderUrl.pathname.match(/^\/question\/([a-f0-9-]{36})\/?$/i)?.[1];
                const tabs = await chrome.tabs.query({ windowId: sender.tab.windowId });
                const isCcbpIde = (tab: chrome.tabs.Tab) => {
                    try {
                        const url = new URL(tab.url || tab.pendingUrl || '');
                        return (url.origin === 'https://learning.ccbp.in' && /^\/ide\/[a-z0-9]+\/?$/i.test(url.pathname))
                            || (url.origin === 'https://ide.ccbp.in' && /^\/playground\/[a-z0-9]+\/?$/i.test(url.pathname));
                    } catch { return false; }
                };
                let matches = tabs.filter(tab => {
                    if (!tab.id || tab.id === sender.tab.id || !isCcbpIde(tab)) return false;
                    try {
                        const url = new URL(tab.url || tab.pendingUrl || '');
                        if (questionId && url.searchParams.get('q_id') === questionId) return true;
                        if (request.workspace && url.pathname.split('/')[2] === request.workspace) return true;
                        return false;
                    } catch { return false; }
                });
                if (!matches.length) {
                    matches = tabs.filter(tab => tab.id && tab.id !== sender.tab.id && isCcbpIde(tab));
                }
                if (matches.length === 1) {
                    const ideTab = matches[0];
                    let res = await runPasteInTab(ideTab.id);
                    if (res && !res.ok && res.needsActiveTab && typeof chrome.tabs?.update === 'function') {
                        if (typeof ideTab.windowId === 'number') {
                            await chrome.windows?.update?.(ideTab.windowId, { focused: true }).catch(() => {});
                        }
                        await chrome.tabs.update(ideTab.id, { active: true });
                        await new Promise(resolve => setTimeout(resolve, 150));
                        res = await runPasteInTab(ideTab.id);
                    }
                    return res || { ok: false, error: 'CCBP IDE editor is still loading. Switch to the IDE tab and try Paste.' };
                }
                if (matches.length > 1) {
                    return { ok: false, error: 'Multiple CCBP IDE tabs are open. Click Paste inside the target IDE tab.' };
                }
                return { ok: false, error: 'Open the IDE tab first, then click Paste.' };
            }
            return { ok: false, error: 'No active code editor was found on this page.' };
        })().then(sendResponse).catch(error => sendResponse({ ok: false, error: error.message }));
        return true;
    }
    if (request.action === 'codingEditor') {
        if (isAutomationBlockedNow()) { sendResponse({ ok: false, error: isCollaborativeNow() ? 'Automation is disabled in Collaborative Mode.' : 'Privacy Mode is active. Editor access is paused.' }); return false; }
        let protocol = '';
        try { protocol = new URL(sender.url).protocol; } catch { /* Invalid senders are rejected below. */ }
        if (!sender.tab || sender.id !== chrome.runtime.id || !['https:', 'http:'].includes(protocol)
            || !['read', 'write', 'inspect', 'inspectAny', 'readProject', 'writeProject'].includes(request.operation)
            || (request.operation.endsWith('Project') && new URL(sender.url).origin !== 'https://learning.ccbp.in')) {
            sendResponse({ ok: false, error: 'Editor access is not authorized.' });
            return false;
        }
        if (request.operation === 'inspectAny') {
            chrome.scripting.executeScript({
                target: { tabId: sender.tab.id, allFrames: true }, world: 'MAIN',
                func: browserAssistantInspectEditor, args: [''],
            }).then(results => {
                const hits = results
                    .map(entry => entry.result as AssistantMessageResponse | undefined)
                    .filter((item): item is AssistantMessageResponse => Boolean(item?.ok && item.kind && item.kind !== 'none'));
                if (hits.length === 1) sendResponse(hits[0]);
                else if (hits.length > 1) {
                    const rich = hits.filter(item => ['monaco', 'ace', 'codemirror5', 'codemirror6', 'sandpack'].includes(item.kind || ''));
                    sendResponse(rich.length === 1 ? rich[0] : { ok: false, error: 'Multiple editors were found across frames. Focus one editor before scanning.' });
                } else sendResponse({ ok: false, error: 'No readable code editor was found in any frame.' });
            }).catch(error => sendResponse({ ok: false, error: error.message }));
            return true;
        }
        const inspect = request.operation === 'inspect';
        const args: [string, string, string, string] = [request.operation, request.selector, request.expected ?? null, request.value ?? null];
        const primaryExec = inspect
            ? chrome.scripting.executeScript({
                target: { tabId: sender.tab.id, frameIds: [sender.frameId || 0] }, world: 'MAIN',
                func: browserAssistantInspectEditor,
                args: [request.selector],
            })
            : chrome.scripting.executeScript({
                target: { tabId: sender.tab.id, frameIds: [sender.frameId || 0] }, world: 'MAIN',
                func: browserAssistantEditor,
                args,
            });
        primaryExec.then(async results => {
            const primary = results[0]?.result;
            if (primary?.ok || !['read', 'write'].includes(request.operation)) {
                sendResponse(primary || { ok: false, error: 'Editor unavailable.' });
                return;
            }
            let host = '';
            try { host = new URL(sender.tab.url || sender.url).hostname.toLowerCase(); } catch {}
            const allowFrameScan = host === 'learning.ccbp.in' || host === 'ide.ccbp.in' || host.endsWith('.topin.tech') || host === 'topin.tech';
            if (!allowFrameScan || !/expected one visible code editor/i.test(primary?.error || '')) {
                sendResponse(primary || { ok: false, error: 'Editor unavailable.' });
                return;
            }
            const allResults = await chrome.scripting.executeScript({
                target: { tabId: sender.tab.id, allFrames: true }, world: 'MAIN',
                func: browserAssistantEditor,
                args,
            });
            const hits = allResults.map(entry => entry.result).filter(entry => entry?.ok);
            sendResponse(hits.length === 1 ? hits[0] : (primary || { ok: false, error: 'Editor unavailable.' }));
        }).catch(error => sendResponse({ ok: false, error: error.message }));
        return true;
    }
    if (request.action === "captureVisibleTab") {
        if (sender.id !== chrome.runtime.id || !sender.tab || !/^https?:\/\//.test(sender.url || sender.tab.url || '')) {
            sendResponse({error:'Screenshot access is not authorized.'}); return false;
        }
        if (isPrivacyPausedNow()) {
            sendResponse({error:'Privacy Mode is active. Screenshot capture is paused.'});
            return false;
        }
        const captureRevision = privacyStateCache?.revision ?? 0;
        // A tab can lose focus while capture is queued. Never capture another
        // tab/window and send that screenshot with the requesting page's URL.
        const activeTab = () => chrome.tabs.query({active:true,windowId:sender.tab.windowId});
        const isTarget = active => active.length === 1 && active[0].id === sender.tab.id
            && (!request.url || active[0].url === request.url);
        activeTab().then(active => {
            if (isPrivacyPausedNow() || (privacyStateCache?.revision ?? 0) !== captureRevision) {
                sendResponse({error:'Privacy Mode activated. Screenshot capture was cancelled.'}); return;
            }
            if (!isTarget(active)) {
                sendResponse({error:'The requesting tab is no longer active. Focus it and try Vision Scan again.'}); return;
            }
            chrome.tabs.captureVisibleTab(sender.tab.windowId, { format: "png" }, (dataUrl) => {
            if (chrome.runtime.lastError) {
                console.error("Capture failed:", chrome.runtime.lastError.message);
                sendResponse({ error: chrome.runtime.lastError.message });
            } else if (isPrivacyPausedNow() || (privacyStateCache?.revision ?? 0) !== captureRevision) {
                let origin = '';
                try { origin = new URL(sender.url || sender.tab.url || '').origin; } catch {}
                void recordInterruptedMetadata({
                    kind: 'screenshot',
                    label: 'Screenshot capture cancelled when Share-Safe / Privacy Mode activated',
                    tabId: sender.tab.id ?? null,
                    origin,
                });
                sendResponse({ error: 'Privacy Mode activated. Screenshot was discarded.' });
            } else {
                void activeTab().then(current => sendResponse((!isPrivacyPausedNow() && (privacyStateCache?.revision ?? 0) === captureRevision && isTarget(current)) ? {dataUrl}
                    : {error: isPrivacyPausedNow() ? 'Privacy Mode activated. Screenshot was discarded.' : 'The selected tab changed during capture. Try Vision Scan again.'}))
                    .catch(() => sendResponse({error:'Could not verify the active screenshot tab.'}));
            }
            });
        }).catch(()=>sendResponse({error:'Could not verify the active screenshot tab.'}));
        return true; // Keep the message channel open for async response
    }

    if (request.action === "apiRequest") {
        const allowedMethods = {'/health':['GET'],'/solve':['POST'],'/solve-vision':['POST'],
            '/ask':['POST'],
            '/history':['GET','POST','DELETE'],'/automation-history':['GET','PUT'],'/journal':['POST']};
        const method = request.method || 'POST';
        if (sender.id !== chrome.runtime.id || !allowedMethods[request.path]?.includes(method)) {
            sendResponse({ error: "Blocked API sender, path or method" });
            return false;
        }
        // History contains scans from other websites. Never return it to a
        // content script where the webpage can observe the assistant's DOM.
        const readsPrivateHistory = (request.path === '/history' && ['GET', 'DELETE'].includes(method))
            || (request.path === '/automation-history' && method === 'GET');
        if (readsPrivateHistory && sender.url !== chrome.runtime.getURL('history.html')) {
            sendResponse({error: 'Open the extension history page to view or clear saved history.'});
            return false;
        }
        const allowWhilePaused = (request.path === '/history' && method === 'DELETE'
            && sender.url === chrome.runtime.getURL('history.html'))
            || (isCollaborativeNow() && request.path === '/health' && method === 'GET');
        if (isPrivacyPausedNow() && !allowWhilePaused) {
            const isRec = isRecordingPrivacyNow();
            const code = isCollaborativeNow()
                ? 'collaborative_ai_paused'
                : (isRec ? 'recording_privacy_mode_active' : 'privacy_mode_active');
            const msg = isCollaborativeNow()
                ? 'AI processing is paused by user in Collaborative Mode.'
                : (isRec
                    ? 'Recording Privacy Mode is active. AI processing and background network requests are paused.'
                    : 'Privacy Mode is active. AI processing and background network requests are paused.');
            sendResponse({
                ok: false,
                status: 423,
                error: msg,
                data: { detail: { code, message: msg } },
            });
            return false;
        }
        const api = privacyApi();
        const sanitized = api?.redactPayloadForAi
            ? api.redactPayloadForAi(request.path, request.body, privacySettingsCache)
            : { sanitizedBody: request.body, counts: { total: 0 } };
        let body;
        try { body = sanitized.sanitizedBody === undefined ? undefined : JSON.stringify(sanitized.sanitizedBody); }
        catch { sendResponse({error:'Invalid API request body'}); return false; }
        // Chrome documents an API pulse for bounded long-running operations.
        // Keep only an active inference request alive; never run an idle timer.
        const longRequest = ['/solve','/solve-vision','/journal','/ask'].includes(request.path);
        const pws = privateWorkspaceApi();
        let originForMeta = '';
        try { originForMeta = new URL(sender.url || sender.tab?.url || '').origin; } catch {}
        const dedupeKey = longRequest && pws?.computeAiDedupeKey
            ? pws.computeAiDedupeKey(request.path, sanitized.sanitizedBody, sender.tab?.id ?? null)
            : undefined;
        if (dedupeKey && activeAiDedupeKeys.has(dedupeKey)) {
            sendResponse({
                ok: false,
                status: 409,
                error: 'An identical AI request is already running. Duplicate request prevented.',
                data: { detail: { code: 'duplicate_request_prevented', message: 'Duplicate AI request prevented.' } },
            });
            return false;
        }
        const keepAlive = longRequest && typeof chrome.runtime.getPlatformInfo === 'function'
            ? setInterval(()=>chrome.runtime.getPlatformInfo(()=>{ void chrome.runtime.lastError; }),25000) : null;
        const requestTimeoutMs = longRequest ? 360000 : 8000;
        const abortScope = createRequestAbortScope(requestTimeoutMs, request.path, sender.tab?.id, originForMeta, dedupeKey);
        const doFetch = async () => {
            if (chrome.storage?.local?.get && !privacyLoadedDone) await ensurePrivacyLoaded();
            if ((isPrivacyPausedNow() && !allowWhilePaused) || abortScope.isAborted() || (!allowWhilePaused && abortScope.pauseEpoch !== aiPauseEpoch)) {
                throw new DOMException('Privacy Mode activated', 'AbortError');
            }
            if (longRequest && pws?.containsPrivateDataLeak && chrome.storage?.local?.get) {
                const [notes, tokenSaved] = await Promise.all([
                    loadPrivateNotes(),
                    chrome.storage.local.get(['assistantBackendToken', 'assistantAgenticToken']).catch(() => ({} as Record<string, unknown>)),
                ]);
                const tok = tokenSaved as Record<string, unknown>;
                const leak = pws.containsPrivateDataLeak(
                    sanitized.sanitizedBody,
                    notes,
                    [String(tok.assistantBackendToken || ''), String(tok.assistantAgenticToken || '')],
                );
                if (leak.leaked) {
                    throw new Error(leak.reason);
                }
            }
            const connection = await backendConnection();
            const send = () => fetch(`${connection.url}${request.path}`, {
                signal: abortScope.signal, method,
                headers: {
                    "Content-Type": "application/json",
                    ...(isCollaborativeNow() ? { "X-Assistant-Mode": "collaborative" } : {}),
                    ...(connection.token ? {Authorization: `Bearer ${connection.token}`} : {}),
                },
                body,
                // A redirect must never move a private request to another server.
                redirect: 'error',
            });
            try {
                return await send();
            } catch (firstError) {
                if (abortScope.isTimedOut() || abortScope.isAborted() || firstError?.name === 'AbortError' || firstError?.name === 'TimeoutError'
                    || (isPrivacyPausedNow() && !allowWhilePaused) || (!allowWhilePaused && abortScope.pauseEpoch !== aiPauseEpoch)) {
                    throw firstError;
                }
                await new Promise(resolve => setTimeout(resolve, 600));
                if (abortScope.isAborted() || (isPrivacyPausedNow() && !allowWhilePaused) || (!allowWhilePaused && abortScope.pauseEpoch !== aiPauseEpoch)) {
                    throw new DOMException('Privacy Mode activated', 'AbortError');
                }
                return send();
            }
        };
        doFetch()
            .then(async (response) => {
                if ((isPrivacyPausedNow() && !allowWhilePaused) || abortScope.isAborted() || (!allowWhilePaused && abortScope.pauseEpoch !== aiPauseEpoch)) {
                    sendResponse({ ok: false, status: 499, error: 'Request cancelled because Privacy Mode is active.' });
                    return;
                }
                const text = await response.text();
                let data;
                try { data = text ? JSON.parse(text) : {}; }
                catch { data = { detail: text || "Unexpected server response" }; }
                sendResponse({ ok: response.ok, status: response.status, data });
            })
            .catch(error => sendResponse({ error: abortScope.isTimedOut() || error?.name === 'TimeoutError' ? 'Backend request timed out.'
                : abortScope.isAborted() || error?.name === 'AbortError' ? 'Request cancelled because Privacy Mode is active.'
                : /Blocked outbound payload|backend URL|Backend connection|loopback URL/.test(error.message) ? error.message
                : 'Backend is offline. Check the configured server.' }))
            .finally(()=>{abortScope.dispose(); if(keepAlive !== null)clearInterval(keepAlive);});
        return true;
    }

    if (request.action.startsWith('agent:')) {
        if (sender.id !== chrome.runtime.id) {
            sendResponse({error: 'Blocked Agentic sender'});
            return false;
        }
        if (request.action === 'agent:status') {
            (async () => {
                const enabled = await isAgenticEnabled();
                const saved = chrome.storage?.local ? await chrome.storage.local.get('assistantAgenticOrigins') : {};
                const origins = Array.isArray(saved?.assistantAgenticOrigins) ? saved.assistantAgenticOrigins : [];
                return {ok: true, enabled, origins};
            })().then(sendResponse).catch(error => sendResponse({error: error.message}));
            return true;
        }
        if (request.action === 'agent:bootstrap') {
            (async () => {
                if (isPrivacyPausedNow()) return {ok: false, enabled: false, error: 'Privacy Mode is active.'};
                if (!sender.tab?.id || !/^https?:\/\//.test(sender.url || sender.tab.url || '')) {
                    return {ok: false, enabled: false, error: 'Agentic bootstrap requires a web tab.'};
                }
                if (!(await isAgenticEnabled())) return {ok: true, enabled: false};
                await chrome.scripting?.executeScript({
                    target: {tabId: sender.tab.id, frameIds: [sender.frameId || 0]},
                    files: ['agentic-policy.js', 'agentic-extractor.js', 'agentic-executor.js', 'agentic-monitor.js'],
                });
                return {ok: true, enabled: true};
            })().then(sendResponse).catch(error => sendResponse({ok: false, error: error.message}));
            return true;
        }
        if (request.action === 'agent:api') {
            const allowedAgentRoutes: Record<string, string[]> = {
                '/agent/status': ['GET'], '/agent/plan': ['POST'], '/agent/tasks': ['GET', 'POST'],
                '/agent/origins': ['GET', 'POST'], '/agent/origins/revoke': ['POST'],
                '/agent/sessions/heartbeat': ['POST'], '/agent/memory/experiences': ['GET'],
                '/agent/memory/omnimind/health': ['GET'], '/agent/memory/omnimind/tasks': ['GET'],
            };
            const path = typeof request.path === 'string' ? request.path : '';
            const method = request.method || 'POST';
            const taskMatch = /^\/agent\/tasks\/[a-zA-Z0-9_-]{1,64}(?:\/(approve|cancel|pause|resume|step|recover|report|omnimind-save|omnimind-checkpoint))?$/.test(path);
            const sessionDeleteMatch = /^\/agent\/sessions\/[a-zA-Z0-9_-]{4,64}$/.test(path) && method === 'DELETE';
            const memoryDeleteMatch = /^\/agent\/memory\/experiences\/[a-zA-Z0-9_-]{4,64}$/.test(path) && method === 'DELETE';
            const routeAllowed = allowedAgentRoutes[path]?.includes(method) || sessionDeleteMatch || memoryDeleteMatch
                || (taskMatch && (method === 'GET' || (method === 'POST' && /\/(approve|cancel|pause|resume|step|recover|omnimind-save|omnimind-checkpoint)$/.test(path))));
            if (!routeAllowed) {
                sendResponse({error: 'Blocked Agentic API path or method'});
                return false;
            }
            const isAgentCancelRoute = (/^\/agent\/tasks\/[a-zA-Z0-9_-]{1,64}\/cancel$/.test(path) && method === 'POST') || sessionDeleteMatch;
            if ((isFullPrivacyLockedNow() || isAutomationBlockedNow()) && !isAgentCancelRoute) {
                sendResponse({ok: false, status: 423, error: isCollaborativeNow() ? 'Automation is disabled in Collaborative Mode.' : 'Privacy Mode is active. Agentic processing is paused.'});
                return false;
            }
            (async () => {
                if (!(await isAgenticEnabled())) return {ok: false, status: 403, error: 'Agentic mode is disabled.'};
                const extBase = typeof chrome.runtime.getURL === 'function' ? chrome.runtime.getURL('') : '';
                const isTrustedPopup = !sender.tab?.id && Boolean(extBase && sender.url && sender.url.startsWith(extBase));
                const pageUrl = sender.url || sender.tab?.url || '';
                let pageOrigin = '';
                try { pageOrigin = new URL(pageUrl).origin; } catch { /* Reject below. */ }
                const saved = chrome.storage?.local ? await chrome.storage.local.get('assistantAgenticOrigins') : {};
                const allowedOrigins = Array.isArray(saved?.assistantAgenticOrigins) ? saved.assistantAgenticOrigins : [];
                const readOnlyStatus = path === '/agent/status' && method === 'GET';
                const isOriginRoute = (path === '/agent/origins' && (method === 'GET' || method === 'POST'))
                    || (path === '/agent/origins/revoke' && method === 'POST');
                const requestedOriginRaw = (request.body && typeof request.body === 'object' && typeof (request.body as {origin?: unknown}).origin === 'string')
                    ? (request.body as {origin: string}).origin.trim() : '';
                let requestedOrigin = '';
                if (requestedOriginRaw) {
                    try {
                        const parsed = new URL(requestedOriginRaw);
                        if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password) {
                            requestedOrigin = parsed.origin;
                        }
                    } catch { /* Leave empty; reject below. */ }
                }
                if (isTrustedPopup) {
                    if (!readOnlyStatus && !isOriginRoute) {
                        return {ok: false, status: 403, error: 'Popup access is limited to Agentic status and authorized origins.'};
                    }
                    if (method === 'POST' && !requestedOrigin) {
                        return {ok: false, status: 422, error: 'A valid http(s) origin is required.'};
                    }
                } else {
                    if (!sender.tab?.id || !pageOrigin) {
                        return {ok: false, status: 403, error: 'Agentic access requires this page to be authorized.'};
                    }
                    if (isOriginRoute) {
                        if (method === 'POST' && (!requestedOrigin || requestedOrigin !== pageOrigin)) {
                            return {ok: false, status: 403, error: 'A tab can only authorize or revoke its own origin.'};
                        }
                    } else if (!readOnlyStatus && !allowedOrigins.includes(pageOrigin)) {
                        return {ok: false, status: 403, error: 'Agentic access requires this page to be authorized.'};
                    }
                }
                const {url, token} = await agenticConnection();
                if (!token) return {ok: false, status: 401, error: 'Agentic API token is required in popup settings.'};
                const api = privacyApi();
                const redactedAgent = api?.redactPayloadForAi
                    ? api.redactPayloadForAi(path, request.body, privacySettingsCache)
                    : { sanitizedBody: request.body };
                let body: string | undefined;
                try { body = redactedAgent.sanitizedBody === undefined ? undefined : JSON.stringify(redactedAgent.sanitizedBody); }
                catch { return {error: 'Invalid Agentic request body'}; }
                const agentAbort = createRequestAbortScope(60000, path, sender.tab?.id);
                let response: Response;
                try {
                    response = await fetch(`${url}${path}`, {
                        signal: agentAbort.signal, method,
                        headers: {'Content-Type': 'application/json', Authorization: `Bearer ${token}`},
                        body, redirect: 'error',
                    });
                } finally {
                    agentAbort.dispose();
                }
                if (isPrivacyPausedNow() && !isAgentCancelRoute) {
                    return {ok: false, status: 499, error: 'Agentic request cancelled because Privacy Mode is active.'};
                }
                const text = await response.text();
                let data;
                try { data = text ? JSON.parse(text) : {}; }
                catch { data = {detail: text || 'Unexpected Agentic server response'}; }
                // Prevent a content-script tab from enumerating other websites authorized on the backend.
                if (response.ok && path === '/agent/origins' && method === 'GET' && !isTrustedPopup && data && Array.isArray(data.items)) {
                    const scopedItems = data.items.filter((item: {origin?: unknown}) => item?.origin === pageOrigin);
                    data = {...data, items: scopedItems, count: scopedItems.length};
                }
                return {ok: response.ok, status: response.status, data};
            })().then(sendResponse).catch(error => sendResponse({
                error: error.name === 'TimeoutError' ? 'Agentic request timed out.'
                    : error.name === 'AbortError' ? 'Agentic request cancelled because Privacy Mode is active.'
                    : /backend URL|Backend connection|loopback URL/.test(error.message) ? error.message
                    : 'Agentic backend is unavailable.',
            }));
            return true;
        }
    }

    // Unknown action — respond immediately so the sender doesn't hang
    sendResponse({ error: `Unknown action: ${request.action}` });
    return false;
});
