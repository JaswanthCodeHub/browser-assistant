// Browser Assistant Content Script v3.0 — High Accuracy Edition

function mountJournalCountdown(signal: AbortSignal) {
    const storage = chrome.storage.local;
    const badge = document.createElement('div');
    badge.id = 'assistant-journal-countdown-badge';
    const clock = document.createElement('span');
    clock.setAttribute('role', 'timer');
    badge.attachShadow({mode: 'closed'}).append(clock);
    let timers: AssistantJournalTimer[] = [];
    let tick: number | undefined;
    let revision = 0;

    function getCountdownLabel() {
        const now = Date.now();
        const path = location.pathname.replace(/\/$/, '');
        const host = String(location.hostname || (location.origin || '').replace(/^https?:\/\//i, '').split(/[/:]/)[0]).toLowerCase();
        const aurora = host === 'sidus.net' || host.endsWith('.sidus.net')
            || host === 'admissions.aurora.edu.in' || host.endsWith('.aurora.edu.in')
            || host.includes('topin.tech');
        const visible = timers.filter(timer => timer.deadline > now
            && (!aurora || (path.startsWith('/modules/reflective-journal/') && timer.path !== path)));
        if (!visible.length) return '';
        const times = visible.map(timer => {
            const seconds = Math.ceil((timer.deadline - now) / 1000);
            return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
        });
        return `${times.length === 1 ? 'Journal time left' : 'Journal times left'} ≈ ${times.join(' · ')}`;
    }

    function renderCountdown() {
        window.clearTimeout(tick);
        if (signal.aborted) return;
        const label = getCountdownLabel();
        if (!label) badge.remove();
        else {
            clock.textContent = label;
            if (!badge.isConnected) document.body.appendChild(badge);
        }
        if (label && !document.hidden) tick = window.setTimeout(renderCountdown, 1000);
    }

    async function refreshCountdown() {
        const request = ++revision;
        try {
            const next = await chrome.runtime.sendMessage<AssistantMessage, AssistantJournalTimer[]>({action: 'journalCountdowns'});
            if (request !== revision || signal.aborted) return;
            timers = Array.isArray(next) ? next : [];
            renderCountdown();
        } catch { /* Reloading the extension can invalidate the old tab context. */ }
    }

    const onStorageChange = (changes: Record<string, chrome.storage.StorageChange>) => {
        if (Object.keys(changes).some(key => key.startsWith('assistantJournalTimer') || key.startsWith('assistantJournalConfirmed:'))) {
            void refreshCountdown();
        }
    };
    storage.onChanged.addListener(onStorageChange);
    document.addEventListener('visibilitychange', renderCountdown, {signal});
    signal.addEventListener('abort', () => {
        window.clearTimeout(tick);
        storage.onChanged.removeListener(onStorageChange);
        badge.remove();
    }, {once: true});
    void refreshCountdown();
    return {badge, getCountdownLabel};
}

(function () {
    // Abort on pages without a body (about:blank, PDFs, XML docs, etc.)
    if (!document.body || document.getElementById('assistant-root')) return;
    const extensionVersion = chrome.runtime.getManifest().version;

    const lifecycle = new AbortController();
    const pendingTimeouts = new Set<number>();
    const scheduleTimeout = window.setTimeout.bind(window);
    let disposed = false;
    const setTimeout = (fn, delay) => {
        if (disposed) return 0;
        const id = scheduleTimeout(() => {pendingTimeouts.delete(id); if (!disposed) fn();},delay);
        pendingTimeouts.add(id);
        return id;
    };
    const navigationCleanup = [];

    console.log("Browser Assistant v" + extensionVersion + " loaded.");

    const SERVER = 'http://localhost:8000';

    const root = document.createElement('div');
    root.id = 'assistant-root';
    root.dataset.build = extensionVersion;
    root.classList.add('assistant-panel-initializing');
    document.body.appendChild(root);
    const journalCountdown = ['http:', 'https:'].includes(location.protocol)
        ? mountJournalCountdown(lifecycle.signal) : null;
    const journalCountdownBadge = journalCountdown?.badge;
    journalCountdownBadge?.classList.add('assistant-panel-initializing');

    // ── Move panel ───────────────────────────────────────────────────────────
    // Drag the header to put the panel anywhere on the current page. The saved
    // location is restored after a refresh on that site.
    const POSITION_KEY = 'browserAssistantPosition';
    let dragState: { dragging: boolean; moved: boolean; collapsedBadge?: boolean; startX: number; startY: number; origX: number; origY: number } = { dragging: false, moved: false, startX: 0, startY: 0, origX: 0, origY: 0 };
    let suppressNextClick = false;

    function clampPanelPosition(x, y) {
        return {
            x: Math.max(4, Math.min(window.innerWidth - root.offsetWidth - 4, x)),
            y: Math.max(4, Math.min(window.innerHeight - root.offsetHeight - 4, y)),
        };
    }

    function setPanelPosition(x, y) {
        const position = clampPanelPosition(x, y);
        root.style.right = 'auto';
        root.style.bottom = 'auto';
        root.style.left = `${position.x}px`;
        root.style.top = `${position.y}px`;
        return position;
    }

    function restorePanelPosition() {
        try {
            const saved = JSON.parse(localStorage.getItem(POSITION_KEY));
            if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
                requestAnimationFrame(() => setPanelPosition(saved.x, saved.y));
            }
        } catch { /* Position persistence is optional. */ }
    }

    function initDrag() {
        root.addEventListener('pointerdown', (event) => {
            // The expanded panel moves by its header; the collapsed round badge
            // itself is also draggable.
            const isHeader = (event.target as Element).closest('.assistant-header');
            const isCollapsedBadge = (event.target as Element).closest('.assistant-tab.collapsed');
            if ((!isHeader && !isCollapsedBadge) || ((event.target as Element).closest('button') && !isCollapsedBadge)) return;
            const rect = root.getBoundingClientRect();
            dragState = {
                dragging: true,
                moved: false,
                collapsedBadge: Boolean(isCollapsedBadge),
                startX: event.clientX,
                startY: event.clientY,
                origX: rect.left,
                origY: rect.top,
            };
            root.setPointerCapture?.(event.pointerId);
            root.classList.add('assistant-dragging');
            event.preventDefault();
        });

        root.addEventListener('pointermove', (event) => {
            if (!dragState.dragging) return;
            if (Math.abs(event.clientX - dragState.startX) > 4 || Math.abs(event.clientY - dragState.startY) > 4) {
                dragState.moved = true;
            }
            setPanelPosition(
                dragState.origX + event.clientX - dragState.startX,
                dragState.origY + event.clientY - dragState.startY,
            );
        });

        const stopDragging = (event: PointerEvent) => {
            if (!dragState.dragging) return;
            suppressNextClick = dragState.moved;
            dragState.dragging = false;
            root.classList.remove('assistant-dragging');
            try {
                const rect = root.getBoundingClientRect();
                localStorage.setItem(POSITION_KEY, JSON.stringify({ x: rect.left, y: rect.top }));
            } catch { /* Position persistence is optional. */ }
            // Some browsers do not emit a click after a pointer drag. Clear the
            // guard shortly afterwards so the user's next deliberate click on
            // the badge always opens the panel.
            if (suppressNextClick) {
                setTimeout(() => { suppressNextClick = false; }, 250);
            }
            // Pointer capture retargets the eventual click to the root, so a
            // stationary badge press must open here rather than lose its click.
            if (event.type === 'pointerup' && !dragState.moved && dragState.collapsedBadge) {
                if (typeof lastResultSummary !== 'undefined') lastResultSummary = '';
                openPanel();
            }
            scheduleSurfaceTones();
        };
        root.addEventListener('pointerup', stopDragging);
        root.addEventListener('pointercancel', stopDragging);
        root.addEventListener('click', (event) => {
            if (!isTrustedPanelGesture(event)) {
                event.preventDefault();
                event.stopImmediatePropagation();
                return;
            }
            if (!suppressNextClick) return;
            suppressNextClick = false;
            event.preventDefault();
            event.stopImmediatePropagation();
        }, true);
        window.addEventListener('resize', () => {
            const rect = root.getBoundingClientRect();
            if (root.style.left && root.offsetWidth) setPanelPosition(rect.left, rect.top);
        }, {signal:lifecycle.signal});
    }

    initDrag();
    restorePanelPosition();

    // ── Backdrop tone ────────────────────────────────────────────────────────
    // Surfaces are transparent, so the ink follows whatever sits behind them:
    // dark text on light pages, light text on dark pages.
    function parseLuminance(color: string) {
        const match = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)/.exec(color);
        if (!match) return null;
        let alpha = match[4] === undefined ? 1 : parseFloat(match[4]);
        if (match[4]?.endsWith('%')) alpha /= 100;
        if (alpha < 0.4) return null;
        const channel = (value: string) => {
            const v = Number(value) / 255;
            return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * channel(match[1]) + 0.7152 * channel(match[2]) + 0.0722 * channel(match[3]);
    }

    function backdropLuminance(x: number, y: number) {
        const stack = document.elementsFromPoint(x, y).filter(element =>
            !element.closest?.('#assistant-root, #assistant-journal, #assistant-journal-countdown-badge, #assistant-automation-notice'));
        for (const element of stack) {
            let node: Element | null = element;
            while (node) {
                const style = getComputedStyle(node);
                const luminance = parseLuminance(style.backgroundColor);
                if (luminance !== null) return luminance;
                // Photographic or painted backgrounds cannot be sampled safely.
                if (style.backgroundImage && style.backgroundImage !== 'none') return null;
                if (node === document.body || node === document.documentElement) break;
                node = node.parentElement;
            }
        }
        return null;
    }

    function applySurfaceTone(element: HTMLElement) {
        const rect = element.getBoundingClientRect();
        if (rect.width < 24 || rect.height < 24) return;
        const samples: number[] = [];
        for (const fx of [0.25, 0.5, 0.75]) {
            for (const fy of [0.25, 0.5, 0.75]) {
                const luminance = backdropLuminance(rect.left + rect.width * fx, rect.top + rect.height * fy);
                if (luminance !== null) samples.push(luminance);
            }
        }
        // Without a readable backdrop assume a light page, the common case here.
        const luminance = samples.length ? samples.reduce((sum, value) => sum + value, 0) / samples.length : 1;
        element.dataset.tone = luminance < 0.18 ? 'dark' : 'light';
    }

    let toneTimer: number | undefined;
    function scheduleSurfaceTones() {
        if (toneTimer !== undefined) return;
        // Coalesce scroll bursts, then measure once the page settles.
        toneTimer = window.setTimeout(() => {
            toneTimer = undefined;
            document.querySelectorAll<HTMLElement>('#assistant-root, #assistant-journal, #assistant-journal-countdown-badge')
                .forEach(applySurfaceTone);
        }, 120);
    }

    window.addEventListener('scroll', scheduleSurfaceTones, {capture: true, passive: true, signal: lifecycle.signal});
    window.addEventListener('resize', scheduleSurfaceTones, {signal: lifecycle.signal});
    scheduleSurfaceTones();

    const panelResizeObserver = new ResizeObserver(() => {
        if (!root.style.left || !root.offsetWidth || dragState.dragging) return;
        const { left, top } = root.getBoundingClientRect();
        const { x, y } = clampPanelPosition(left, top);
        if (left !== x || top !== y) setPanelPosition(left, top);
    });
    panelResizeObserver.observe(root);
    lifecycle.signal.addEventListener('abort', () => panelResizeObserver.disconnect(), { once: true });

    let isCollapsed = true;
    // Scan type and visible tab are intentionally separate. Switching away
    // from QA Control must never stop an authorized automation run.
    let selectedMode = 'auto'; // 'auto', 'mcq', 'aptitude', 'code'
    let selectedTab = 'auto'; // 'auto', 'mcq', 'aptitude', 'code', 'qa'
    let isMinimalMode = false;
    let lastResultSummary = "";
    let isHidden = false;
    let serverOnline = null; // null = unknown, true/false = checked
    let backendVersion = '';
    let isScanning = false;
    let extensionAlive = true; // false after extension reload invalidates context
    let lastFocusedEditor: HTMLElement | null = null;

    // ── Privacy Mode & Share-Safe state sync (event-driven, zero polling) ────
    const privacyApi = () => (typeof window !== 'undefined' ? window.BrowserAssistantPrivacy : undefined);
    let privacyState: any = privacyApi()?.defaultState?.() || {
        phase: 'NORMAL', mode: 'normal', aiPaused: false, shareSafeActive: false,
        shareSessionActive: false, shareSessionSource: '', activeSessionId: '',
        activationReason: '', revision: 0, activatedAt: null, lastClearedAt: null,
        lastClearedItems: [], interruptedTasksCount: 0, interruptedTaskSummary: '',
        awaitingRestoreAfterShare: false, lastError: '', updatedAt: 0, transitions: [],
    };
    let privacySettings: any = privacyApi()?.defaultSettings?.() || {
        shortcut: 'Alt+Shift+P', closeSidebarOnPrivacy: true, clearTempDataOnPrivacy: true,
        autoPauseOnPresentationStart: false, redactApiKeys: true, redactPasswords: true,
        redactEmails: true, redactPhones: true, redactSensitiveScreenRegions: true, updatedAt: 0,
    };
    let privacyTaskGeneration = 0;

    function isFullPrivacyLocked(): boolean {
        const api = privacyApi();
        if (api?.isFullPrivacyLocked) return api.isFullPrivacyLocked(privacyState);
        return Boolean(privacyState?.phase && privacyState.phase !== 'NORMAL' && privacyState.phase !== 'COLLABORATIVE_ACTIVE');
    }

    function isCollaborativeMode(): boolean {
        const api = privacyApi();
        if (api?.isCollaborative) return api.isCollaborative(privacyState);
        return privacyState?.phase === 'COLLABORATIVE_ACTIVE' || privacyState?.mode === 'collaborative' || privacyState?.collaborativeActive === true;
    }

    function isPrivacyPaused(): boolean {
        const api = privacyApi();
        if (api?.isPaused) return api.isPaused(privacyState);
        if (privacyState?.phase === 'COLLABORATIVE_ACTIVE') return privacyState?.aiPaused === true;
        return Boolean(privacyState?.aiPaused || (privacyState?.phase && privacyState.phase !== 'NORMAL'));
    }

    function syncCollaborativeDisclosure() {
        const existing = document.getElementById('assistant-collaborative-disclosure');
        const show = isCollaborativeMode() && privacyState?.disclosureVisible !== false;
        if (!show) {
            existing?.remove();
            return;
        }
        const el = existing || document.createElement('div');
        el.id = 'assistant-collaborative-disclosure';
        el.setAttribute('role', 'status');
        el.setAttribute('aria-live', 'polite');
        const aiText = privacyState?.aiPaused ? 'AI Paused' : 'AI Running';
        const autoText = privacyState?.automationEnabled === false ? 'Automation Disabled' : 'Automation Enabled';
        const shareText = privacyState?.shareSessionActive ? 'Screen Sharing Active' : 'Disclosure Active';
        el.textContent = `Browser Assistant · Collaborative Mode · ${aiText} · ${autoText} · ${shareText}`;
        if (!el.isConnected && document.body) document.body.appendChild(el);
    }

    function stopRunningAutomationOnly(): number {
        let stopped = 0;
        if (typeof automation !== 'undefined' && automation.running) {
            stopAutomation('COLLAB_AUTO_STOPPED');
            stopped++;
        }
        if (window.BrowserAssistantJournal?.getState?.()?.running) {
            window.BrowserAssistantJournal.stop?.();
            stopped++;
        }
        if (window.BrowserAssistantAgenticMonitor?.enforcePrivacyPause) {
            window.BrowserAssistantAgenticMonitor.enforcePrivacyPause();
            stopped++;
        }
        return stopped;
    }

    async function redactScreenshotForPrivacy(dataUrl: string): Promise<string> {
        const api = privacyApi();
        if (!dataUrl || !api?.collectSensitiveFieldRects || !api?.redactScreenshotDataUrl) return dataUrl;
        if (privacySettings?.redactSensitiveScreenRegions === false) return dataUrl;
        try {
            const rects = api.collectSensitiveFieldRects(document, window);
            if (!rects.length) return dataUrl;
            return await api.redactScreenshotDataUrl(dataUrl, rects);
        } catch {
            return dataUrl;
        }
    }

    function clearTabSensitiveData(includeSiteSession = true): string[] {
        const cleared: string[] = [];
        try {
            if (typeof askConversation !== 'undefined') askConversation = [];
            if (typeof askRememberedContext !== 'undefined') askRememberedContext = null;
            if (typeof lastGeneratedCode !== 'undefined') lastGeneratedCode = null;
            if (typeof backendSolutionsByKey !== 'undefined') backendSolutionsByKey = {};
            if (typeof rememberedBackendStore !== 'undefined') {
                rememberedBackendStore = { latest: null, selectedKey: '', byKey: {}, byWorkspace: {}, byQuestionId: {} };
            }
            if (typeof scratchpadText !== 'undefined') scratchpadText = '';
            if (typeof customQuestionText !== 'undefined') customQuestionText = '';
            cleared.push('tab:memory');
        } catch { /* Safe during partial VM execution. */ }
        if (includeSiteSession && typeof sessionStorage !== 'undefined') {
            const keys = privacyApi()?.TEMP_SENSITIVE_SITE_SESSION_KEYS || [
                'browserAssistantCodingBatch',
                'browserAssistantResumeAuthorizedQa',
                'browserAssistantDirectRun',
                'assistantPendingJournal',
                'browserAssistantReopenAfterUpdate',
            ];
            for (const key of keys) {
                try {
                    if (sessionStorage.getItem(key) !== null) {
                        sessionStorage.removeItem(key);
                        cleared.push(`session:${key}`);
                    }
                } catch { /* Site storage may be blocked. */ }
            }
        }
        if (typeof updateAskMemoryBadge === 'function') updateAskMemoryBadge();
        return cleared;
    }

    function applyPrivacyEnforcement(nextState: any, options?: { closeSidebar?: boolean; clearTempData?: boolean }): number {
        const api = privacyApi();
        privacyState = api?.sanitizeState ? api.sanitizeState(nextState) : nextState;
        syncCollaborativeDisclosure();
        if (isCollaborativeMode()) {
            // Collaborative Mode NEVER inherits Privacy Mode shutdown, temp-data wipe, or sidebar close.
            if (privacyState?.automationEnabled === false) stopRunningAutomationOnly();
            if (!isCollapsed && !isHidden) render();
            return 0;
        }
        const paused = isFullPrivacyLocked() || isPrivacyPaused();
        let cancelledTasks = 0;
        if (!paused) {
            if (!isCollapsed && !isHidden) render();
            return 0;
        }
        privacyTaskGeneration += 1;
        if (typeof codingScanRevision !== 'undefined') codingScanRevision += 1;
        if (isScanning) { isScanning = false; cancelledTasks += 1; }
        if (typeof automation !== 'undefined' && automation.running) {
            stopAutomation('PRIVACY_PAUSED');
            cancelledTasks += 1;
        }
        if (typeof directRun !== 'undefined' && directRun) {
            try { sessionStorage.removeItem(directRunKey); } catch {}
            directRun = null;
            cancelledTasks += 1;
        }
        if (window.BrowserAssistantJournal) {
            const jState = window.BrowserAssistantJournal.getState?.();
            if (jState?.running) cancelledTasks += 1;
            window.BrowserAssistantJournal.stop?.();
            window.BrowserAssistantJournal.detach?.();
        }
        if (window.BrowserAssistantAgenticMonitor) {
            const snap = window.BrowserAssistantAgenticMonitor.getSnapshot?.();
            if (snap?.mounted && snap.state && !['IDLE', 'COMPLETED', 'CANCELLED', 'FAILED'].includes(snap.state)) {
                cancelledTasks += 1;
            }
            if (window.BrowserAssistantAgenticMonitor.enforcePrivacyPause) {
                window.BrowserAssistantAgenticMonitor.enforcePrivacyPause();
            } else {
                window.BrowserAssistantAgenticMonitor.unmount?.();
            }
        }
        if (options?.clearTempData !== false && privacySettings?.clearTempDataOnPrivacy !== false) {
            clearTabSensitiveData(true);
        }
        if (typeof noticeTimer !== 'undefined') window.clearTimeout(noticeTimer);
        document.getElementById('assistant-automation-notice')?.remove();
        const journalEl = document.getElementById('assistant-journal');
        if (journalEl) journalEl.style.display = 'none';
        if (journalCountdownBadge) journalCountdownBadge.style.display = 'none';
        if (options?.closeSidebar !== false && privacySettings?.closeSidebarOnPrivacy !== false) {
            closePanel();
        } else if (!isCollapsed && !isHidden) {
            render();
        }
        return cancelledTasks;
    }

    function renderPrivacyLockedPanel() {
        const api = privacyApi();
        const label = api?.formatPrivacyStatusLabel
            ? api.formatPrivacyStatusLabel(privacyState)
            : (privacyState?.recordingPrivacyActive ? 'Recording Privacy Mode' : (privacyState?.shareSafeActive ? 'Share-Safe Mode' : 'Privacy Mode'));
        const isRecording = Boolean(privacyState?.recordingPrivacyActive || privacyState?.mode === 'recording');
        const isShareSafe = !isRecording && Boolean(privacyState?.shareSafeActive || privacyState?.mode === 'share-safe');
        const sessionText = isRecording
            ? (privacyState?.recordingSessionActive
                ? 'Recording Privacy active · External recorders require manual activation'
                : 'Recording stopped · Confirm Restore Assistant in the popup to reconnect')
            : privacyState?.shareSessionActive
                ? `Active session: ${privacyState.shareSessionSource === 'presentation-workspace' ? 'Presentation Workspace' : 'Browser screen share'}`
                : privacyState?.awaitingRestoreAfterShare
                    ? 'Sharing ended · Waiting for your authorization to restore'
                    : 'Manual lock · External sharing apps require manual toggle';
        const interruptedText = privacyState?.interruptedTaskSummary
            ? escapeHtml(privacyState.interruptedTaskSummary)
            : 'All AI requests, captures, and automation are paused.';
        root.innerHTML = `
            <div class="assistant-tab assistant-privacy-locked" id="assistant-panel" role="dialog" aria-label="${escapeHtml(label)}">
                <div class="assistant-header">
                    <div class="assistant-title-row">
                        <span class="assistant-mark" aria-hidden="true">${isRecording ? 'RC' : (isShareSafe ? 'SH' : 'PR')}</span>
                        <h3 class="assistant-title">${escapeHtml(label)}</h3>
                    </div>
                    <div class="assistant-header-actions">
                        <button class="assistant-close" id="assistant-close-btn" type="button" aria-label="Close Browser Assistant" title="Close">&times;</button>
                    </div>
                </div>
                <div class="assistant-privacy-body">
                    <div class="assistant-privacy-pill ${isRecording ? 'recording' : (isShareSafe ? 'share-safe' : 'privacy')}" role="status">
                        <span class="assistant-privacy-dot" aria-hidden="true"></span>
                        <strong>AI Processing Paused</strong>
                    </div>
                    <p class="assistant-privacy-desc">${escapeHtml(sessionText)}</p>
                    <p class="assistant-privacy-meta">${interruptedText}</p>
                    <div class="assistant-privacy-actions">
                        <button type="button" class="assistant-btn assistant-privacy-restore-btn" id="assistant-privacy-restore-btn">Restore Assistant</button>
                        <button type="button" class="assistant-btn secondary" id="assistant-privacy-clear-btn">Clear Temp Data</button>
                    </div>
                    <p class="assistant-privacy-note">No sensitive screen content is sent to AI providers while paused. Open the toolbar popup for Privacy Settings.</p>
                </div>
            </div>
        `;
        document.getElementById('assistant-close-btn').onclick = closePanel;
        document.getElementById('assistant-privacy-restore-btn')?.addEventListener('click', (event) => {
            if (!isTrustedPanelGesture(event)) return;
            void chrome.runtime.sendMessage({ action: 'privacy:restore', authorized: true }).then(res => {
                if (res?.ok && res.state) {
                    privacyState = res.state;
                    if (!isPrivacyPaused() && journalCountdownBadge) journalCountdownBadge.style.display = '';
                    render();
                }
            }).catch(() => {});
        });
        document.getElementById('assistant-privacy-clear-btn')?.addEventListener('click', (event) => {
            if (!isTrustedPanelGesture(event)) return;
            clearTabSensitiveData(true);
            void chrome.runtime.sendMessage({ action: 'privacy:clearSensitiveData', scope: 'temp' }).catch(() => {});
            showAutomationNotice('Temporary sensitive data cleared. Preferences preserved.');
        });
    }

    try {
        const api = privacyApi();
        const stateKey = api?.STATE_KEY || 'assistantPrivacyState';
        const settingsKey = api?.SETTINGS_KEY || 'assistantPrivacySettings';
        void chrome.storage?.local?.get?.([stateKey, settingsKey]).then(saved => {
            if (saved?.[settingsKey]) {
                privacySettings = api?.sanitizeSettings ? api.sanitizeSettings(saved[settingsKey]) : privacySettings;
            }
            if (saved?.[stateKey]) {
                const loaded = api?.sanitizeState ? api.sanitizeState(saved[stateKey]) : saved[stateKey];
                privacyState = loaded;
                syncCollaborativeDisclosure();
                if (isFullPrivacyLocked()) applyPrivacyEnforcement(loaded, { closeSidebar: true, clearTempData: false });
            }
        }).catch(() => {});
        chrome.storage?.local?.onChanged?.addListener?.(changes => {
            if (changes[settingsKey]?.newValue) {
                privacySettings = api?.sanitizeSettings ? api.sanitizeSettings(changes[settingsKey].newValue) : privacySettings;
            }
            if (changes[stateKey]?.newValue) {
                const next = api?.sanitizeState ? api.sanitizeState(changes[stateKey].newValue) : changes[stateKey].newValue;
                const wasLocked = isFullPrivacyLocked();
                privacyState = next;
                syncCollaborativeDisclosure();
                if (isFullPrivacyLocked()) {
                    applyPrivacyEnforcement(next, { closeSidebar: !wasLocked, clearTempData: false });
                } else if (wasLocked) {
                    if (journalCountdownBadge) journalCountdownBadge.style.display = '';
                    if (!isCollapsed && !isHidden) render();
                } else if (isCollaborativeMode() && next?.automationEnabled === false) {
                    stopRunningAutomationOnly();
                }
            }
        });
    } catch { /* Optional in minimal unit harnesses. */ }
    const richEditorSelector = '.monaco-editor,.ace_editor,.CodeMirror,.cm-editor';
    const plainEditorSelector = 'textarea[data-code-editor],textarea[name="code"],textarea[id="code"],textarea[name="source"],textarea[aria-label*="code" i],[contenteditable="true"][role="textbox"]';
    const trackFocusedEditor = (event: Event) => {
        const raw = (typeof event.composedPath === 'function' ? event.composedPath()[0] : null) || event.target;
        if (!(raw instanceof Element) || raw.closest('#assistant-root,#assistant-journal,#assistant-agentic-root,#assistant-automation-notice')) return;
        const editor = raw.closest(richEditorSelector) || raw.closest(plainEditorSelector);
        if (editor instanceof HTMLElement && !editor.closest('#mark-down,[data-testid="markdown-codeblock"],[data-track-load="description_content"],#qd-content,.problem-statement,.problem-description,[class*="CodingQuestionTabs" i]')) {
            lastFocusedEditor = editor;
        }
    };
    document.addEventListener('focusin', trackFocusedEditor, { capture: true, signal: lifecycle.signal });
    document.addEventListener('pointerdown', trackFocusedEditor, { capture: true, signal: lifecycle.signal });
    let customQuestionText = '';
    let scratchpadText = '';
    let askShareScreen = true;
    const askMemoryKey = 'assistantAskMemory';
    let askRememberedContext: {
        url: string;
        title: string;
        pageText: string;
        screenshotDataUrl: string;
        capturedAt: number;
    } | null = null;
    let askConversation: Array<{
        role: 'user' | 'assistant';
        content: string;
        recognized_question?: string;
        provider?: string;
        model?: string;
        uncertain?: boolean;
        screenUsed?: boolean;
        rememberedScreenUsed?: boolean;
        pageChars?: number;
    }> = [];
    function formatAskMemoryLabel(ctx: typeof askRememberedContext): string {
        if (!ctx) return '';
        const name = (ctx.title || ctx.url || 'Previous page').replace(/\s+/g, ' ').trim().slice(0, 42);
        const parts = [`Remembered: ${name}`];
        if (ctx.screenshotDataUrl) parts.push('Screen attached');
        else if (ctx.pageText) parts.push(`${ctx.pageText.length.toLocaleString()} chars`);
        return parts.join(' · ');
    }
    function updateAskMemoryBadge() {
        const badge = typeof document !== 'undefined' && typeof document.getElementById === 'function'
            ? document.getElementById('assistant-ask-memory-status')
            : null;
        if (badge) {
            const label = formatAskMemoryLabel(askRememberedContext);
            badge.textContent = label;
            badge.hidden = !label;
        }
        const clearBtn = typeof document !== 'undefined' && typeof document.getElementById === 'function'
            ? document.getElementById('assistant-ask-clear-btn') as HTMLButtonElement | null
            : null;
        if (clearBtn) clearBtn.hidden = !(askConversation.length > 0 || Boolean(askRememberedContext));
    }
    function persistAskMemory() {
        try {
            const safeContext = askRememberedContext
                ? {
                    ...askRememberedContext,
                    pageText: askRememberedContext.pageText.slice(0, 20000),
                    screenshotDataUrl: askRememberedContext.screenshotDataUrl.length <= 1500000
                        ? askRememberedContext.screenshotDataUrl
                        : '',
                }
                : null;
            void chrome.storage?.local?.set({
                [askMemoryKey]: {
                    thread: askConversation.slice(-20),
                    rememberedContext: safeContext,
                },
            });
        } catch { /* Ignore quota/storage errors so Ask never glitches. */ }
    }
    async function compressAskScreenshot(dataUrl: string): Promise<string> {
        if (!dataUrl || !dataUrl.startsWith('data:image/')) return '';
        if (dataUrl.length <= 900000) return dataUrl;
        if (typeof Image !== 'function' || typeof document === 'undefined' || typeof document.createElement !== 'function') {
            return dataUrl.length <= 1500000 ? dataUrl : '';
        }
        return await new Promise<string>((resolve) => {
            const img = new Image();
            img.onload = () => {
                try {
                    const maxDim = 1280;
                    const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
                    const canvas = document.createElement('canvas');
                    canvas.width = Math.max(1, Math.round((img.width || 1) * scale));
                    canvas.height = Math.max(1, Math.round((img.height || 1) * scale));
                    const ctx2d = canvas.getContext('2d');
                    if (!ctx2d) { resolve(dataUrl.length <= 1500000 ? dataUrl : ''); return; }
                    ctx2d.drawImage(img, 0, 0, canvas.width, canvas.height);
                    const compressed = canvas.toDataURL('image/jpeg', 0.78);
                    resolve(compressed.length <= 1500000 ? compressed : '');
                } catch {
                    resolve(dataUrl.length <= 1500000 ? dataUrl : '');
                }
            };
            img.onerror = () => resolve(dataUrl.length <= 1500000 ? dataUrl : '');
            img.src = dataUrl;
        });
    }
    function buildCombinedAskPageText(
        remembered: NonNullable<typeof askRememberedContext>,
        currentUrl: string,
        currentText: string,
    ): string {
        if (!remembered.pageText && !currentText) return '';
        if (!currentText || currentUrl === remembered.url) {
            return (remembered.pageText || currentText).slice(0, 24000);
        }
        const remHeader = `[REMEMBERED PAGE: ${remembered.title || 'Previous page'} (${remembered.url || 'unknown'})]\n`;
        const curHeader = `\n\n[CURRENT PAGE: ${currentUrl || 'unknown'}]\n`;
        const remBody = remembered.pageText.slice(0, 15500);
        const curBudget = Math.max(1000, 23800 - remHeader.length - remBody.length - curHeader.length);
        return `${remHeader}${remBody}${curHeader}${currentText.slice(0, curBudget)}`.slice(0, 24000);
    }
    async function pinAskScreen() {
        if (isScanning || (typeof isPrivacyPaused === 'function' && isPrivacyPaused())) return;
        const myPrivacyGen = typeof privacyTaskGeneration === 'number' ? privacyTaskGeneration : 0;
        const pageUrl = typeof location !== 'undefined' && typeof location.href === 'string' ? location.href : '';
        const pageTitle = typeof document !== 'undefined' && typeof document.title === 'string' ? document.title.trim() : '';
        const pageText = typeof readAskPageText === 'function' ? readAskPageText() : '';
        let screenshotDataUrl = '';
        if (typeof safeSendMessage === 'function' && /^https?:\/\//i.test(pageUrl)) {
            const panelRoot = typeof root !== 'undefined' ? root : null;
            const previousVisibility = panelRoot?.style?.visibility ?? '';
            try {
                if (panelRoot?.style) panelRoot.style.visibility = 'hidden';
                const capture = await safeSendMessage({ action: 'captureVisibleTab', url: pageUrl });
                if (myPrivacyGen !== (typeof privacyTaskGeneration === 'number' ? privacyTaskGeneration : 0)
                    || (typeof isPrivacyPaused === 'function' && isPrivacyPaused())) return;
                if (capture && typeof capture.dataUrl === 'string' && capture.dataUrl.startsWith('data:image/')) {
                    const masked = typeof redactScreenshotForPrivacy === 'function'
                        ? await redactScreenshotForPrivacy(capture.dataUrl)
                        : capture.dataUrl;
                    screenshotDataUrl = await compressAskScreenshot(masked);
                }
            } catch { /* Fallback to text-only memory. */ }
            finally {
                if (panelRoot?.style) panelRoot.style.visibility = previousVisibility;
            }
        }
        if (myPrivacyGen !== (typeof privacyTaskGeneration === 'number' ? privacyTaskGeneration : 0)
            || (typeof isPrivacyPaused === 'function' && isPrivacyPaused())) return;
        if (!pageText && !screenshotDataUrl) {
            showError('Could not capture this screen or page text. Focus the tab and retry.');
            return;
        }
        askRememberedContext = {
            url: pageUrl,
            title: pageTitle,
            pageText: pageText.slice(0, 20000),
            screenshotDataUrl,
            capturedAt: Date.now(),
        };
        persistAskMemory();
        updateAskMemoryBadge();
        showAutomationNotice(formatAskMemoryLabel(askRememberedContext));
    }
    try {
        chrome.storage?.local?.get?.(['assistantAskShareScreen', askMemoryKey], (data) => {
            if (typeof data?.assistantAskShareScreen === 'boolean') {
                askShareScreen = data.assistantAskShareScreen;
                const toggle = document.getElementById('assistant-ask-share-screen') as HTMLInputElement | null;
                if (toggle) toggle.checked = askShareScreen;
            }
            const mem = data?.[askMemoryKey] as { thread?: typeof askConversation; rememberedContext?: typeof askRememberedContext } | undefined;
            if (mem && typeof mem === 'object') {
                if (Array.isArray(mem.thread) && askConversation.length === 0) {
                    askConversation = mem.thread.slice(-20);
                }
                if (mem.rememberedContext && typeof mem.rememberedContext === 'object' && !askRememberedContext) {
                    askRememberedContext = mem.rememberedContext;
                }
                updateAskMemoryBadge();
            }
        });
    } catch { /* Optional storage preference. */ }
    let preferredCodingLanguage = 'cpp';
    let lastGeneratedCode: { code: string; language: string; title: string; approach: string; time_complexity: string; space_complexity: string; questionKey?: string; files?: Record<string, string>; do_not_modify?: string[]; create_files?: string[]; edit_files?: string[]; submit_command?: string } | null = null;
    const backendMemoryKey = 'assistantRememberedBackendQuestions';
    const lastGeneratedCodeKey = 'assistantLastGeneratedCode';
    const backendSolutionsKey = 'assistantBackendSolutionsByKey';
    let rememberedBackendStore: {
        latest: AssistantBackendIdeQuestion | null;
        selectedKey?: string;
        byKey: Record<string, AssistantBackendIdeQuestion>;
        byWorkspace: Record<string, AssistantBackendIdeQuestion>;
        byQuestionId: Record<string, AssistantBackendIdeQuestion>;
    } = { latest: null, selectedKey: '', byKey: {}, byWorkspace: {}, byQuestionId: {} };
    let backendSolutionsByKey: Record<string, NonNullable<typeof lastGeneratedCode> & { savedAt?: number }> = {};
    let codingScanRevision = 0;
    function backendQuestionKey(q: AssistantBackendIdeQuestion | null | undefined): string {
        if (!q) return '';
        if (q.questionId && String(q.questionId).trim()) return `qid:${String(q.questionId).trim()}`;
        if (q.workspace && String(q.workspace).trim()) return `ws:${String(q.workspace).trim().toUpperCase()}`;
        const raw = `${q.title || ''}\n${(q.targetFiles || []).join(',')}\n${(q.text || '').slice(0, 240)}`.toLowerCase().replace(/\s+/g, ' ').trim();
        let hash = 2166136261;
        for (let i = 0; i < raw.length; i++) hash = Math.imul(hash ^ raw.charCodeAt(i), 16777619);
        const slug = String(q.title || 'question').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'question';
        return `q:${slug}-${(hash >>> 0).toString(16)}`;
    }
    function persistBackendSolutions() {
        try {
            const entries = Object.entries(backendSolutionsByKey || {}).sort((a, b) => (b[1]?.savedAt || 0) - (a[1]?.savedAt || 0)).slice(0, 10);
            backendSolutionsByKey = Object.fromEntries(entries);
            void chrome.storage?.local?.set?.({ [backendSolutionsKey]: backendSolutionsByKey });
        } catch { /* Optional storage persistence. */ }
    }
    function persistLastGeneratedCode(explicitQuestionKey?: string) {
        try {
            if (!lastGeneratedCode) {
                void chrome.storage?.local?.remove?.(lastGeneratedCodeKey);
                return;
            }
            const qKey = explicitQuestionKey || lastGeneratedCode.questionKey || rememberedBackendStore.selectedKey || backendQuestionKey(matchRememberedBackendQuestion().question);
            const stored = { ...lastGeneratedCode, ...(qKey ? { questionKey: qKey } : {}), savedAt: Date.now() };
            lastGeneratedCode = stored;
            void chrome.storage?.local?.set?.({ [lastGeneratedCodeKey]: stored });
            if (qKey) {
                backendSolutionsByKey[qKey] = stored;
                persistBackendSolutions();
            }
        } catch { /* Optional storage persistence. */ }
    }
    function normalizeBackendStore(mem: any) {
        const byWorkspace = mem?.byWorkspace && typeof mem.byWorkspace === 'object' ? { ...mem.byWorkspace } : {};
        const byQuestionId = mem?.byQuestionId && typeof mem.byQuestionId === 'object' ? { ...mem.byQuestionId } : {};
        const byKey: Record<string, AssistantBackendIdeQuestion> = mem?.byKey && typeof mem.byKey === 'object' ? { ...mem.byKey } : {};
        for (const q of [...Object.values(byQuestionId), ...Object.values(byWorkspace), mem?.latest].filter(Boolean) as AssistantBackendIdeQuestion[]) {
            const k = backendQuestionKey(q);
            if (k && (!byKey[k] || (q.savedAt || 0) >= (byKey[k].savedAt || 0))) byKey[k] = q;
        }
        return {
            latest: mem?.latest || null,
            selectedKey: typeof mem?.selectedKey === 'string' ? mem.selectedKey : '',
            byKey: capMemoryMap(byKey),
            byWorkspace: capMemoryMap(byWorkspace),
            byQuestionId: capMemoryMap(byQuestionId),
        };
    }
    function rememberedQuestionsList(): Array<{ key: string; question: AssistantBackendIdeQuestion; solved: boolean }> {
        const map = rememberedBackendStore.byKey || {};
        return Object.entries(map)
            .filter(([, q]) => q && q.text)
            .sort((a, b) => (a[1].savedAt || 0) - (b[1].savedAt || 0))
            .map(([key, question]) => ({ key, question, solved: Boolean(backendSolutionsByKey[key]?.files && Object.keys(backendSolutionsByKey[key].files).length) || Boolean(backendSolutionsByKey[key]?.code) }));
    }
    function selectRememberedBackendQuestion(key: string) {
        const q = rememberedBackendStore.byKey?.[key];
        if (!q) return;
        rememberedBackendStore = { ...rememberedBackendStore, selectedKey: key, latest: q };
        try { void chrome.storage?.local?.set({ [backendMemoryKey]: rememberedBackendStore }); } catch {}
        const savedSol = backendSolutionsByKey[key];
        if (savedSol) {
            lastGeneratedCode = { ...savedSol };
            if (savedSol.code) scratchpadText = savedSol.code;
            void chrome.storage?.local?.set({ [lastGeneratedCodeKey]: savedSol });
        } else {
            lastGeneratedCode = null;
        }
        updateBackendIdeGuide();
        if (typeof updateQaCodePreview === 'function') updateQaCodePreview();
    }
    function removeRememberedBackendQuestion(key: string) {
        const byKey = { ...rememberedBackendStore.byKey };
        const removed = byKey[key];
        delete byKey[key];
        const byWorkspace = { ...rememberedBackendStore.byWorkspace };
        const byQuestionId = { ...rememberedBackendStore.byQuestionId };
        if (removed?.workspace && byWorkspace[removed.workspace] && backendQuestionKey(byWorkspace[removed.workspace]) === key) delete byWorkspace[removed.workspace];
        if (removed?.questionId && byQuestionId[removed.questionId] && backendQuestionKey(byQuestionId[removed.questionId]) === key) delete byQuestionId[removed.questionId];
        const remaining = Object.entries(byKey).sort((a, b) => (b[1]?.savedAt || 0) - (a[1]?.savedAt || 0));
        const nextKey = rememberedBackendStore.selectedKey === key ? (remaining[0]?.[0] || '') : (rememberedBackendStore.selectedKey || '');
        rememberedBackendStore = {
            latest: remaining[0]?.[1] || null,
            selectedKey: nextKey,
            byKey,
            byWorkspace,
            byQuestionId,
        };
        if (backendSolutionsByKey[key]) {
            delete backendSolutionsByKey[key];
            persistBackendSolutions();
        }
        if (lastGeneratedCode?.questionKey === key) {
            lastGeneratedCode = nextKey && backendSolutionsByKey[nextKey] ? { ...backendSolutionsByKey[nextKey] } : null;
            persistLastGeneratedCode();
        }
        try { void chrome.storage?.local?.set({ [backendMemoryKey]: rememberedBackendStore }); } catch {}
        updateBackendIdeGuide();
        if (typeof updateQaCodePreview === 'function') updateQaCodePreview();
    }
    function splitIdeFolderAndFile(relPath: string): { folder: string; name: string } {
        const clean = String(relPath || '').trim().replace(/^\.\//, '');
        const idx = clean.lastIndexOf('/');
        if (idx <= 0) return { folder: '(root)', name: clean };
        return { folder: `${clean.slice(0, idx)}/`, name: clean.slice(idx + 1) };
    }
    function capMemoryMap(map: Record<string, AssistantBackendIdeQuestion>): Record<string, AssistantBackendIdeQuestion> {
        const entries = Object.entries(map || {}).sort((a, b) => (b[1]?.savedAt || 0) - (a[1]?.savedAt || 0)).slice(0, 10);
        return Object.fromEntries(entries);
    }
    function matchRememberedBackendQuestion(): { question: AssistantBackendIdeQuestion | null; matchKind: string; key: string } {
        const ide = window.BrowserAssistantCoding?.parseIdeUrl?.(location);
        if (ide) {
            if (ide.questionId && rememberedBackendStore.byQuestionId?.[ide.questionId]) {
                const q = rememberedBackendStore.byQuestionId[ide.questionId];
                return { question: q, matchKind: 'Matched q_id', key: backendQuestionKey(q) };
            }
            if (ide.workspace && rememberedBackendStore.byWorkspace?.[ide.workspace]) {
                const q = rememberedBackendStore.byWorkspace[ide.workspace];
                return { question: q, matchKind: `Matched ${ide.workspace}`, key: backendQuestionKey(q) };
            }
        }
        if (rememberedBackendStore.selectedKey && rememberedBackendStore.byKey?.[rememberedBackendStore.selectedKey]) {
            const q = rememberedBackendStore.byKey[rememberedBackendStore.selectedKey];
            return { question: q, matchKind: ide ? 'Selected question' : 'Selected', key: rememberedBackendStore.selectedKey };
        }
        if (rememberedBackendStore.latest) {
            return { question: rememberedBackendStore.latest, matchKind: ide ? 'Latest remembered' : 'Saved question', key: backendQuestionKey(rememberedBackendStore.latest) };
        }
        return { question: null, matchKind: '', key: '' };
    }
    function saveRememberedBackendQuestion(q: AssistantBackendIdeQuestion) {
        if (!q || !q.text) return;
        const key = backendQuestionKey(q);
        const byKey = { ...(rememberedBackendStore.byKey || {}) };
        const existing = byKey[key];
        // Preserve original savedAt order so Q1, Q2, Q3 stay in the order captured.
        const savedEntry: AssistantBackendIdeQuestion = existing ? { ...q, savedAt: existing.savedAt || q.savedAt } : q;
        byKey[key] = savedEntry;
        const byWorkspace = { ...rememberedBackendStore.byWorkspace };
        const byQuestionId = { ...rememberedBackendStore.byQuestionId };
        if (q.workspace) byWorkspace[q.workspace] = savedEntry;
        if (q.questionId) byQuestionId[q.questionId] = savedEntry;
        rememberedBackendStore = {
            latest: savedEntry,
            selectedKey: key,
            byKey: capMemoryMap(byKey),
            byWorkspace: capMemoryMap(byWorkspace),
            byQuestionId: capMemoryMap(byQuestionId),
        };
        try { void chrome.storage?.local?.set({ [backendMemoryKey]: rememberedBackendStore }); } catch {}
    }
    function rememberBackendQuestionFromPage(silent = false): AssistantBackendIdeQuestion | null {
        const captured = window.BrowserAssistantCoding?.getBackendIdeQuestion?.(document, location, !silent) || null;
        if (captured) {
            saveRememberedBackendQuestion(captured);
            updateBackendIdeGuide();
            if (!silent && typeof showAutomationNotice === 'function') {
                const count = rememberedQuestionsList().length;
                const label = captured.workspace ? `${captured.title} (${captured.workspace})` : captured.title;
                showAutomationNotice(`Remembered #${count}: ${label}`);
            }
        } else if (!silent && typeof showAutomationNotice === 'function') {
            showAutomationNotice('No readable question text found on this page yet.');
        }
        return captured;
    }
    try {
        chrome.storage?.local?.get(['assistantPreferredCodingLanguage', backendMemoryKey, lastGeneratedCodeKey, backendSolutionsKey]).then(saved => {
            if (typeof saved?.assistantPreferredCodingLanguage === 'string' && saved.assistantPreferredCodingLanguage.trim()) {
                preferredCodingLanguage = saved.assistantPreferredCodingLanguage.trim();
                const sel = document.getElementById('assistant-qa-language') as HTMLSelectElement | null;
                if (sel && sel.value !== preferredCodingLanguage) sel.value = preferredCodingLanguage;
            }
            if (saved?.[backendSolutionsKey] && typeof saved[backendSolutionsKey] === 'object') {
                backendSolutionsByKey = { ...saved[backendSolutionsKey] };
            }
            const mem = saved?.[backendMemoryKey] as typeof rememberedBackendStore | undefined;
            if (mem && typeof mem === 'object') {
                rememberedBackendStore = normalizeBackendStore(mem);
            }
            const savedCode = saved?.[lastGeneratedCodeKey] as (typeof lastGeneratedCode & { savedAt?: number }) | undefined;
            if (!lastGeneratedCode && savedCode && typeof savedCode === 'object' && (savedCode.code || (savedCode.files && Object.keys(savedCode.files).length))) {
                lastGeneratedCode = {
                    code: typeof savedCode.code === 'string' ? savedCode.code : '',
                    language: savedCode.language || 'javascript',
                    title: savedCode.title || 'Solution',
                    approach: savedCode.approach || '',
                    time_complexity: savedCode.time_complexity || '',
                    space_complexity: savedCode.space_complexity || '',
                    questionKey: typeof savedCode.questionKey === 'string' ? savedCode.questionKey : undefined,
                    files: savedCode.files && typeof savedCode.files === 'object' ? { ...savedCode.files } : undefined,
                    do_not_modify: Array.isArray(savedCode.do_not_modify) ? [...savedCode.do_not_modify] : undefined,
                    create_files: Array.isArray(savedCode.create_files) ? [...savedCode.create_files] : undefined,
                    edit_files: Array.isArray(savedCode.edit_files) ? [...savedCode.edit_files] : undefined,
                    submit_command: typeof savedCode.submit_command === 'string' ? savedCode.submit_command : undefined,
                };
                if (!scratchpadText && savedCode.code) scratchpadText = savedCode.code;
            }
            updateBackendIdeGuide();
            if (typeof updateQaCodePreview === 'function') updateQaCodePreview();
        }).catch(() => {});
        chrome.storage?.onChanged?.addListener?.((changes, areaName) => {
            if (areaName !== 'local') return;
            let touched = false;
            if (changes[backendSolutionsKey]?.newValue && typeof changes[backendSolutionsKey].newValue === 'object') {
                backendSolutionsByKey = { ...changes[backendSolutionsKey].newValue };
                touched = true;
            }
            if (changes[backendMemoryKey]?.newValue && typeof changes[backendMemoryKey].newValue === 'object') {
                rememberedBackendStore = normalizeBackendStore(changes[backendMemoryKey].newValue);
                touched = true;
            }
            if (changes[lastGeneratedCodeKey]?.newValue && typeof changes[lastGeneratedCodeKey].newValue === 'object') {
                const savedCode = changes[lastGeneratedCodeKey].newValue as (typeof lastGeneratedCode & { savedAt?: number });
                if (savedCode.code || (savedCode.files && Object.keys(savedCode.files).length)) {
                    lastGeneratedCode = {
                        code: typeof savedCode.code === 'string' ? savedCode.code : '',
                        language: savedCode.language || 'javascript',
                        title: savedCode.title || 'Solution',
                        approach: savedCode.approach || '',
                        time_complexity: savedCode.time_complexity || '',
                        space_complexity: savedCode.space_complexity || '',
                        questionKey: typeof savedCode.questionKey === 'string' ? savedCode.questionKey : undefined,
                        files: savedCode.files && typeof savedCode.files === 'object' ? { ...savedCode.files } : undefined,
                        do_not_modify: Array.isArray(savedCode.do_not_modify) ? [...savedCode.do_not_modify] : undefined,
                        create_files: Array.isArray(savedCode.create_files) ? [...savedCode.create_files] : undefined,
                        edit_files: Array.isArray(savedCode.edit_files) ? [...savedCode.edit_files] : undefined,
                        submit_command: typeof savedCode.submit_command === 'string' ? savedCode.submit_command : undefined,
                    };
                    if (!scratchpadText && savedCode.code) scratchpadText = savedCode.code;
                    touched = true;
                }
            }
            if (touched) {
                updateBackendIdeGuide();
                if (typeof updateQaCodePreview === 'function') updateQaCodePreview();
            }
        });
    } catch {}
    const automationPolicy = window.BrowserAssistantAutomationPolicy;
    // One-way sync: explicit backend-verified Agentic authorizations also mark this site Authorized in QA Control.
    // Never flows in reverse: automation-policy.ts website:* targets never grant Agentic V3 permission.
    if (automationPolicy?.setAuthorizedOrigins && chrome.storage?.local) {
        const applyAgenticOriginsToQa = (raw: unknown) => {
            if (disposed || lifecycle.signal.aborted) return;
            const list = Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
            automationPolicy.setAuthorizedOrigins?.(list);
            if (typeof updateAutomationUI === 'function') updateAutomationUI();
        };
        void chrome.storage.local.get('assistantAgenticOrigins').then(saved => {
            applyAgenticOriginsToQa(saved?.assistantAgenticOrigins);
        }).catch(() => {});
        if (chrome.storage?.onChanged?.addListener) {
            const onAgenticOriginsChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
                if (area !== 'local' || !('assistantAgenticOrigins' in changes)) return;
                applyAgenticOriginsToQa(changes.assistantAgenticOrigins?.newValue);
            };
            chrome.storage.onChanged.addListener(onAgenticOriginsChanged);
            lifecycle.signal.addEventListener('abort', () => {
                chrome.storage.onChanged.removeListener(onAgenticOriginsChanged);
            }, {once: true});
        }
    }
    const automation: AssistantAutomationState = {
        state: 'IDLE', running: false, paused: false, runId: 0,
        processed: new Set(), completed: 0, error: '', currentSignature: '',
    };
    const directRunKey = 'browserAssistantDirectRun';
    let directRun: {
        id: string; type: string; url: string; started_at: string; ended_at: string | null;
        total: number | null; completed: number; failed: number; status: string; revision: number;
    } | null = null;
    let directRunStarting = false;
    let noticeTimer: number;
    let automationNotice = '';
    try {
        const saved = JSON.parse(sessionStorage.getItem(directRunKey) || 'null');
        const startedAt = Date.parse(saved?.started_at);
        if (saved?.status === 'Running' && new URL(saved.url).origin === location.origin
            && Number.isFinite(startedAt) && startedAt <= Date.now() + 5000
            && Date.now() - startedAt < 8 * 60 * 60 * 1000) directRun = saved;
    } catch { /* The shortcut still works when storage is unavailable. */ }

    let panelToken = '';
    let floatingMinimal = false;
    const panelControlSelector = 'button,input,select,textarea,summary';
    const panelControls = new WeakMap<Element, string>();

    function panelControlIdFor(control: Element, index: number) {
        return control.getAttribute('data-panel-control') || control.id || `ctrl:${control.tagName.toLowerCase()}:${index}`;
    }

    function setDetachedPanel(token: string) {
        if (token && !panelToken) {
            floatingMinimal = isMinimalMode;
            isMinimalMode = false;
            openPanel();
        } else if (!token && panelToken) {
            isMinimalMode = floatingMinimal;
        }
        panelToken = token;
        root.classList.toggle('assistant-detached', Boolean(token));
        journalCountdownBadge?.classList.toggle('assistant-detached', Boolean(token));
    }

    function panelSnapshot() {
        const copy = root.cloneNode(true) as HTMLElement;
        const copies = copy.querySelectorAll(panelControlSelector);
        root.querySelectorAll<HTMLElement>(panelControlSelector).forEach((control, index) => {
            const id = panelControlIdFor(control, index);
            panelControls.set(control, id);
            const clone = copies[index];
            clone.setAttribute('data-panel-control', id);
            if (control instanceof HTMLTextAreaElement) clone.textContent = control.value;
            if (control instanceof HTMLInputElement) clone.setAttribute('value', control.value);
            if (control instanceof HTMLSelectElement) {
                clone.querySelectorAll('option').forEach((option, optionIndex) => {
                    option.toggleAttribute('selected', control.options[optionIndex].selected);
                });
            }
        });
        const originalDetails = root.querySelectorAll('details');
        copy.querySelectorAll('details').forEach((clone, index) => {
            clone.toggleAttribute('open', Boolean(originalDetails[index]?.open));
        });
        return {ok: true, html: copy.innerHTML, countdown: journalCountdown?.getCountdownLabel() || '', notice: automationNotice};
    }

    const trustedPanelEvents = new WeakSet<Event>();
    function isTrustedPanelGesture(event?: Event) {
        return !event || event.isTrusted !== false || trustedPanelEvents.has(event);
    }

    function panelAction(request: AssistantMessage) {
        if (request.operation === 'vision') {void visionScan(); return {ok: true};}
        if (request.operation === 'ask') {
            if (typeof request.value === 'string') {
                customQuestionText = request.value;
                const input = document.getElementById('assistant-question-input') as HTMLInputElement | null;
                if (input) input.value = request.value;
            }
            void askQuestion();
            return {ok: true};
        }
        if (request.operation === 'automation') {
            toggleDirectAutomation();
            return {ok: true};
        }
        if (request.operation === 'answer-submit') {
            runSingleQuestionAutomation(true);
            return {ok: true};
        }
        if (request.operation === 'select-only') {
            runSingleQuestionAutomation(false);
            return {ok: true};
        }
        if (request.operation === 'journal') {
            if (window.BrowserAssistantJournal?.matches()) void window.BrowserAssistantJournal.start();
            return {ok: true};
        }
        const control = [...root.querySelectorAll<HTMLElement>(panelControlSelector)]
            .find(element => panelControls.get(element) === request.panelControl);
        if (!control || control.closest('[hidden]') || control.matches(':disabled')) {
            return {error: 'The panel changed. Try the control again.'};
        }
        if (request.operation === 'click' && control.matches('button,summary')) {
            if (control.id === 'assistant-export-question-btn') {
                const content = exportQuestionDiagnostic(true);
                return content ? {ok: true, download: {filename: 'question-controls.txt', content}} : {ok: true};
            }
            const click = new MouseEvent('click', {bubbles: true, cancelable: true, composed: true});
            trustedPanelEvents.add(click);
            try { control.dispatchEvent(click); }
            finally { trustedPanelEvents.delete(click); }
        } else if (request.operation === 'value' && typeof request.value === 'string' && request.value.length <= 20000
            && (control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement || control instanceof HTMLInputElement)) {
            if (control instanceof HTMLSelectElement && ![...control.options].some(option => option.value === request.value)) {
                return {error: 'That choice is no longer available.'};
            }
            control.value = request.value;
            control.dispatchEvent(new Event(control instanceof HTMLSelectElement ? 'change' : 'input', {bubbles: true}));
        } else {
            return {error: 'Unsupported panel control.'};
        }
        return {ok: true};
    }

    async function syncDetachedPanel() {
        const previous = panelToken;
        try {
            const result = await chrome.runtime.sendMessage({action: 'panel:target-status'});
            if (typeof result?.token === 'string' && panelToken === previous && result.token !== previous) {
                setDetachedPanel(result.token);
            }
        } catch { /* The toolbar can reconnect after a reload. */ }
        finally {
            root.classList.remove('assistant-panel-initializing');
            journalCountdownBadge?.classList.remove('assistant-panel-initializing');
        }
    }
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) void syncDetachedPanel();
    }, {signal: lifecycle.signal});

    const updateListener = (request, sender, sendResponse) => {
        if (request.action?.startsWith('privacy:')) {
            if (sender.id !== chrome.runtime.id || sender.tab) return false;
            if (request.action === 'privacy:enforceStop') {
                const cancelledTasks = applyPrivacyEnforcement(request.state, {
                    closeSidebar: request.closeSidebar,
                    clearTempData: request.clearTempData,
                });
                sendResponse({ ok: true, cancelledTasks });
                return false;
            }
            if (request.action === 'privacy:clearTabTempData') {
                const cleared = clearTabSensitiveData(true);
                sendResponse({ ok: true, cleared });
                return false;
            }
            if (request.action === 'privacy:stopAutomationOnly') {
                if (request.state) {
                    privacyState = privacyApi()?.sanitizeState ? privacyApi()!.sanitizeState(request.state) : request.state;
                }
                const cancelledTasks = stopRunningAutomationOnly();
                syncCollaborativeDisclosure();
                sendResponse({ ok: true, cancelledTasks });
                return false;
            }
            if (request.action === 'privacy:stateChanged' && request.state) {
                const wasLocked = isFullPrivacyLocked();
                privacyState = privacyApi()?.sanitizeState ? privacyApi()!.sanitizeState(request.state) : request.state;
                syncCollaborativeDisclosure();
                if (isFullPrivacyLocked()) {
                    applyPrivacyEnforcement(privacyState, { closeSidebar: !wasLocked, clearTempData: false });
                } else if (wasLocked || (request.restoreUi && !isFullPrivacyLocked())) {
                    if (journalCountdownBadge) journalCountdownBadge.style.display = '';
                    if (request.restoreUi && isHidden) {
                        isHidden = false;
                        isCollapsed = true;
                        root.style.display = '';
                        render();
                    } else if (!isCollapsed && !isHidden) {
                        render();
                    }
                } else if (isCollaborativeMode() && privacyState?.automationEnabled === false) {
                    stopRunningAutomationOnly();
                }
                sendResponse({ ok: true });
                return false;
            }
            return false;
        }
        if (request.action?.startsWith('assistantPanel')) {
            if (sender.id !== chrome.runtime.id || sender.tab) return false;
            if (request.action === 'assistantPanelPing') sendResponse({ok: true});
            if (request.action === 'assistantPanelSnapshot' && typeof request.token === 'string' && request.token) {
                if (panelToken !== request.token) setDetachedPanel(request.token);
                sendResponse(panelSnapshot());
            }
            if (panelToken && request.token === panelToken) {
                if (request.action === 'assistantPanelDetach') {setDetachedPanel(''); sendResponse({ok: true});}
                if (request.action === 'assistantPanelAction') sendResponse(panelAction(request));
            }
            return false;
        }
        const busy = automation.running || isScanning || dragState.dragging || Boolean(window.BrowserAssistantJournalBusy)
            || Boolean(root.contains(document.activeElement) && document.activeElement?.matches('textarea,input,select,[contenteditable="true"]'));
        const cleanupLifecycle = (preserveReopenState = true) => {
            if (disposed) return;
            if (preserveReopenState) {
                try {
                    sessionStorage.setItem('browserAssistantReopenAfterUpdate', JSON.stringify({
                        isCollapsed, isHidden, selectedTab, selectedMode,
                    }));
                } catch {}
            }
            disposed = true; extensionAlive = false; automation.running = false; automation.runId++;
            lifecycle.abort();
            for (const cleanup of navigationCleanup) cleanup();
            for (const timer of pendingTimeouts) window.clearTimeout(timer);
            pendingTimeouts.clear(); root.remove();
            try { chrome.runtime.onMessage.removeListener(updateListener); } catch {}
        };
        if (request.action === 'assistantUpdateStatus') {sendResponse({busy});return false;}
        if (request.action !== 'assistantPrepareUpdate') return false;
        if (busy) {sendResponse({ready:false});return false;}
        cleanupLifecycle(true);
        sendResponse({ready:true});
        return false;
    };
    const teardownOnExtensionCleanup = () => {
        if (disposed) return;
        try {
            sessionStorage.setItem('browserAssistantReopenAfterUpdate', JSON.stringify({
                isCollapsed, isHidden, selectedTab, selectedMode,
            }));
        } catch {}
        disposed = true; extensionAlive = false; automation.running = false; automation.runId++;
        lifecycle.abort();
        for (const cleanup of navigationCleanup) cleanup();
        for (const timer of pendingTimeouts) window.clearTimeout(timer);
        pendingTimeouts.clear(); root.remove();
        try { chrome.runtime.onMessage.removeListener(updateListener); } catch {}
    };
    document.addEventListener('browser-assistant-cleanup', teardownOnExtensionCleanup, {signal: lifecycle.signal});
    chrome.runtime.onMessage.addListener(updateListener);
    function requestWorkspaceUpdate() {
        if (!document.hidden && !disposed && !isPrivacyPaused()) void chrome.runtime.sendMessage({action:'checkWorkspaceUpdate'}).catch(() => {});
    }
    document.addEventListener('visibilitychange', requestWorkspaceUpdate, {signal:lifecycle.signal});
    window.addEventListener('focus', requestWorkspaceUpdate, {signal:lifecycle.signal});
    const workspaceUpdateTimer = window.setInterval(requestWorkspaceUpdate, 3000);
    lifecycle.signal.addEventListener('abort', () => window.clearInterval(workspaceUpdateTimer), {once: true});
    document.addEventListener('assistant-journal-update', updateAutomationUI, {signal:lifecycle.signal});
    document.addEventListener('assistant-journal-ready', () => {
        if (!window.BrowserAssistantJournal?.matches()) return;
        selectedTab = 'qa';
        if (typeof isCollapsed !== 'undefined' && !isCollapsed && !isHidden) {
            if (typeof render === 'function') render();
            return;
        }
        openPanel('journal-ready');
    }, {signal:lifecycle.signal});

    function getAutomationContext() {
        const target = automationPolicy?.resolveTarget(window.location, document) || null;
        const pageType = target?.pageTypes?.[0] || null;
        const context: AssistantContext = {
            authorizationVerified: Boolean(target),
            target: target ? { ...target, authorized: true } : { authorized: false },
            page: { type: pageType, authorized: Boolean(target && pageType) },
        };
        context.mode = automationPolicy?.determineMode(context) || 'ASSIST';
        return context;
    }

    function getAutomationAdapter(context = getAutomationContext()) {
        return context.mode === 'FULL' ? automationPolicy?.getAdapter(context.target.adapter) || null : null;
    }

    function normalizeAutomationText(value) {
        return (value || '').replace(/\s+/g, ' ').trim();
    }

    function questionSignature(questionText, options) {
        return `${normalizeAutomationText(questionText)}|${options.map(option => normalizeAutomationText(option.text)).join('|')}`;
    }

    function hasSameQuestionOptions(before, after) {
        if (!before || !after || before.selectionType !== after.selectionType || before.options.length !== after.options.length) return false;
        if (normalizeAutomationText(before.identityText || before.text) !== normalizeAutomationText(after.identityText || after.text)) return false;
        return before.options.every((option, index) =>
            normalizeAutomationText(option.identityText || option.text) === normalizeAutomationText(after.options[index]?.identityText || after.options[index]?.text),
        );
    }

    function getAuthorizedQuestion(context = getAutomationContext()) {
        // The dashboard contains mentor feedback radios, not quiz answers.
        if (window.location.origin === 'https://learning.ccbp.in' && window.location.pathname === '/') return null;
        // Problem-list filters are checkboxes, not an MCQ question.
        if (window.location.pathname.replace(/\/$/, '') === '/problems-set') return null;
        const adapter = getAutomationAdapter(context);
        if (!adapter || !automationPolicy.canExecute('detect', context) || !automationPolicy.canExecute('read', context)) return null;
        const coding = (typeof preferredCodingLanguage === 'string' && preferredCodingLanguage !== 'auto')
            ? window.BrowserAssistantCoding?.getQuestion(document, preferredCodingLanguage)
            : window.BrowserAssistantCoding?.getQuestion(document);
        if (coding) {
            // CCBP re-renders description content while an answer is being
            // generated (images, examples and status UI can change). Its
            // CCBP's UUID route uniquely identifies the problem. Its title can
            // disappear when React replaces the description, so neither the
            // title nor a prefix of mutable example text is an identity there.
            const stableRoute = window.location.origin === 'https://learning.ccbp.in'
                && /^\/question\/[a-f0-9-]{36}\/?$/i.test(window.location.pathname);
            const identity = stableRoute ? '' : (normalizeAutomationText(coding.title)
                || normalizeAutomationText(coding.text).slice(0, 240));
            return { ...coding, signature: `code:${window.location.pathname}:${coding.language}:${identity}` };
        }
        const question = adapter.getQuestion(document);
        if (!question || !normalizeAutomationText(question.text)) return null;
        if (question.compoundQuestions) {
            return { ...question, signature: JSON.stringify([question.type,
                question.compoundSubmit ? question.compoundContext : '',
                question.compoundQuestions.map(group => [group.selectionType, group.identityText || group.text,
                    group.options.map(option => option.identityText || option.text)]),
            ]) };
        }
        if (question.type !== 'short-answer' && question.options.length < 2) return null;
        return { ...question, text: question.text, options: question.options.map((option, index) => ({
            ...option, index, text: option.text,
        })), signature: questionSignature(question.identityText || question.text, question.options)
            + (window.BrowserAssistantQuestionVisuals?.nodes(question).length ? `|visual:${window.BrowserAssistantQuestionVisuals.fingerprint(question)}` : '') };
    }

    const AUTO_RESUME_KEY = 'browserAssistantResumeAuthorizedQa';

    function isPortalLoginPage() {
        try {
            const passwords = [...document.querySelectorAll('input[type="password"]')]
                .filter(node => node.getClientRects().length > 0 && !node.closest('#assistant-root'));
            if (passwords.length > 0) return true;
            const path = window.location?.pathname || '';
            if (/\/(?:login|sign-?in|sign-?up|register|auth|sso|forgot-password|reset-password|otp|verify-otp)(?:\/|$)/i.test(path)
                && !document.querySelector('.ace_editor,.monaco-editor,.CodeMirror,#generic-question-container')) {
                return true;
            }
        } catch {}
        return false;
    }

    function questionDetectionError() {
        if (typeof isPortalLoginPage === 'function' && isPortalLoginPage()) {
            return 'Portal requires sign-in. Sign in first, then click Start or Resume.';
        }
        const codingPage = window.location.origin === 'https://learning.ccbp.in'
            && /^\/question\//.test(window.location.pathname);
        if (codingPage) return window.BrowserAssistantCoding?.getDetectionError()
            || 'The coding question/editor has not finished loading.';
        return 'The question/options did not finish loading or could not be identified. Restart on the current question.';
    }

    async function waitForReadableQuestion(runId, timeoutMs = 15000) {
        let deadline: number | null = Date.now() + timeoutMs;
        while (automation.running && automation.runId === runId) {
            const pausedAt = Date.now();
            if (!(await waitWhilePaused(runId))) return null;
            if (deadline !== null) deadline += Date.now() - pausedAt;
            if (typeof isPortalLoginPage === 'function' && isPortalLoginPage()) return null;
            const context = getAutomationContext();
            if (context.mode !== 'FULL' || context.target.id !== automation.targetId) return null;
            if (context.target.id === 'ccbp-learning-practice' && getAutomationAdapter(context)?.isWaitingForInstructor?.(document)) {
                deadline = null;
                automation.waitingForInstructor = true;
                automation.state = 'WAITING_FOR_INSTRUCTOR'; updateAutomationUI();
                await new Promise(resolve => setTimeout(resolve, 250));
                continue;
            }
            if (automation.state === 'WAITING_FOR_INSTRUCTOR' && typeof window !== 'undefined'
                && typeof revalidateAutomationAfterNavigation === 'function'
                && window.location.href !== lastObservedAutomationUrl) {
                revalidateAutomationAfterNavigation();
                if (!automation.running || automation.runId !== runId) return null;
            }
            deadline ??= Date.now() + timeoutMs;
            if (Date.now() >= deadline) return null;
            const question = getAuthorizedQuestion(context);
            if (question) return question;
            automation.state = 'WAITING_FOR_QUESTION'; updateAutomationUI();
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        return null;
    }
    function isClassQuizRoute(pathname: string) {
        return /\/(?:[\w]+-)*quiz(?:\/|$)/i.test(pathname);
    }
    let lastObservedAutomationUrl = window.location.href;
    function revalidateAutomationAfterNavigation() {
        const currentUrl = window.location.href;
        const navigated = currentUrl !== lastObservedAutomationUrl;
        lastObservedAutomationUrl = currentUrl;
        if (navigated && automation.running) {
            const context = getAutomationContext();
            const instructorOpenedQuiz = automation.targetId === 'ccbp-learning-practice'
                && (automation.state === 'WAITING_FOR_INSTRUCTOR' || Boolean(automation.waitingForInstructor))
                && isClassQuizRoute(window.location.pathname);
            if ((automation.pendingNavigation || instructorOpenedQuiz) && context.mode === 'FULL' && context.target.id === automation.targetId) {
                automation.pendingNavigation = false;
                if (instructorOpenedQuiz) automation.waitingForInstructor = false;
                updateAutomationUI();
                return;
            }
            stopAutomation('NAVIGATED');
            return;
        }
        if (!automation.running) {
            updateAutomationUI();
            return;
        }
        const context = getAutomationContext();
        if (context.mode !== 'FULL' || context.target.id !== automation.targetId) {
            stopAutomation('UNAUTHORIZED');
            return;
        }
        updateAutomationUI();
    }

    function watchSpaNavigation() {
        const check = () => setTimeout(revalidateAutomationAfterNavigation, 0);
        window.addEventListener('popstate', check, {signal:lifecycle.signal});
        window.addEventListener('hashchange', check, {signal:lifecycle.signal});
        for (const method of ['pushState', 'replaceState']) {
            const original = history[method];
            const wrapped = function (...args) {
                const result = original.apply(this, args);
                check();
                return result;
            };
            history[method] = wrapped;
            navigationCleanup.push(()=>{if(history[method]===wrapped)history[method]=original;});
        }
        const navigationTimer = setInterval(() => {
            if (isPrivacyPaused()) return;
            if (window.location.href !== lastObservedAutomationUrl) revalidateAutomationAfterNavigation();
        }, 500);
        navigationCleanup.push(()=>clearInterval(navigationTimer));
    }
    watchSpaNavigation();

    function answerIndexesFromResult(results, question) {
        const raw = results?.[0]?.answer;
        if (!Array.isArray(results) || results.length !== 1 || (typeof raw !== 'string' && typeof raw !== 'number')) return [];
        const answer = String(raw).trim();
        if (!answer) return [];
        const normalize = value => value.trim().replace(/\r\n/g, '\n').replace(/(\d) +%/g, '$1%');
        const complexityKey = (value: string) => {
            const expression = value.trim().replace(/^\x60([^\x60\r\n]+)\x60$/, '$1').trim();
            return /^O[ \t]*\([A-Za-z0-9 \t+*/^().-]+\)$/.test(expression)
                ? expression.replace(/[ \t]+/g, ' ').replace(/ *([()+*/^.-]) */g, '$1') : '';
        };
        const matrixSyntax = /\\begin\{(?:[bpBvV]?matrix|smallmatrix)\}/;
        const matrixQuestion = matrixSyntax.test(question.text ?? '') || question.options.some(option => matrixSyntax.test(option.text));
        const matrixKey = (value: string) => {
            const text = value.trim().replace(/^\${1,2}|\${1,2}$/g, '')
                .replace(/^\\[\[(]|\\[\])]$/g, '').trim().replace(/−/g, '-');
            const latex = /^\\begin\{([bpBvV]?matrix|smallmatrix)\}([\s\S]*?)\\end\{\1\}$/.exec(text);
            const array = /^\[\s*(\[[^\[\]]+\](?:\s*,\s*\[[^\[\]]+\])*)\s*\]$/.exec(text);
            const rows = latex ? latex[2].split(/\\\\/).map(row => row.split('&'))
                : array ? [...array[1].matchAll(/\[([^\[\]]+)\]/g)].map(row => row[1].split(',')) : [];
            const cells = rows.map(row => row.map(cell => cell.trim()));
            return cells.length && cells.every(row => row.length === cells[0].length
                && row.every(cell => /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(cell))) ? JSON.stringify(cells) : '';
        };
        const softNorm = (str: string) => (str || '').trim().toLowerCase().replace(/\s+/g, ' ');
        const matchesOption = (option: string, candidate: string) => {
            if (!option || !candidate) return false;
            if (normalize(option) === normalize(candidate)) return true;
            if (!/[\r\n]/.test(option + candidate) && softNorm(option) === softNorm(candidate)) return true;
            const complexity = complexityKey(option);
            if (complexity && complexity === complexityKey(candidate)) return true;
            const matrix = matrixQuestion && matrixKey(option);
            return Boolean(matrix && matrix === matrixKey(candidate));
        };
        const choices = question.selectionType === 'multiple'
            ? answer.split(/;\s*(?=(?:option\s+)?[a-z]\s*[:.)])/i) : [answer];
        const indexes = choices.map(choice => {
            const labeled = /^(?:option\s+)?([a-z])\s*[:.)]\s*(\S[\s\S]*)$/i.exec(choice.trim());
            if (labeled) {
                const index = labeled[1].toUpperCase().charCodeAt(0) - 65;
                const option = question.options[index];
                return option && matchesOption(option.text, labeled[2]) ? index : -1;
            }
            const matches = question.options.map((option, index) => matchesOption(option.text, choice) ? index : -1)
                .filter(index => index >= 0);
            return matches.length === 1 ? matches[0] : -1;
        });
        return indexes.includes(-1) || new Set(indexes).size !== indexes.length ? [] : indexes;
    }

    function updateAutomationUI() {
        if (disposed) return;
        updateDirectRun();
        const status = document.getElementById('assistant-automation-status');
        const statusBadge = document.getElementById('assistant-automation-state');
        const page = document.getElementById('assistant-automation-page');
        const completed = document.getElementById('assistant-automation-completed');
        const question = document.getElementById('assistant-automation-question');
        const progress = document.getElementById('assistant-automation-progress');
        const latest = document.getElementById('assistant-automation-latest');
        const start = document.getElementById('assistant-auto-start-btn') as HTMLButtonElement;
        const pause = document.getElementById('assistant-auto-pause-btn') as HTMLButtonElement;
        const stop = document.getElementById('assistant-auto-stop-btn') as HTMLButtonElement;
        const answerSubmit = document.getElementById('assistant-auto-answer-submit-btn') as HTMLButtonElement;
        const selectOnlyBtn = document.getElementById('assistant-auto-select-only-btn') as HTMLButtonElement;
        const backend = document.getElementById('assistant-backend-build');
        if (backend) {
            backend.hidden = !backendVersion || backendVersion === extensionVersion;
            if (backend.hidden) {
                backend.textContent = '';
            } else {
                const parseVer = (v: string) => v.split('.').map(n => Number.parseInt(n, 10));
                const bParts = parseVer(backendVersion);
                const eParts = parseVer(extensionVersion);
                let cmp = 0;
                if (bParts.every(Number.isFinite) && eParts.every(Number.isFinite)) {
                    const len = Math.max(bParts.length, eParts.length);
                    for (let i = 0; i < len; i++) {
                        const diff = (bParts[i] || 0) - (eParts[i] || 0);
                        if (diff !== 0) { cmp = diff; break; }
                    }
                }
                backend.textContent = cmp > 0
                    ? `Backend ${backendVersion} is running (extension is ${extensionVersion}). Reload the extension in chrome://extensions.`
                    : cmp < 0
                        ? `Backend ${backendVersion} is running. Restart the backend to load ${extensionVersion}.`
                        : `Backend ${backendVersion} is running (extension is ${extensionVersion}).`;
            }
        }
        const journal = window.BrowserAssistantJournal;
        if (journal?.matches()) {
            const current = journal.getState();
            journal.mount(document.getElementById('assistant-journal-slot'));
            if (status) status.textContent = `Build ${extensionVersion} · Reflective Journal · ${current.state}`;
            if (statusBadge) {statusBadge.textContent = current.state; statusBadge.dataset.state = current.state.toLowerCase();}
            if (page) page.textContent = location.origin.includes('topin.tech') ? 'Topin · Coding & MCQ Practice' : 'Aurora · Reflective Journal';
            if (completed) completed.textContent = String(current.completed || 0);
            if (question) question.textContent = current.title || 'Select an ongoing reflective journal';
            if (progress) progress.textContent = `${current.completed || 0} / 1`;
            if (latest) {latest.textContent = current.message; latest.classList.toggle('has-error', current.state === 'ERROR');}
            if (start) {start.disabled = current.running; start.textContent = '▶ Start journal automation';}
            if (pause) {pause.disabled = !current.running || current.submitting; pause.textContent = current.paused ? 'Resume' : 'Pause';}
            if (stop) stop.disabled = !current.running;
            if (answerSubmit) answerSubmit.disabled = Boolean(current.running);
            if (selectOnlyBtn) selectOnlyBtn.disabled = true;
            const diagnostic = document.getElementById('assistant-export-question-btn');
            if (diagnostic) diagnostic.hidden = true;
            return;
        }
        if (start) start.textContent = '▶ Start automation';
        const diagnostic = document.getElementById('assistant-export-question-btn');
        if (diagnostic) diagnostic.hidden = false;
        if (typeof updateQaCodePreview === 'function') updateQaCodePreview();
        const context = getAutomationContext();
        const authorized = context.mode === 'FULL';
        const loginPage = typeof isPortalLoginPage === 'function' && isPortalLoginPage();
        let currentQuestion = automation.batch?.title || (automation.running && automation.codingQuestionText);
        if (!currentQuestion && authorized && !loginPage) {
            const detected = getAuthorizedQuestion(context);
            currentQuestion = detected?.title || detected?.text;
        }
        const userAuthorized = Boolean(context.target?.userAuthorized);
        const pageName = authorized
            ? (userAuthorized ? `${context.target.id} (Authorized ✓)` : context.target.id)
            : window.location.hostname;
        const deferred = automation.deferredQuestions?.size ?? 0;
        if (status) {
            status.textContent = authorized
                ? `Build ${extensionVersion} · ${context.target.id}${userAuthorized ? ' (Authorized ✓)' : ''}: ${automation.state} · Completed: ${automation.completed}`
                : `Assist Mode — ${window.location.origin} is not authorized by target policy.`;
        }
        if (statusBadge) {
            statusBadge.textContent = automation.state;
            statusBadge.dataset.state = automation.state.toLowerCase();
        }
        if (page) page.textContent = pageName;
        if (completed) completed.textContent = String(automation.completed);
        if (question) question.textContent = loginPage ? 'Sign-in screen' : (currentQuestion || '—');
        if (progress) progress.textContent = deferred ? `${automation.completed} completed · ${deferred} deferred` : `${automation.completed} / —`;
        if (latest) {
            const reviewing = ['WAITING_FOR_REVIEW', 'WAITING_FOR_SKIP', 'DEFERRING_QUESTION', 'REVIEW_NEEDED', 'SELECTED'].includes(automation.state);
            latest.textContent = automation.error
                ? reviewing ? automation.error : `⚠ ${automation.error}`
                : loginPage
                    ? 'Sign in on the portal first, then click Start automation.'
                    : automation.state === 'SELECTED'
                        ? 'Answer selected without submitting. Review and submit manually.'
                        : authorized
                            ? `Current status: ${automation.state.replace(/_/g, ' ').toLowerCase()}.`
                            : 'Automation is available only on an authorized QA page.';
            latest.classList.toggle('has-error', Boolean(automation.error) && !reviewing);
        }
        if (start) start.disabled = !authorized || automation.running;
        if (pause) { pause.disabled = !automation.running; pause.textContent = automation.paused ? 'Resume' : 'Pause'; }
        if (stop) stop.disabled = !automation.running;
        if (answerSubmit) answerSubmit.disabled = !authorized || automation.running || loginPage;
        if (selectOnlyBtn) selectOnlyBtn.disabled = !authorized || automation.running || loginPage;
    }

    function pauseOrResumeAutomation() {
        if (window.BrowserAssistantJournal?.matches()) {window.BrowserAssistantJournal.pause(); updateAutomationUI(); return;}
        if (!automation.running) return;
        automation.paused = !automation.paused;
        automation.state = automation.paused ? 'PAUSED' : 'DETECTING';
        updateAutomationUI();
    }

    function stopAutomation(reason = 'STOPPED') {
        if (window.BrowserAssistantJournal?.matches()) {window.BrowserAssistantJournal.stop(); updateAutomationUI(); return;}
        try { sessionStorage.removeItem('browserAssistantCodingBatch'); } catch { /* Stop must work when site storage is blocked. */ }
        automation.batch = null;
        automation.runId += 1;
        automation.running = false;
        automation.paused = false;
        automation.pendingNavigation = false;
        automation.waitingForInstructor = false;
        automation.singleQuestion = false;
        automation.selectOnly = false;
        automation.state = reason;
        if (reason === 'REVIEW_NEEDED') automation.error = 'Review deferred questions on the portal.';
        updateAutomationUI();
    }

    async function waitWhilePaused(runId) {
        while (automation.running && automation.paused && automation.runId === runId) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        return automation.running && automation.runId === runId;
    }

    async function waitForOptionSelection(question, index, runId) {
        const started = Date.now();
        let deadline = started + 2500;
        let settledSince = null;
        while (Date.now() < deadline && automation.running && automation.runId === runId) {
            if (!(await waitWhilePaused(runId))) return null;
            const context = getAutomationContext();
            if (context.mode !== 'FULL' || !automationPolicy.canExecute('validate', context)) return null;
            const fresh = getAuthorizedQuestion(context);
            // Never trust detached pre-click nodes, or confirmation on a
            // different question that arrived during an asynchronous render.
            if (fresh && !hasSameQuestionOptions(question, fresh)) return null;
            if (getAutomationAdapter(context)?.getSubmittedAdvance?.(document)) {
                return { ...(fresh || question), submitted: true };
            }
            const option = fresh?.options[index];
            const saving = option?.getSaveState?.() === 'saving' || getAutomationAdapter(context)?.isSaving?.(document);
            if (saving) {
                deadline = started + 30000;
                settledSince = null;
                automation.state = 'WAITING_FOR_SAVE'; updateAutomationUI();
            } else if (option && (option.isSelected?.() || option.input?.checked)) {
                if (settledSince === null) settledSince = Date.now();
                if (Date.now() - settledSince >= 150) return fresh;
            } else settledSince = null;
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        return null;
    }

    async function waitForQuestionSubmit(question, runId, adapter, answerIndexes, answerText, linkedAnswers = null) {
        let deadline = Date.now() + 15000;
        while (Date.now() < deadline && automation.running && automation.runId === runId) {
            const pausedAt = Date.now();
            if (!(await waitWhilePaused(runId))) return null;
            deadline += Date.now() - pausedAt;
            const context = getAutomationContext();
            if (context.mode !== 'FULL' || context.target.id !== automation.targetId
                || getAutomationAdapter(context)?.id !== adapter.id
                || !automationPolicy.canExecute('submit', context)) {
                throw new Error('Target policy does not permit submission on this page.');
            }
            const fresh = getAuthorizedQuestion(context);
            if (fresh && (fresh.signature !== question.signature || (!linkedAnswers && fresh.selectionType !== question.selectionType))) {
                throw new Error('Question changed before submission. No Submit was clicked.');
            }
            if (adapter.isSaving?.(document)) {
                automation.state = 'WAITING_FOR_SAVE'; updateAutomationUI();
            } else if (!linkedAnswers && adapter.getSubmittedAdvance?.(document)) {
                return { submitted: true };
            } else if (fresh) {
                if ((question.type === 'short-answer' && (!fresh.input || ('value' in fresh.input ? fresh.input.value : (fresh.input.innerText ?? fresh.input.textContent ?? '')) !== answerText))
                    || (linkedAnswers && !fresh.compoundQuestions.every((group, index) => linkedAnswerMatches(group, linkedAnswers[index])))
                    || (answerIndexes && !['short-answer', 'ordering'].includes(question.type)
                        && !selectionMatches(fresh, answerIndexes))) {
                    throw new Error('The selected answer changed while waiting. No Submit was clicked.');
                }
                const button = adapter.getSubmit(document, fresh);
                if (button?.isConnected && button.getClientRects().length && !button.disabled
                    && button.getAttribute('aria-disabled') !== 'true') return { button };
                automation.state = 'WAITING_FOR_SUBMIT'; updateAutomationUI();
            }
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        if (automation.running && automation.runId === runId) {
            throw new Error('The portal did not enable a unique Submit button within 15 seconds. The selected answer was kept.');
        }
        return null;
    }

    function selectionMatches(question, answerIndexes) {
        return question.options.every((option, index) =>
            Boolean(option.isSelected?.() || option.input?.checked) === answerIndexes.includes(index));
    }

    function linkedAnswerMatches(group, answer) {
        if (group.input) return !group.input.disabled && !group.input.readOnly && group.input.value === answer;
        const indexes = group.selectionType === 'multiple' ? (Array.isArray(answer) ? answer : [])
            : (typeof answer === 'number' ? [answer] : []);
        return indexes.length > 0 && !group.options.some(option => option.disabled) && selectionMatches(group, indexes);
    }

    function fillPracticeField(field, value) {
        if (field.tagName === 'TEXTAREA' || field.tagName === 'INPUT') {
            const prototype = field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, value);
        } else {
            field.textContent = value;
        }
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
    }

    async function waitForPracticeTransition(previousSignature, runId) {
        let deadline = Date.now() + 15000;
        while (Date.now() < deadline && automation.running && automation.runId === runId) {
            if (!(await waitWhilePaused(runId))) return false;
            const context = getAutomationContext();
            const adapter = getAutomationAdapter(context);
            if (context.mode !== 'FULL') return false;
            const blocked = adapter?.getBlockingReason?.(document);
            if (blocked) return { blocked };
            if (adapter?.isComplete(document)) return 'complete';
            if (adapter?.isWaitingForParticipants?.(document)) {
                deadline = Date.now() + 15000;
                automation.state = 'WAITING_FOR_CLASS'; updateAutomationUI();
                await new Promise(resolve => setTimeout(resolve, 250));
                continue;
            }
            const next = getAuthorizedQuestion(context);
            if (next && next.signature !== previousSignature
                && (previousSignature !== null || !adapter?.getSubmittedAdvance?.(document))) return 'next';
            await new Promise(resolve => setTimeout(resolve, 150));
        }
        return false;
    }

    async function submitCompletedQuiz(button, adapter, runId) {
        if (!automationPolicy.canExecute('submit', getAutomationContext())) return false;
        automation.state = 'SUBMITTING_QUIZ'; automation.pendingNavigation = true; updateAutomationUI();
        button.click();
        const deadline = Date.now() + 20000;
        let confirmed = false;
        while (Date.now() < deadline && automation.running && automation.runId === runId) {
            if (!(await waitWhilePaused(runId))) return false;
            const context = getAutomationContext();
            if (context.mode !== 'FULL' || getAutomationAdapter(context)?.id !== adapter.id) return false;
            if (adapter.isComplete(document)) return true;
            const confirmation = adapter.getQuizConfirmation?.(document);
            if (confirmation && !confirmed && automationPolicy.canExecute('submit', context)) {
                confirmed = true;
                confirmation.click();
            }
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        return false;
    }

    async function waitForAdvanceOrTransition(previousSignature, runId, adapter) {
        let deadline = Date.now() + 15000;
        while (Date.now() < deadline && automation.running && automation.runId === runId) {
            if (!(await waitWhilePaused(runId))) return false;
            const context = getAutomationContext();
            if (context.mode !== 'FULL' || getAutomationAdapter(context)?.id !== adapter.id) return false;
            const blocked = adapter.getBlockingReason?.(document);
            if (blocked) return { blocked };
            if (adapter.isComplete(document)) return 'complete';
            const confirmation = adapter.getQuizConfirmation?.(document);
            if (confirmation) return { advance: confirmation, context };
            if (adapter.isWaitingForParticipants?.(document)) {
                deadline = Date.now() + 15000;
                automation.state = 'WAITING_FOR_CLASS'; updateAutomationUI();
                await new Promise(resolve => setTimeout(resolve, 250));
                continue;
            }
            const proceed = adapter.getCompletionProceed?.(document);
            if (proceed) return { proceed, context };
            const nextQuestion = getAuthorizedQuestion(context);
            if (nextQuestion && nextQuestion.signature !== previousSignature) return 'next';
            const advance = adapter.getAdvance?.(document);
            if (advance) return { advance, context };
            await new Promise(resolve => setTimeout(resolve, 150));
        }
        return false;
    }

    async function waitForNextPracticeQuestion(previousUrl, runId) {
        const deadline = Date.now() + 12000;
        while (Date.now() < deadline && automation.running && automation.runId === runId) {
            if (!(await waitWhilePaused(runId))) return false;
            const context = getAutomationContext();
            if (context.mode !== 'FULL' || context.target.id !== automation.targetId) return false;
            if (window.location.href !== previousUrl && getAuthorizedQuestion(context)) return true;
            await new Promise(resolve => setTimeout(resolve, 150));
        }
        return false;
    }

    function saveCourseResume(stage, context, details = {}) {
        try {
            sessionStorage.setItem(AUTO_RESUME_KEY, JSON.stringify({
                stage, targetId: context.target.id, createdAt: Date.now(), ...details,
            }));
        } catch { /* Resuming after a full page navigation is optional. */ }
    }

    async function waitForCourseAction(getAction, timeoutMs = 12000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const action = getAction();
            if (action) return action;
            await new Promise(resolve => setTimeout(resolve, 200));
        }
        return null;
    }

    async function runCodingAutomation(question, runId, repairAttempt = 0, feedback = '', starterCode = null, submitAfterFill = true) {
        automation.codingQuestionText = question.title || 'Coding question';
        const active = () => automation.running && automation.runId === runId;
        const webProject = question.language === 'web';
        const read = () => safeSendMessage({ action: 'codingEditor', operation: webProject ? 'readProject' : 'read', selector: question.editorSelector });
        let resultObserver;
        try {
            if (typeof preferredCodingLanguage === 'string' && preferredCodingLanguage !== 'auto'
                && window.BrowserAssistantCoding?.setPreferredLanguage?.(document, preferredCodingLanguage)) {
                await new Promise(resolve => setTimeout(resolve, 250));
                if (!active()) return;
                const switched = window.BrowserAssistantCoding?.getQuestion(document, preferredCodingLanguage);
                if (switched?.type === 'code') question = switched;
            }
            const original = await read();
            if (!original?.ok) throw new Error(original?.error || 'Code editor unavailable.');
            if (!active()) return;
            const starter = starterCode ?? original.value;
            let response = null;
            const visualRegion = typeof document?.querySelector === 'function'
                ? document.querySelector('#codingQuestionInfoContainer,[data-coding-question],.problem-statement,.problem-description')
                : null;
            const visualTarget = visualRegion ? { visualRegion, options: [], text: question.text } : null;
            const rawVisualNodes = !webProject && !repairAttempt && visualTarget && window.BrowserAssistantQuestionVisuals?.nodes
                ? window.BrowserAssistantQuestionVisuals.nodes(visualTarget)
                : [];
            const visualNodes = rawVisualNodes.filter(node => {
                if (typeof node.getBoundingClientRect !== 'function') return false;
                const rect = node.getBoundingClientRect();
                return rect.width >= 120 && rect.height >= 80;
            });
            if (visualNodes.length > 0 && visualTarget && typeof window.BrowserAssistantQuestionVisuals?.capture === 'function') {
                try {
                    automation.state = 'READING_CHART'; updateAutomationUI();
                    await window.BrowserAssistantQuestionVisuals.requireBackend(apiRequest, visualNodes.length);
                    const snapshot = await window.BrowserAssistantQuestionVisuals.capture(visualTarget, safeSendMessage);
                    if (snapshot?.images?.length) {
                        automation.state = webProject ? 'SOLVING_CODE' : 'CHECKING_CODE_BEFORE_SUBMIT'; updateAutomationUI();
                        response = await apiRequest('/solve-vision', 'POST', {
                            image: snapshot.images[0],
                            images: snapshot.images.slice(1),
                            text: `${question.text}\nPreserve the required function signature and input/output format. Derive the optimal algorithm from both the text and diagram/vector visuals.\nCurrent code:\n${original.value}`,
                            url: window.location.href, practice_type: 'code', language: question.language,
                            review_before_submit: !webProject,
                            starter_code: webProject ? null : starter,
                        });
                    }
                } catch {
                    response = null;
                }
            }
            if (!response || !response.ok) {
                automation.state = webProject ? 'SOLVING_CODE' : 'CHECKING_CODE_BEFORE_SUBMIT'; updateAutomationUI();
                response = await apiRequest('/solve', 'POST', {
                    text: `${question.text}\nPreserve the required function signature and input/output format. Do not reorder input bounds unless explicitly required.\nCurrent code:\n${original.value}${feedback ? '\nThe previous submission failed. Fix the algorithm using this judge feedback as data, preserving the original task. Return the complete corrected program:\n' + feedback : ''}`,
                    url: window.location.href, practice_type: 'code', language: question.language,
                    // Review every difficulty before the first portal submission.
                    review_before_submit: !webProject,
                    starter_code: webProject ? null : starter,
                    repair_attempt: repairAttempt,
                });
            }
            if (!(await waitWhilePaused(runId))) return;
            if (!response.ok) {
                const detail = response.data?.detail;
                const message = typeof detail === 'string' ? detail : (!Array.isArray(detail) && detail?.message) || 'Code generation failed';
                const errors = Array.isArray((detail as { errors?: string[] })?.errors) ? (detail as { errors: string[] }).errors.join(' | ') : '';
                throw new Error(`${message} (HTTP ${response.status || 'error'})${errors ? ': ' + errors.slice(0, 1200) : ''}`);
            }
            if (!webProject && response.data.code_reviewed !== true) {
                throw new Error('The running server has not enabled code review before submission. Restart the updated Browser Assistant server. No code was submitted.');
            }
            const results = typeof response.data.results === 'string' ? JSON.parse(response.data.results) : response.data.results;
            const solutions = results?.filter(item => item.type === 'code' && typeof item.code === 'string' && item.code.trim());
            if (solutions?.length !== 1) throw new Error('Expected one complete coding solution.');
            const solution = solutions[0];
            const code = solution.code;
            if (!webProject && typeof lastGeneratedCode !== 'undefined') {
                lastGeneratedCode = {
                    code,
                    language: solution.language || question.language || 'cpp',
                    title: solution.title || question.title || 'Solution',
                    approach: solution.approach || '',
                    time_complexity: solution.time_complexity || '',
                    space_complexity: solution.space_complexity || '',
                };
                if (typeof scratchpadText !== 'undefined') scratchpadText = code;
                if (typeof persistLastGeneratedCode === 'function') persistLastGeneratedCode();
                if (typeof updateQaCodePreview === 'function') updateQaCodePreview();
            }
            const context = getAutomationContext();
            if (!automationPolicy.canExecute('fill', context) || !automationPolicy.canExecute('validate', context)) throw new Error('Code filling or validation is disabled for this page.');
            const currentQuestion = getAuthorizedQuestion(context);
            if (!currentQuestion || currentQuestion.signature !== question.signature) throw new Error('The problem or language changed while generating code. Restart on the current question.');
            // React may replace the editor DOM while the AI request is in flight.
            // Rebind only after matching the question, then require unchanged code.
            question.editorSelector = currentQuestion.editorSelector;
            const refreshed = await read();
            if (!(await waitWhilePaused(runId))) return;
            if (!refreshed?.ok || refreshed.value !== original.value) throw new Error('Starter code changed while generating the solution. Restart to use the current code.');
            if (getAuthorizedQuestion()?.signature !== question.signature) throw new Error('Question changed before code insertion.');
            automation.state = 'FILLING_CODE'; updateAutomationUI();
            const filled = await safeSendMessage({ action: 'codingEditor', operation: webProject ? 'writeProject' : 'write', selector: question.editorSelector, expected: original.value, value: code });
            if (!active()) return;
            if (!filled?.ok) throw new Error(filled?.error || 'Code insertion failed.');
            if (!(await waitWhilePaused(runId))) return;
            const verified = await read();
            if (!active()) return;
            const current = getAutomationContext();
            const normCode = s => String(s || '').replace(/\r\n?/g, '\n');
            const isVirtualMonaco = !webProject && typeof document?.querySelector === 'function'
                && Boolean(document.querySelector(question.editorSelector)?.matches?.('.monaco-editor'))
                && !window.monaco?.editor?.getEditors?.().length;
            if (!verified?.ok || (!isVirtualMonaco && normCode(verified.value) !== normCode(code)) || getAuthorizedQuestion(current)?.signature !== question.signature) throw new Error('Editor or question changed before submission.');
            if (!submitAfterFill) {
                automation.error = '';
                stopAutomation('SELECTED');
                if (typeof showAutomationNotice === 'function') showAutomationNotice('Code inserted without submitting. Review and submit manually.');
                return true;
            }
            const submit = window.BrowserAssistantCoding.getSubmit(document);
            if (!submit) {
                const runBtn = window.BrowserAssistantCoding.getRun?.(document);
                if (runBtn && automationPolicy.canExecute('click', current)) {
                    runBtn.click();
                    automation.error = '';
                    automation.completed += 1;
                    if (!automation.batch) stopAutomation('COMPLETED');
                    if (typeof showAutomationNotice === 'function') showAutomationNotice('Optimal code pasted directly into editor and test run started.');
                    return true;
                }
                automation.error = '';
                stopAutomation('SELECTED');
                if (typeof showAutomationNotice === 'function') showAutomationNotice('Optimal code pasted directly into editor; submit manually when ready.');
                return true;
            }
            if (!automationPolicy.canExecute('submit', current)) throw new Error('Code filled. Submission is disabled by target policy.');
            const previousResult = window.BrowserAssistantCoding.getResult(document);
            let resultChanged = false;
            if (webProject && typeof MutationObserver !== 'undefined') {
                const result = document.querySelector('#submitResultContainer');
                if (result?.parentElement) {
                    resultObserver = new MutationObserver(records => {
                        if (records.some(record => (record.target as Element).closest?.('#submitResultContainer')
                            || [...record.addedNodes, ...record.removedNodes].some(node => (node as Element).id === 'submitResultContainer'))) resultChanged = true;
                    });
                    resultObserver.observe(result.parentElement, { childList: true, subtree: true, characterData: true });
                }
            }
            const submissionUrl = window.location.href;
            automation.state = 'SUBMITTING'; updateAutomationUI();
            submit.click();
            automation.state = 'WAITING_FOR_RESULT'; updateAutomationUI();
            const deadline = Date.now() + 60000;
            let sawPending = !previousResult;
            while (Date.now() < deadline) {
                if (!(await waitWhilePaused(runId))) return;
                if (window.location.href !== submissionUrl) throw new Error('Page changed while waiting for the coding result.');
                const afterSubmit = getAuthorizedQuestion();
                // Submissions replaces Description on this portal. Result detection
                // must continue even when the original prompt is no longer mounted.
                if (afterSubmit && afterSubmit.signature !== question.signature) throw new Error('Question changed while waiting for the coding result.');
                const status = window.BrowserAssistantCoding.getResult(document);
                if (!status) sawPending = true;
                if (sawPending || resultChanged || status !== previousResult) {
                    if (status === 'failed') {
                        if (repairAttempt >= 2) throw new Error('Tests still fail after two automatic repairs. Review the latest judge feedback.');
                        const feedback = window.BrowserAssistantCoding.getFailureFeedback(document);
                        if (!feedback) throw new Error('Tests failed, but readable judge feedback was not available.');
                        automation.state = 'REPAIRING_CODE'; updateAutomationUI();
                        const description = window.BrowserAssistantCoding.getDescriptionTab(document);
                        description?.click();
                        const repairDeadline = Date.now() + 15000;
                        while (Date.now() < repairDeadline) {
                            if (!(await waitWhilePaused(runId))) return;
                            if (window.location.href !== submissionUrl) throw new Error('Page changed before repair.');
                            const restored = getAuthorizedQuestion();
                            if (restored?.signature === question.signature) {
                                return await runCodingAutomation(restored, runId, repairAttempt + 1, feedback, starter);
                            }
                            await new Promise(resolve => setTimeout(resolve, 250));
                        }
                        throw new Error('Could not reopen the original description for code repair.');
                    }
                    if (status === 'passed') { automation.completed += 1; if (!automation.batch) stopAutomation('COMPLETED'); return true; }
                }
                await new Promise(resolve => setTimeout(resolve, 250));
            }
            throw new Error('Code submitted; success was not confirmed. Check the judge result.');
        } catch (error) {
            if (!active()) return;
            automation.error = error.message;
            stopAutomation('PAUSED');
        } finally {
            resultObserver?.disconnect();
        }
    }

    const CODING_BATCH_KEY = 'browserAssistantCodingBatch';

    function codingQuestionPath(value, baseUrl) {
        if (!value) return '';
        try { return new URL(value, baseUrl).pathname.replace(/\/$/, ''); }
        catch { return ''; }
    }

    function rememberCompletedCodingQuestion(batch) {
        batch.done ||= [];
        batch.doneUrls ||= [];
        if (batch.title && !batch.done.includes(batch.title)) batch.done.push(batch.title);
        const path = codingQuestionPath(batch.questionUrl, batch.listUrl);
        if (path && !batch.doneUrls.includes(path)) batch.doneUrls.push(path);
    }

    function wasCompletedCodingQuestion(batch, row) {
        const titleSeen = (batch.done || []).includes(row.title);
        const rowPath = codingQuestionPath(row.href, batch.listUrl);
        const urlSeen = Boolean(rowPath && (batch.doneUrls || []).includes(rowPath));
        return titleSeen || urlSeen;
    }

    async function startCodingBatch(saved = null) {
        const context = getAutomationContext();
        if (context.mode !== 'FULL' || !automationPolicy.canExecute('navigate', context)) return;
        const batch = saved || { origin: location.origin, listUrl: location.href, phase: 'list', done: [], doneUrls: [], completed: 0 };
        batch.done ||= [];
        batch.doneUrls ||= [];
        if (batch.origin !== location.origin) return;
        automation.runId += 1;
        const runId = automation.runId;
        automation.running = true; automation.paused = false; automation.error = '';
        automation.targetId = context.target.id; automation.batch = batch;
        automation.completed = batch.completed;
        if (!directRun) {
            isHidden = false; isCollapsed = false; root.style.display = 'block'; selectedTab = 'qa'; render();
        }
        const persist = phase => {
            batch.phase = phase; batch.updatedAt = Date.now();
            sessionStorage.setItem(CODING_BATCH_KEY, JSON.stringify(batch));
        };
        const waitFor = async (predicate, timeout = 20000) => {
            const deadline = Date.now() + timeout;
            while (Date.now() < deadline) {
                if (!(await waitWhilePaused(runId))) return null;
                const value = predicate();
                if (value) return value;
                // CCBP navigates client-side; short polling keeps the batch
                // moving as soon as its list or next question is rendered.
                await new Promise(resolve => setTimeout(resolve, 125));
            }
            return null;
        };
        const visited = new Set();
        let filterChanges = 0;
        try {
            if (batch.phase === 'busy') throw new Error('Page reloaded during solving/submission. Check the judge result, then restart from the problem list.');
            while (await waitWhilePaused(runId)) {
                if (location.origin !== batch.origin || getAutomationContext().mode !== 'FULL') throw new Error('Batch left its starting website.');
                if (batch.phase === 'question' || batch.phase === 'return') {
                    if (batch.phase === 'question') {
                    automation.state = 'LOADING_QUESTION'; updateAutomationUI();
                    const question = await waitFor(() => {
                        const found = getAuthorizedQuestion();
                        const matches = window.BrowserAssistantCodingBatch.matchesQuestion?.(found, batch, location.href)
                            ?? (found?.type === 'code' && normalizeAutomationText(found.text).toLowerCase().includes(batch.title.toLowerCase()));
                        return matches ? found : null;
                    });
                    if (!automation.running || automation.runId !== runId) return;
                    if (!question) throw new Error(window.BrowserAssistantCoding.getDetectionError() || 'Selected coding question did not load or its title did not match.');
                    persist('busy');
                    const passed = await runCodingAutomation(question, runId);
                    if (!passed || !automation.running || automation.runId !== runId) return;
                    // Keep both title and URL. CCBP may leave a newly accepted
                    // item marked "In Progress" briefly after returning to the
                    // list, so status alone is not enough to prevent a retry.
                    rememberCompletedCodingQuestion(batch); batch.completed = automation.completed;
                    }
                    persist('list');
                    automation.state = 'RETURNING_TO_LIST'; automation.pendingNavigation = true; updateAutomationUI();
                    const back = window.BrowserAssistantCodingBatch.getBackControl(document, batch.listUrl);
                    if (!back) throw new Error('Accepted. Question Bank Back button was not found; return to the list to continue.');
                    back.click();
                    let saveConfirmed = false;
                    const returned = await waitFor(() => {
                        if (location.pathname.replace(/\/$/, '') === new URL(batch.listUrl).pathname.replace(/\/$/, '')
                            && window.BrowserAssistantCodingBatch.pageRange(document)) return true;
                        const yes = window.BrowserAssistantCodingBatch.getSaveBeforeLeaving?.(document);
                        if (yes && !saveConfirmed) {
                            saveConfirmed = true;
                            automation.state = 'SAVING_BEFORE_LEAVING'; updateAutomationUI();
                            yes.click();
                        }
                        return false;
                    });
                    if (!automation.running || automation.runId !== runId) return;
                    if (!returned) throw new Error('Accepted. Back was clicked, but the problem list did not load.');
                    visited.clear(); batch.title = ''; persist('list');
                    continue;
                }
                automation.state = 'FINDING_UNSOLVED'; updateAutomationUI();
                const listReady = await waitFor(() => location.pathname.replace(/\/$/, '') === new URL(batch.listUrl).pathname.replace(/\/$/, '')
                    && window.BrowserAssistantCodingBatch.pageRange(document));
                if (!automation.running || automation.runId !== runId) return;
                if (!listReady) throw new Error('Problem list or pagination count did not load.');
                const filterStep = window.BrowserAssistantCodingBatch.courseFilterStep?.(document);
                if (filterStep?.error) throw new Error(filterStep.error);
                if (filterStep?.control) {
                    if (++filterChanges > 20) throw new Error('Course filters are not updating. Check the filter selection and restart.');
                    automation.state = 'FILTERING_COURSES'; updateAutomationUI();
                    filterStep.control.click();
                    await new Promise(resolve => setTimeout(resolve, 750));
                    continue;
                }
                const rows = window.BrowserAssistantCodingBatch.rows(document);
                const next = rows.find(row => !wasCompletedCodingQuestion(batch, row));
                if (next) {
                    batch.title = next.title; batch.questionUrl = next.href || null; persist('question');
                    automation.state = 'OPENING_QUESTION'; automation.pendingNavigation = true; updateAutomationUI();
                    if (window.BrowserAssistantCodingBatch.openQuestion) window.BrowserAssistantCodingBatch.openQuestion(next);
                    else next.action.click();
                    continue;
                }
                const key = window.BrowserAssistantCodingBatch.pageKey(document);
                if (visited.has(key)) throw new Error('Pagination repeated the same problem list.');
                visited.add(key);
                const range = window.BrowserAssistantCodingBatch.pageRange(document);
                const nextPage = window.BrowserAssistantCodingBatch.nextPage(document);
                if (!nextPage) {
                    if (range && range.end >= range.total) { stopAutomation('COMPLETED'); return; }
                    throw new Error('No Not Attempted or In Progress questions on this page; the next-page control could not be identified.');
                }
                persist('list');
                automation.state = 'NEXT_LIST_PAGE'; automation.pendingNavigation = true; updateAutomationUI();
                nextPage.click();
                const changed = await waitFor(() => {
                    const updated = window.BrowserAssistantCodingBatch.pageRange(document);
                    return updated && updated.start !== range.start;
                });
                if (!automation.running || automation.runId !== runId) return;
                if (!changed) throw new Error('Next problem-list page did not load.');
            }
        } catch (error) {
            if (automation.runId !== runId) return;
            automation.error = error.message; stopAutomation('PAUSED');
        }
    }

    async function resumeCodingBatch() {
        if (typeof isPrivacyPaused === 'function' && isPrivacyPaused()) return false;
        let saved;
        try { saved = JSON.parse(sessionStorage.getItem(CODING_BATCH_KEY) || 'null'); } catch { return false; }
        if (!saved) return false;
        if (saved.origin !== location.origin || !Number.isFinite(saved.updatedAt)
            || saved.updatedAt > Date.now() + 5000 || Date.now() - saved.updatedAt > 120000) {
            sessionStorage.removeItem(CODING_BATCH_KEY); return false;
        }
        await startCodingBatch(saved);
        return true;
    }

    async function runOnlineIdeAutomation(question: AssistantOnlineIdeQuestion, submitAfterFill = true) {
        if (question.solved) {
            stopAutomation('ALREADY_SOLVED');
            return;
        }
        const url = location.href;
        automation.runId += 1;
        const runId = automation.runId;
        automation.running = true;
        automation.paused = false;
        automation.completed = 0;
        automation.error = '';
        automation.codingQuestionText = question.title;
        automation.state = 'OPENING_IDE';
        updateAutomationUI();
        const current = () => location.href === url && automation.runId === runId;
        async function openOnlineIde() {
            let ide = await safeSendMessage({action:'focusOnlineIde'});
            if (!(await waitWhilePaused(runId)) || !current()) return;
            if (!ide?.found) {
                const fresh = window.BrowserAssistantCoding.getOnlineIdeQuestion(document, location);
                if (!fresh || fresh.text !== question.text || fresh.workspace !== question.workspace) throw new Error('The IDE question changed before opening.');
                fresh.button.click();
                const deadline = Date.now() + 120000;
                do {
                    if (!(await waitWhilePaused(runId)) || !current()) return;
                    ide = await safeSendMessage({action:'focusOnlineIde'});
                    if (ide?.found || Date.now() >= deadline) break;
                    await new Promise(resolve => setTimeout(resolve, 500));
                } while (!ide?.found && Date.now() < deadline);
            }
            return ide;
        }
        try {
            if (!question.workspace) throw new Error('The portal must provide one unambiguous IDE submit command.');
            if (question.targetFileAmbiguous) throw new Error('The question requires several JavaScript files. Review its file instructions before continuing; automatic IDE editing supports one target file.');
            if (question.targetFileUnsupported) throw new Error('The question names a nested path or unsupported JavaScript filename. Review its file instructions before continuing; automatic IDE editing supports one JavaScript file in the question folder.');
            const token = crypto.randomUUID();
            const target = {workspace:question.workspace,token};
            const ide = await openOnlineIde();
            if (!(await waitWhilePaused(runId)) || !current()) return;
            if (!ide?.found) throw new Error('The matching IDE did not open within two minutes. Open it from the portal, then retry.');
            automation.state = 'READING_IDE_FILE';
            updateAutomationUI();
            const inspectDeadline = Date.now() + 120000;
            let inspected;
            do {
                if (!(await waitWhilePaused(runId)) || !current()) return;
                inspected = await safeSendMessage({action:'inspectOnlineIde',...target,targetFile:question.targetFile});
                if (!inspected?.retry) break;
                await new Promise(resolve=>setTimeout(resolve,1000));
            } while (Date.now() < inspectDeadline);
            if (!current()) return;
            if (inspected?.alreadyPassed) {stopAutomation('ALREADY_SOLVED'); return;}
            const targetFile = inspected?.targetFile;
            if (!inspected?.ok || typeof targetFile !== 'string' || targetFile !== targetFile.trim()
                || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\.js$/.test(targetFile)
                || targetFile.includes('..') || typeof inspected.source !== 'string'
                || new TextEncoder().encode(inspected.source).length > 12000
                || (question.targetFile && targetFile !== question.targetFile)) {
                throw new Error(inspected?.error || 'The correct JavaScript file could not be identified. Select its Explorer file, then retry.');
            }
            const expected = inspected.source;
            automation.state = 'PREPARING_CODE';
            updateAutomationUI();
            const response = await apiRequest('/solve', 'POST', {
                url, practice_type:'code', language:'javascript', review_before_submit:true,
                text: `${question.text}\n\nThe verified target file in the online Node.js IDE is ${targetFile}. Generate the complete source for that file only. Follow the exact file paths, output messages, APIs and module format stated in the question. Do not add Express routes, database operations or module.exports unless the question requires them. Preserve any required interfaces and the existing CommonJS or ES module style.\nCurrent code:\n${expected}`,
            });
            if (!(await waitWhilePaused(runId)) || !current()) return;
            if (!response?.ok) throw window.BrowserAssistantAnswerRequests.failure(response);
            const solutions = JSON.parse(response.data.results);
            if (!Array.isArray(solutions) || solutions.length !== 1 || solutions[0].type !== 'code'
                || typeof solutions[0].code !== 'string' || !solutions[0].code.trim()) {
                throw new Error(`The server did not return a complete ${targetFile} solution.`);
            }
            const solution = solutions[0];
            if (solution.language && solution.language !== 'javascript') throw new Error('The IDE solution did not use the required JavaScript language.');
            let instructions = `Copy into ${targetFile} in the matching IDE tab, then save.`;
            const context = getAutomationContext();
            if (submitAfterFill && ide?.found && question.workspace && response.data.code_reviewed === true
                && automationPolicy.canExecute('fill',context) && automationPolicy.canExecute('submit',context)) {
                automation.state = 'WAITING_FOR_IDE';
                updateAutomationUI();
                const deadline = Date.now() + 120000;
                let launched;
                do {
                    if (!(await waitWhilePaused(runId)) || !current()) return;
                    launched = await safeSendMessage({action:'runOnlineIde',...target,targetFile,expected,code:solution.code});
                    if (!launched?.retry) break;
                    await new Promise(resolve=>setTimeout(resolve,1000));
                } while (Date.now() < deadline);
                if (!current()) return;
                if (launched?.alreadyPassed) {stopAutomation('ALREADY_SOLVED'); return;}
                if (launched?.started) {
                    automation.state = 'WAITING_FOR_IDE_GRADING';
                    updateAutomationUI();
                    const resultDeadline = Date.now() + 240000;
                    while (current() && Date.now() < resultDeadline) {
                        if (!(await waitWhilePaused(runId)) || !current()) return;
                        const result = await safeSendMessage({action:'onlineIdeStatus',...target});
                        if (!current()) return;
                        if (result?.done) {
                            if (result.passed) automation.completed = 1;
                            else if (result.saveUnconfirmed) automation.error = `Code was written to ${targetFile}, but the saved file did not match. Check that file and save before running it.`;
                            else automation.error = result.submitted ? 'Grading finished. Review the test results in the IDE.' : 'The IDE command finished without a confirmed submission. Check the terminal.';
                            stopAutomation(result.passed ? 'COMPLETED' : 'CHECK_IDE_RESULT');
                            return;
                        }
                        if (result?.ok === false && !result.retry) break;
                        await new Promise(resolve=>setTimeout(resolve,1000));
                    }
                    if (current()) {
                        automation.error = 'The command was sent. Check its result in the IDE terminal.';
                        stopAutomation('CHECK_IDE_RESULT');
                    }
                    return;
                }
                if (launched?.error) instructions = `${launched.error} ${instructions}`;
            }
            stopAutomation('CODE_READY');
            displayResults([{...solution, title:targetFile, approach:[instructions, solution.approach].filter(Boolean).join(' ')}], response.data.provider);
        } catch (error) {
            if (current()) { automation.error = error.message; stopAutomation('ERROR'); }
        } finally {
            if (automation.runId === runId) stopAutomation('STOPPED');
        }
    }

    async function continueAfterUnverifiedQuestion(question, runId, reason, allowSkip = true) {
        if (!(await waitWhilePaused(runId))) return false;
        const initial = getAutomationContext();
        const adapter = getAutomationAdapter(initial);
        if (!adapter || initial.target.id !== automation.targetId) {
            stopAutomation('UNAUTHORIZED');
            return false;
        }
        const fresh = getAuthorizedQuestion(initial);
        const sameQuestion = fresh?.signature === question.signature && hasSameQuestionOptions(question, fresh);
        const practice = initial.target.id === 'ccbp-learning-practice'
            && /^\/(?:default-question|primitive-coding(?:-review)?)\/practice\//.test(location.pathname);
        const hasDraft = fresh?.input?.value?.trim() || fresh?.options.some(option => option.isSelected?.() || option.input?.checked);
        if (allowSkip && !automation.retriedDeferredQuestions?.has(question.signature)
            && practice && sameQuestion && !hasDraft && question.type !== 'ordering'
            && !adapter.isSaving?.(document) && !adapter.getSubmittedAdvance?.(document)
            && automationPolicy.canExecute('click', initial) && automationPolicy.canExecute('validate', initial)) {
            let skip = adapter.getPracticeSkip?.(document, fresh);
            for (let attempt = 0; !skip && attempt < 40; attempt++) {
                const pendingSkip = document.querySelector<HTMLButtonElement>('#skipButton');
                if (!pendingSkip?.isConnected || !pendingSkip.disabled
                    || !pendingSkip.getClientRects().length || pendingSkip.closest('#assistant-root')) break;
                automation.state = 'WAITING_FOR_SKIP';
                automation.error = `${reason} Waiting for the practice Skip control to become available.`;
                updateAutomationUI();
                await new Promise(resolve => setTimeout(resolve, 300));
                if (!(await waitWhilePaused(runId))) return false;
                const currentContext = getAutomationContext();
                const currentQuestion = getAuthorizedQuestion(currentContext);
                if (currentContext.mode !== 'FULL' || currentContext.target.id !== initial.target.id
                    || getAutomationAdapter(currentContext)?.id !== adapter.id
                    || !automationPolicy.canExecute('click', currentContext)
                    || !automationPolicy.canExecute('validate', currentContext)
                    || !hasSameQuestionOptions(question, currentQuestion)
                    || currentQuestion?.signature !== question.signature
                    || currentQuestion.input?.value?.trim()
                    || currentQuestion.options.some(option => option.isSelected?.() || option.input?.checked)
                    || adapter.isSaving?.(document) || adapter.getSubmittedAdvance?.(document)) break;
                skip = adapter.getPracticeSkip?.(document, currentQuestion);
            }
            if (skip) {
                automation.state = 'DEFERRING_QUESTION';
                automation.error = reason;
                automation.pendingNavigation = true;
                updateAutomationUI();
                skip.click();
                const transition = await waitForPracticeTransition(question.signature, runId);
                if (!automation.running || automation.runId !== runId) return false;
                automation.pendingNavigation = false;
                if (transition === 'next' || transition === 'complete') {
                    automation.deferredQuestions.add(question.signature);
                    automation.error = '';
                    return true;
                }
            }
        }

        automation.state = 'WAITING_FOR_REVIEW';
        automation.error = `${reason} Use the page controls to review and move to the next question. Automation will continue here.`;
        updateAutomationUI();
        while (await waitWhilePaused(runId)) {
            if (automation.state !== 'WAITING_FOR_REVIEW') {
                automation.state = 'WAITING_FOR_REVIEW';
                updateAutomationUI();
            }
            const context = getAutomationContext();
            const currentAdapter = getAutomationAdapter(context);
            if (context.mode !== 'FULL' || context.target.id !== initial.target.id || currentAdapter?.id !== adapter.id) {
                stopAutomation('UNAUTHORIZED');
                return false;
            }
            const blocked = currentAdapter.getBlockingReason?.(document);
            if (blocked) {
                automation.error = blocked;
                stopAutomation('PAUSED');
                return false;
            }
            if (!currentAdapter.isSaving?.(document)) {
                const current = getAuthorizedQuestion(context);
                if (currentAdapter.getSubmittedAdvance?.(document) || currentAdapter.isComplete(document)
                    || (current && current.signature !== question.signature && !hasSameQuestionOptions(question, current))) {
                    automation.error = '';
                    return true;
                }
            }
            await new Promise(resolve => setTimeout(resolve, 300));
        }
        return false;
    }

    async function solveCompoundQuestion(compound, runId, adapter, submitAfterFill = true) {
        const url = location.href;
        const freeResponse = compound.type === 'compound-short-answer';
        const findCurrent = (position) => {
            const context = getAutomationContext();
            if (location.href !== url || context.target.id !== automation.targetId
                || !automationPolicy.canExecute(freeResponse ? 'fill' : 'select', context)
                || !automationPolicy.canExecute('validate', context)) return null;
            const fresh = getAuthorizedQuestion(context);
            if (fresh?.signature !== compound.signature) return null;
            const group = fresh.compoundQuestions[position];
            if (!group || group.input?.disabled || group.input?.readOnly
                || group.options.some(option => option.disabled)) return null;
            return group;
        };
        const answers: (string | number | number[])[] = [];
        for (let position = 0; position < compound.compoundQuestions.length; position++) {
            if (!(await waitWhilePaused(runId))) return null;
            const question = findCurrent(position);
            if (!question) throw new Error('A linked question changed or is already locked. Review it on the page.');
            automation.state = 'SOLVING'; updateAutomationUI();
            const keyword = question.requiredWord;
            const multiple = question.selectionType === 'multiple';
            const choiceFormat = multiple ? 'Select ALL correct options.' : 'Question format: select one answer.';
            const format = freeResponse ? (keyword ? (question.unboundedKeyword ? `Question format: phrase including the given word ${keyword}.` : `Question format: 2 to 5 words including the given word ${keyword}.`) : 'Question format: one word.')
                : `${choiceFormat}\n${question.options.map((option, index) => `${String.fromCharCode(65 + index)}. ${option.text}`).join('\n')}`;
            const prompt = `Reading context:\n${compound.compoundContext || ''}\n\nAnswer only this question: ${question.text}\n${format}`;
            const response = await window.BrowserAssistantAnswerRequests.run({
                request: () => apiRequest('/solve', 'POST', {
                    text: prompt, url, practice_type: 'mcq', verify_answer: true, require_answer_agreement: true,
                }),
                active: () => automation.running && automation.runId === runId,
                ready: () => waitWhilePaused(runId),
                current: () => Boolean(findCurrent(position)),
                onRetry: ({attempt, attempts, message}) => {
                    automation.state = 'RETRYING_REQUEST';
                    automation.error = `Temporary answer service issue. Retrying ${attempt}/${attempts}: ${message}`;
                    updateAutomationUI();
                },
                sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
            });
            if (!response) return null;
            if (response.data?.answer_agreement !== true) throw new Error('Update and restart the Browser Assistant backend to verify linked answers.');
            if (multiple && response.data.selection_set_verified !== true) throw new Error('The complete linked checkbox answer could not be verified.');
            let results;
            try { results = JSON.parse(response.data.results); } catch { throw new Error('The answer service returned invalid linked-question data.'); }
            if (!Array.isArray(results) || results.length !== 1 || results[0]?.type !== 'mcq') {
                throw new Error('Expected one verified answer for each linked question.');
            }
            if (freeResponse) {
                const value = results[0].answer;
                const words = typeof value === 'string' ? value.trim().split(/\s+/) : [];
                if (!words.every(word => /^\p{L}+(?:['’\-]\p{L}+)*$/u.test(word))
                    || (keyword ? words.length < (question.unboundedKeyword ? 1 : 2) || words.length > (question.unboundedKeyword ? 100 : 5) || !words.some(word => word.toLowerCase() === keyword.toLowerCase())
                        : words.length !== 1)) {
                    throw new Error(`Blank ${position + 1} requires ${keyword ? `${question.unboundedKeyword ? 'a phrase' : 'two to five words'} including ${keyword}` : 'one word'}. Review the answer before submitting.`);
                }
                answers.push(words.join(' '));
            } else {
                const indexes = answerIndexesFromResult(results, question);
                if (!indexes.length || (!multiple && indexes.length !== 1)) {
                    throw new Error('The verified answer did not match this linked question’s displayed options.');
                }
                answers.push(multiple ? indexes : indexes[0]);
            }
        }
        automation.error = ''; automation.state = freeResponse ? 'FILLING' : 'SELECTING'; updateAutomationUI();
        for (const [position, answer] of answers.entries()) {
            if (!(await waitWhilePaused(runId))) return null;
            const question = findCurrent(position);
            if (!question) throw new Error('A linked answer field or option disappeared.');
            if (freeResponse) {
                if (question.input.value !== answer) fillPracticeField(question.input, answer);
            } else if (Array.isArray(answer)) {
                for (const [index, option] of question.options.entries()) {
                    if (Boolean(option.isSelected?.() || option.input?.checked) !== answer.includes(index)) {
                        (option.input || option.control)?.click();
                    }
                }
            } else {
                const option = question.options[Number(answer)];
                if (!(option.isSelected?.() || option.input?.checked)) (option.input || option.control)?.click();
            }
            let selected = false;
            for (let attempt = 0; attempt < 50; attempt++) {
                if (!(await waitWhilePaused(runId))) return null;
                const current = findCurrent(position);
                if (current && linkedAnswerMatches(current, answer)) { selected = true; break; }
                await new Promise(resolve => setTimeout(resolve, 50));
            }
            if (!selected) throw new Error(`The answer could not be entered for linked question ${position + 1}. Review the group before submitting.`);
        }
        if (!submitAfterFill) return { selectedOnly: true };
        return waitForQuestionSubmit(compound, runId, adapter, null, '', answers);
    }

    async function submitPracticeAnswer(question, button, runId, adapter) {
        automation.state = 'SUBMITTING'; updateAutomationUI();
        automation.processed.add(question.signature);
        button.click();
        automation.state = 'WAITING_FOR_NEXT'; updateAutomationUI();
        let transition = await waitForAdvanceOrTransition(question.signature, runId, adapter);
        if (!automation.running || automation.runId !== runId) return false;
        if ((transition as { proceed?: HTMLElement })?.proceed) {
            automation.state = 'OPENING_COURSE';
            automation.pendingNavigation = true;
            updateAutomationUI();
            saveCourseResume('course', (transition as { context: AssistantContext }).context, {
                currentTitle: adapter.getCurrentPracticeTitle?.(document) || '',
            });
            (transition as { proceed: HTMLElement }).proceed.click();
            return false;
        }
        if ((transition as { advance?: HTMLElement })?.advance) {
            if (!automationPolicy.canExecute('click', (transition as { context: AssistantContext }).context)) {
                automation.error = 'Target policy does not permit Next.'; stopAutomation('UNAUTHORIZED'); return false;
            }
            (transition as { advance: HTMLElement }).advance.click();
            transition = await waitForPracticeTransition(question.signature, runId);
            if (!automation.running || automation.runId !== runId) return false;
        }
        if (transition === 'next' || transition === 'complete') {
            automation.completed += 1;
            automation.deferredQuestions.delete(question.signature);
        }
        if (transition === 'complete') {
            stopAutomation(automation.deferredQuestions.size ? 'REVIEW_NEEDED' : 'COMPLETED');
        } else if (transition !== 'next') {
            automation.error = (transition as { blocked?: string })?.blocked || 'Next question did not appear in time.';
            stopAutomation('PAUSED');
        }
        return transition === 'next';
    }

    async function startPracticeAutomation() {
        const singleQuestion = typeof automation !== 'undefined' && Boolean(automation.singleQuestion);
        const selectOnly = typeof automation !== 'undefined' && Boolean(automation.selectOnly);
        const resetSingleFlags = () => {
            if (typeof automation !== 'undefined') {
                automation.singleQuestion = false;
                automation.selectOnly = false;
            }
        };
        if (window.BrowserAssistantJournal?.matches()) {
            if (selectOnly) {
                resetSingleFlags();
                automation.state = 'PAUSED';
                automation.error = 'Journal automation submits when ready. Use Alt + A or Alt + Shift + J on journal pages.';
                updateAutomationUI();
                if (typeof showAutomationNotice === 'function') showAutomationNotice(automation.error);
                return;
            }
            resetSingleFlags();
            await window.BrowserAssistantJournal.start(); updateAutomationUI(); return;
        }
        if (window.location.origin === 'https://learning.ccbp.in' && window.location.pathname === '/') {
            resetSingleFlags();
            automation.state = 'OPEN_PRACTICE';
            automation.error = 'Open a practice or quiz question first. Mentor feedback on the Home page is not a quiz.';
            updateAutomationUI();
            return;
        }
        if (typeof isPortalLoginPage === 'function' && isPortalLoginPage()) {
            resetSingleFlags();
            automation.state = 'PAUSED';
            automation.error = 'Sign in on the portal first, then click Start automation.';
            updateAutomationUI();
            return;
        }
        // A question opened by the user uses the one-question solver below.
        // Only an explicit Start on the problem list begins a filtered batch.
        // Do not enter the batch's return phase before solving this question.
        if (window.location.pathname.replace(/\/$/, '') === '/problems-set') {
            if (singleQuestion) {
                resetSingleFlags();
                automation.state = 'OPEN_PRACTICE';
                automation.error = 'Open a coding question first before using single-question shortcuts.';
                updateAutomationUI();
                if (typeof showAutomationNotice === 'function') showAutomationNotice(automation.error);
                return;
            }
            await startCodingBatch(); return;
        }
        const initialContext = getAutomationContext();
        const adapter = getAutomationAdapter(initialContext);
        if (initialContext.mode !== 'FULL' || !adapter) {
            resetSingleFlags();
            automation.state = 'UNAUTHORIZED';
            automation.error = 'This origin or page is not authorized.';
            updateAutomationUI();
            return;
        }
        const onlineIde = window.BrowserAssistantCoding?.getOnlineIdeQuestion?.(document, location);
        if (onlineIde && automationPolicy.canExecute('navigate', initialContext)) {
            await runOnlineIdeAutomation(onlineIde, !selectOnly);
            return;
        }
        // Course instruction pages have no options yet. Start the selected
        // practice first, then resume when its first question is available.
        const waitingForInstructor = initialContext.target.id === 'ccbp-learning-practice'
            && adapter.isWaitingForInstructor?.(document);
        if (!singleQuestion && !waitingForInstructor && !getAuthorizedQuestion(initialContext)) {
            const startPractice = adapter.getStartPractice?.(document);
            if (startPractice && automationPolicy.canExecute('navigate', initialContext)) {
                resetSingleFlags();
                automation.state = 'STARTING_PRACTICE';
                automation.targetId = initialContext.target.id;
                updateAutomationUI();
                saveCourseResume('solve', initialContext);
                startPractice.click();
                setTimeout(() => { void resumeAuthorizedQaAfterNavigation(); }, 900);
                return;
            }
        }
        automation.runId += 1;
        const runId = automation.runId;
        automation.running = true;
        automation.paused = false;
        automation.error = '';
        automation.completed = 0;
        automation.deferredQuestions = new Set();
        automation.retriedDeferredQuestions = new Set();
        automation.targetId = initialContext.target.id;
        automation.pendingNavigation = false;
        automation.currentSignature = null;
        automation.processed.clear();
        let changedQuestionRetries = 0;
        updateAutomationUI();

        while (automation.running && automation.runId === runId) {
            if (!(await waitWhilePaused(runId))) break;
            const context = getAutomationContext();
            const currentAdapter = getAutomationAdapter(context);
            if (context.mode !== 'FULL' || currentAdapter?.id !== adapter.id) { stopAutomation('UNAUTHORIZED'); break; }
            if (context.target.id === 'ccbp-learning-practice' && currentAdapter.isWaitingForInstructor?.(document)) {
                if (await waitForReadableQuestion(runId)) continue;
                if (!automation.running || automation.runId !== runId) break;
                automation.error = questionDetectionError();
                stopAutomation('PAUSED'); break;
            }
            const blocked = currentAdapter.getBlockingReason?.(document);
            if (blocked) { automation.error = blocked; stopAutomation('PAUSED'); break; }
            if (currentAdapter.isSaving?.(document)) {
                automation.state = 'WAITING_FOR_SAVE'; updateAutomationUI();
                await new Promise(resolve => setTimeout(resolve, 100));
                continue;
            }
            const finalSubmit = currentAdapter.getFinalQuizSubmit?.(document);
            if (finalSubmit && !selectOnly && getAuthorizedQuestion(context)?.compoundSubmit !== finalSubmit) {
                const submitted = await submitCompletedQuiz(finalSubmit, currentAdapter, runId);
                if (!automation.running || automation.runId !== runId) break;
                if (!submitted) automation.error = 'Final Submit was clicked; the portal did not show a submission confirmation. Check its status.';
                stopAutomation(submitted ? 'COMPLETED' : 'PAUSED');
                break;
            }
            if (currentAdapter.isWaitingForParticipants?.(document)) {
                automation.state = 'WAITING_FOR_CLASS'; updateAutomationUI();
                await new Promise(resolve => setTimeout(resolve, 250));
                continue;
            }
            const submittedAdvance = currentAdapter.getSubmittedAdvance?.(document);
            if (submittedAdvance && !singleQuestion) {
                if (!automationPolicy.canExecute('click', context)) {
                    automation.error = 'Target policy does not permit Next.'; stopAutomation('UNAUTHORIZED'); break;
                }
                const previousSignature = getAuthorizedQuestion(context)?.signature || automation.currentSignature;
                automation.state = 'OPENING_NEXT_QUESTION'; updateAutomationUI();
                submittedAdvance.click();
                const transition = await waitForPracticeTransition(previousSignature, runId);
                if (!automation.running || automation.runId !== runId) break;
                if (transition === 'next' || transition === 'complete') {
                    automation.completed += 1;
                    automation.deferredQuestions.delete(previousSignature);
                }
                if (transition === 'complete') { stopAutomation(automation.deferredQuestions.size ? 'REVIEW_NEEDED' : 'COMPLETED'); break; }
                if (transition !== 'next') {
                    automation.error = (transition as { blocked?: string })?.blocked || 'Next question did not appear after the submitted answer.'; stopAutomation('PAUSED'); break;
                }
                continue;
            }
            if (currentAdapter.isComplete(document)) {
                if (automation.deferredQuestions.size) {
                    stopAutomation('REVIEW_NEEDED');
                    break;
                }
                const nextPractice = !singleQuestion ? currentAdapter.getNextPractice?.(document) : null;
                if (!nextPractice) { stopAutomation('COMPLETED'); break; }
                if (!automationPolicy.canExecute('navigate', context) && !automationPolicy.canExecute('click', context)) {
                    stopAutomation('COMPLETED');
                    break;
                }
                automation.state = 'OPENING_NEXT_PRACTICE';
                automation.pendingNavigation = true;
                updateAutomationUI();
                const previousUrl = window.location.href;
                try {
                    sessionStorage.setItem(AUTO_RESUME_KEY, JSON.stringify({ targetId: automation.targetId, fromUrl: previousUrl, createdAt: Date.now() }));
                } catch { /* Resuming after a full page navigation is optional. */ }
                nextPractice.click();
                if (!(await waitForNextPracticeQuestion(previousUrl, runId))) {
                    automation.error = 'Next practice did not load in time.';
                    stopAutomation('PAUSED');
                    break;
                }
                continue;
            }
            automation.state = 'DETECTING'; updateAutomationUI();
            let question = getAuthorizedQuestion(context);
            if (!question) question = await waitForReadableQuestion(runId);
            if (!automation.running || automation.runId !== runId) break;
            if (!question) {
                automation.error = questionDetectionError();
                stopAutomation('PAUSED'); break;
            }
            if (question.type === 'code') { await runCodingAutomation(question, runId, 0, '', null, !selectOnly); break; }
            if (automation.deferredQuestions.has(question.signature)) {
                automation.currentSignature = question.signature;
                if (automation.retriedDeferredQuestions.has(question.signature)) {
                    if (await continueAfterUnverifiedQuestion(question, runId, 'The answer could not be verified after retrying.', false)) continue;
                    break;
                }
                automation.retriedDeferredQuestions.add(question.signature);
            }
            if (automation.processed.has(question.signature)) { automation.error = 'Repeated question detected.'; stopAutomation('PAUSED'); break; }
            automation.currentSignature = question.signature;
            if (question.compoundQuestions) {
                try {
                    const ready = await solveCompoundQuestion(question, runId, currentAdapter, !selectOnly);
                    if (selectOnly && ready && 'selectedOnly' in ready && ready.selectedOnly) {
                        if (typeof showAutomationNotice === 'function') showAutomationNotice('Answers selected without submitting. Review and submit manually.');
                        stopAutomation('SELECTED');
                        break;
                    }
                    if (ready && 'button' in ready && ready.button && automation.running && automation.runId === runId
                        && await submitPracticeAnswer(question, ready.button, runId, currentAdapter)) {
                        if (singleQuestion) {
                            if (automation.running && automation.runId === runId) stopAutomation('COMPLETED');
                            break;
                        }
                        continue;
                    }
                } catch (error) {
                    if (automation.running && automation.runId === runId) {
                        automation.error = error.message || 'Linked questions could not be completed.';
                        stopAutomation('PAUSED');
                    }
                }
                break;
            }
            automation.state = 'SOLVING'; updateAutomationUI();
            const requireClassQuizAgreement = location.origin === 'https://learning.ccbp.in'
                && question.selectionType === 'single' && typeof isClassQuizRoute === 'function'
                && isClassQuizRoute(location.pathname);
            const requireCodeQuestionAgreement = location.origin === 'https://learning.ccbp.in'
                && question.selectionType === 'single'
                && (Boolean(document.querySelector('.ace_editor,.monaco-editor,.CodeMirror'))
                    || /\b(?:pseudo[\s-]*code|time complexity|space complexity)\b/i.test(question.text));
            let response;
            try {
                let requestText = question.text;
                if (question.type === 'ordering') {
                    await checkServer();
                    if (!(await waitWhilePaused(runId))) break;
                    const [major, minor, patch] = backendVersion.split('.').map(Number);
                    if (major === 1 || (major === 2 && (minor < 9 || (minor === 9 && patch < 10)))) {
                        throw new Error(`Drag-and-drop needs backend 2.9.10 or newer. Backend ${backendVersion} is running. Restart it, then start automation again.`);
                    }
                }
                if (location.origin === 'https://learning.ccbp.in' && /^\/primitive-coding(?:-review)?\/(?:practice|quiz)\//.test(location.pathname)
                    && document.querySelector('.ace_editor,.monaco-editor,.CodeMirror')) {
                    const snapshot = await readMcqSnippetSnapshot(question, runId);
                    if (!snapshot?.ok) throw new Error(snapshot?.error || 'Full code snippet could not be read.');
                    if (!(await waitWhilePaused(runId))) break;
                    const fresh = getAuthorizedQuestion();
                    if (!hasSameQuestionOptions(question, fresh)) throw new Error('Question changed while reading the code.');
                    // The snapshot fills option code from full models, not the
                    // rows visible when this question was initially detected.
                    question = fresh;
                    automation.currentSignature = question.signature;
                    question.codeSnapshot = JSON.stringify(snapshot.editorSources || snapshot.sources);
                    requestText = mcqTextWithFullSnippets(question, snapshot);
                }
                const requestBody = {
                    text: `${requestText}\n${question.type === 'short-answer' ? shortAnswerInstruction(question) : 'Question format: ' + (question.selectionType === 'multiple' ? 'select all that apply; return every correct option as "Option A: ...; Option B: ...".' : 'select one answer.')}\n${question.options.map((option, index) => `${String.fromCharCode(65 + index)}. ${option.text}`).join('\n')}`,
                    ...(question.type === 'ordering' ? { text: `${requestText}\nReorder ALL items. Return the complete permutation as a JSON array of 1-based item numbers in the answer field (example: [2,1,3]). Check every item appears exactly once.\n${question.options.map((option, index) => `${index + 1}. ${option.text}`).join('\n')}` } : {}),
                    url: window.location.href, practice_type: 'mcq', verify_answer: true,
                    require_answer_agreement: requireClassQuizAgreement || requireCodeQuestionAgreement || question.selectionType === 'multiple' || question.type === 'short-answer',
                };
                const visuals = window.BrowserAssistantQuestionVisuals;
                if (visuals?.nodes(question).length) {
                    automation.state = 'READING_CHART'; updateAutomationUI();
                    await visuals.requireBackend(apiRequest, visuals.nodes(question).length);
                    const snapshot = await visuals.capture(question, safeSendMessage);
                    if (!(await waitWhilePaused(runId))) break;
                    const fresh = getAuthorizedQuestion();
                    if (!hasSameQuestionOptions(question, fresh) || visuals.fingerprint(fresh) !== snapshot.fingerprint) {
                        throw new Error('Question or illustration changed while loading. Please restart.');
                    }
                    question.visualSnapshot = snapshot.fingerprint;
                    automation.state = 'SOLVING'; updateAutomationUI();
                    response = await requestPracticeAnswer(question, runId, '/solve-vision', {
                        image:snapshot.images[0], images:snapshot.images.slice(1),
                        ...requestBody,
                    });
                } else {
                    response = await requestPracticeAnswer(question, runId, '/solve', requestBody);
                }
            } catch (error) {
                if (!automation.running || automation.runId !== runId) break;
                if (/question changed/i.test(error?.message || '')) {
                    changedQuestionRetries++;
                    await new Promise(resolve => setTimeout(resolve, 150));
                    if (!automation.running || automation.runId !== runId) break;
                    if (getAuthorizedQuestion() && changedQuestionRetries < 3) {
                        automation.error = '';
                        continue;
                    }
                    if (getAuthorizedQuestion() && await continueAfterUnverifiedQuestion(
                        question, runId, 'The question kept changing while its answer was being checked.'
                    )) {
                        changedQuestionRetries = 0;
                        continue;
                    }
                }
                automation.error = error.message || 'Local AI server unavailable.';
                if (error.status === 422 || ['answer_unconfirmed', 'vision_unconfirmed', 'provider_budget_exhausted', 'code_review_unconfirmed'].includes(error.code)) {
                    if (requireClassQuizAgreement) {
                        automation.error = `${automation.error} no unconfirmed answer was submitted; review this question manually.`;
                        stopAutomation('PAUSED');
                        break;
                    }
                    if (requireCodeQuestionAgreement) {
                        automation.error = `${automation.error} no unconfirmed answer was submitted; review this question manually.`;
                    }
                    if (await continueAfterUnverifiedQuestion(question, runId, automation.error)) continue;
                } else stopAutomation('ERROR');
                break;
            }
            if (!automation.running || automation.runId !== runId || !response) break;
            changedQuestionRetries = 0;
            automation.error = ''; automation.state = 'SOLVING'; updateAutomationUI();
            if (response.data?.answer_verified !== true) {
                automation.error = 'Answer verification is required. Restart the updated Browser Assistant backend.';
                stopAutomation('PAUSED'); break;
            }
            if ((requireClassQuizAgreement || requireCodeQuestionAgreement) && response.data?.answer_agreement !== true) {
                const reason = `${requireClassQuizAgreement ? 'Classroom quiz' : 'Code question'} answers require independent agreement before selection. Update the backend or review this question manually.`;
                if (requireClassQuizAgreement) {
                    automation.error = reason;
                    stopAutomation('PAUSED'); break;
                }
                if (await continueAfterUnverifiedQuestion(question, runId, reason)) continue;
                break;
            }
            if (question.selectionType === 'multiple' && response.data.selection_set_verified !== true) {
                if (await continueAfterUnverifiedQuestion(question, runId, 'The complete checkbox answer could not be verified.')) continue;
                break;
            }
            let results;
            try { results = JSON.parse(response.data.results); } catch { automation.error = 'AI returned an invalid answer.'; stopAutomation('ERROR'); break; }
            if (!Array.isArray(results) || results.length !== 1 || results[0]?.type !== 'mcq') {
                automation.error = 'Expected one verified answer for the current question.';
                stopAutomation('PAUSED'); break;
            }
            if (question.codeSnapshot) {
                let snapshot;
                try { snapshot = await readMcqSnippetSnapshot(question, runId); } catch { snapshot = null; }
                if (!automation.running || automation.runId !== runId) break;
                if (!snapshot?.ok || JSON.stringify(snapshot.editorSources || snapshot.sources) !== question.codeSnapshot) {
                    automation.error = 'The full code snippet changed while solving. Restart on the current question.';
                    stopAutomation('PAUSED'); break;
                }
            }
            const shortAnswer = question.type === 'short-answer';
            const ordering = question.type === 'ordering';
            const rawAnswer = results?.[0]?.answer;
            const answerText = typeof rawAnswer === 'string' || typeof rawAnswer === 'number' ? String(rawAnswer).trim() : '';
            let answerIndexes = shortAnswer ? (answerText ? [0] : []) : answerIndexesFromResult(results, question);
            if (ordering) {
                try {
                    const order = Array.isArray(rawAnswer) ? rawAnswer : JSON.parse(answerText);
                    answerIndexes = Array.isArray(order) && order.length === question.options.length && new Set(order).size === order.length
                        && order.every(value => Number.isInteger(value) && value >= 1 && value <= order.length) ? order.map(value => value - 1) : [];
                } catch { answerIndexes = []; }
            }
            const currentContext = getAutomationContext();
            let current = getAuthorizedQuestion(currentContext);
            if (question.visualSnapshot && (!current || window.BrowserAssistantQuestionVisuals.fingerprint(current) !== question.visualSnapshot)) {
                automation.error = 'Question illustration changed while solving. No answer was selected.';
                stopAutomation('PAUSED'); break;
            }
            // Syntax highlighting can rewrite a visible code block while the
            // AI call is in flight. The ordered option set is the action
            // target, so keep the safety check focused on it rather than on
            // transient code-block markup.
            if (!answerIndexes.length || !current || !hasSameQuestionOptions(question, current)) {
                automation.error = !answerIndexes.length ? 'The verified answer did not match the displayed options exactly.' : !current ? 'Question controls disappeared while solving.' : 'Question text or options changed while solving. Please retry.';
                if (!answerIndexes.length && current?.signature === question.signature && hasSameQuestionOptions(question, current)) {
                    if (await continueAfterUnverifiedQuestion(question, runId, automation.error)) continue;
                    break;
                }
                stopAutomation('PAUSED'); break;
            }
            if (!automationPolicy.canExecute('select', currentContext) || !automationPolicy.canExecute('validate', currentContext)) { automation.error = 'Target policy does not permit selection or validation.'; stopAutomation('UNAUTHORIZED'); break; }
            automation.state = 'SELECTING'; updateAutomationUI();
            if (ordering) {
                const active = () => automation.running && automation.runId === runId && getAutomationContext().mode === 'FULL';
                const nativeDrag = (prompt, options, from, to) => safeSendMessage({ action: 'orderingDrag', prompt, options, from, to });
                const orderUrl = location.href;
                const applied = await currentAdapter.applyOrder(document, current, answerIndexes, active, nativeDrag);
                if (!automation.running || automation.runId !== runId) break;
                if (!applied) {
                    const visibleQuestion = location.href === orderUrl ? getAuthorizedQuestion() : null;
                    automation.error = orderingReviewMessage(question, answerIndexes, visibleQuestion);
                    stopAutomation('PAUSED'); break;
                }
                const reordered = getAuthorizedQuestion();
                if (!reordered || reordered.text !== question.text || !answerIndexes.every((index, position) => reordered.options[position]?.text === question.options[index].text)) {
                    automation.error = 'Reordered question changed unexpectedly.'; stopAutomation('PAUSED'); break;
                }
                question.signature = reordered.signature;
            }
            if (shortAnswer) {
                if (current.type !== 'short-answer' || !automationPolicy.canExecute('fill', currentContext)) { automation.error = 'Answer field changed or filling is disabled.'; stopAutomation('PAUSED'); break; }
                const field = current.input;
                fillPracticeField(field, answerText);
                const actualText = 'value' in field ? field.value : (field.innerText ?? field.textContent ?? '');
                if (actualText !== answerText) { automation.error = 'Answer entry could not be verified.'; stopAutomation('PAUSED'); break; }
            }
            if (!shortAnswer && !ordering && current.selectionType === 'multiple') {
                for (const option of current.options) {
                    if (!answerIndexes.includes(option.index) && (option.isSelected?.() || option.input?.checked)) (option.input || option.control)?.click();
                }
            }
            for (const answerIndex of shortAnswer || ordering ? [] : answerIndexes) {
                const option = current.options[answerIndex];
                if (!option || (!option.isSelected?.() && !option.input?.checked)) (option?.input || option?.control)?.click();
                const selected = await waitForOptionSelection(question, answerIndex, runId);
                if (!automation.running || automation.runId !== runId) break;
                if (!selected) { automation.error = 'Selection could not be verified.'; stopAutomation('PAUSED'); break; }
                current = selected;
                if (current.submitted) break;
            }
            if (!automation.running) break;
            if (current.submitted || currentAdapter.getSubmittedAdvance?.(document)) {
                if (singleQuestion) { stopAutomation(selectOnly ? 'SELECTED' : 'COMPLETED'); break; }
                continue;
            }
            if (!shortAnswer && !ordering && current.selectionType === 'multiple' && current.options.some(option => Boolean(option.isSelected?.() || option.input?.checked) !== answerIndexes.includes(option.index))) {
                automation.error = 'Multiple-answer selection could not be verified.'; stopAutomation('PAUSED'); break;
            }
            if (selectOnly) {
                automation.error = '';
                if (typeof showAutomationNotice === 'function') showAutomationNotice('Answer selected without submitting. Review and submit manually.');
                stopAutomation('SELECTED');
                break;
            }
            let ready;
            try { ready = await waitForQuestionSubmit(question, runId, currentAdapter, answerIndexes, answerText); }
            catch (error) { automation.error = error.message; stopAutomation('PAUSED'); break; }
            if (!ready || !automation.running || automation.runId !== runId) break;
            if (ready.submitted) {
                if (singleQuestion) { stopAutomation('COMPLETED'); break; }
                continue;
            }
            if (!(await submitPracticeAnswer(question, ready.button, runId, currentAdapter))) break;
            if (singleQuestion) {
                if (automation.running && automation.runId === runId) stopAutomation('COMPLETED');
                break;
            }
        }
    }

    function mcqTextWithFullSnippets(question, snapshot) {
        if (!snapshot?.sources?.length) return question.text;
        const prompt = question.promptText || question.text;
        return `${prompt}\nComplete code snippets:\n${snapshot.sources.join('\n\n')}`;
    }

    function shortAnswerInstruction(question) {
        if (/\b(?:rearrange|reorder|unscramble)\b[\s\S]{0,100}\bsentences?\b/i.test(question.text) && question.text.includes('/')) {
            return 'Question format: Sentence rearrangement.\nReturn only the complete grammatical sentence. Use every supplied fragment exactly once, including repeated words. Do not add, omit or replace words; capitalization and final sentence punctuation may change. No option label, explanation or Markdown.';
        }
        if ((/\bwrite\b/i.test(question.text) && /\b(?:\d{2,4}\s*(?:[-–—]|\bto\b)\s*\d{2,4}|(?:at\s+least|minimum(?:\s+of)?|about|around|up\s+to|maximum(?:\s+of)?)\s+\d{2,4})\s+words\b/i.test(question.text))
            || /\b(?:reflective\s+essay|reflective\s+writing|write\s+(?:a|an)\s+(?:\w+\s+){0,3}(?:essay|reflection|review|email|letter|paragraph|report|composition))\b/i.test(question.text)) {
            return 'Question format: Extended writing.\nWrite the complete response in the stated word range and style. Cover every required note with reasons. Return only the finished response in the answer field.';
        }
        return 'Question format: Free response. Return only the exact value to enter in the JSON answer field, without an option label, explanation, or Markdown.';
    }

    async function readMcqSnippetSnapshot(question, runId) {
        let lastError = 'Full code snippet could not be read.';
        for (let attempt=0;attempt<3;attempt++) {
            if (!(await waitWhilePaused(runId))) return null;
            if (!hasSameQuestionOptions(question,getAuthorizedQuestion())) throw new Error('Question changed while reading the full code snippet.');
            let snapshot;
            try {snapshot=await safeSendMessage({action:'mcqSnippets'});} catch(error) {lastError=error.message;}
            if (snapshot?.ok && snapshot.sources?.length) {
                if (typeof browserAssistantCacheMcqSnippets === 'function') browserAssistantCacheMcqSnippets(snapshot);
                return snapshot;
            }
            if (snapshot?.ok && !snapshot.sources?.length) lastError='The full snippet editor is still loading; no source was returned.';
            if (snapshot?.error) lastError=snapshot.error;
            // Some pages block MAIN-world injection. The isolated reader can
            // still recover an Ace snippet if its DOM proves every row exists.
            if (typeof browserAssistantReadMcqSnippets === 'function') {
                const fallback=browserAssistantReadMcqSnippets();
                if (fallback.ok && fallback.sources.length) {
                    if (typeof browserAssistantCacheMcqSnippets === 'function') browserAssistantCacheMcqSnippets(fallback);
                    return fallback;
                }
            }
            if (attempt<2) await new Promise(resolve=>setTimeout(resolve,attempt===0?200:500));
        }
        throw new Error(lastError);
    }

    async function requestPracticeAnswer(question, runId, path, body) {
        return window.BrowserAssistantAnswerRequests.run({
            request:()=>apiRequest(path,'POST',body),
            active:()=>automation.running && automation.runId===runId,
            ready:()=>waitWhilePaused(runId),
            current:()=>{
                if (location.href!==body.url) return false;
                const fresh=getAuthorizedQuestion();
                return hasSameQuestionOptions(question,fresh) && (!question.visualSnapshot
                    || window.BrowserAssistantQuestionVisuals.fingerprint(fresh)===question.visualSnapshot);
            },
            onRetry:({attempt,attempts,message})=>{
                automation.state='RETRYING_REQUEST';
                automation.error=`Temporary answer service issue. Retrying ${attempt}/${attempts}: ${message}`;
                updateAutomationUI();
            },
            sleep:ms=>new Promise(resolve=>setTimeout(resolve,ms)),
        });
    }

    /**
     * Safely send a message to the background script.
     * Handles:
     *  - Extension context invalidated (after reload/update)
     *  - No response from background (unknown action)
     *  - Timeout (background hung)
     */
    function handleContextInvalidated() {
        extensionAlive = false;
        try {
            sessionStorage.setItem('browserAssistantReopenAfterUpdate', JSON.stringify({
                isCollapsed, isHidden, selectedTab, selectedMode,
            }));
        } catch {}
        disposed = true; automation.running = false; automation.runId++;
        lifecycle.abort();
        for (const timer of pendingTimeouts) window.clearTimeout(timer);
        pendingTimeouts.clear();
        root.remove();
        document.dispatchEvent(new CustomEvent('browser-assistant-cleanup'));
    }

    function safeSendMessage(msg: AssistantMessage, timeoutMs = 10000): Promise<AssistantMessageResponse> {
        if (!extensionAlive || !chrome.runtime?.id) {
            handleContextInvalidated();
            return Promise.reject(new Error("Extension was reloaded — please refresh the page"));
        }
        return new Promise<AssistantMessageResponse>((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new Error("Background script did not respond (timeout)"));
            }, timeoutMs);
            try {
                chrome.runtime.sendMessage(msg, (response) => {
                    clearTimeout(timer);
                    if (chrome.runtime.lastError) {
                        const errMsg = chrome.runtime.lastError.message || "";
                        if (errMsg.includes("Extension context invalidated")) {
                            handleContextInvalidated();
                            reject(new Error("Extension was reloaded — please refresh the page"));
                            return;
                        }
                        reject(new Error(errMsg || "Message failed"));
                    } else {
                        resolve(response);
                    }
                });
            } catch (e) {
                clearTimeout(timer);
                if (e.message && e.message.includes("Extension context invalidated")) {
                    handleContextInvalidated();
                    reject(new Error("Extension was reloaded — please refresh the page"));
                    return;
                }
                reject(e);
            }
        });
    }

    // Route local API traffic through the extension service worker instead of
    // the page context, so visited sites cannot directly access the API.
    async function apiRequest(path: string, method = 'POST', body?: object) {
        if (typeof isPrivacyPaused === 'function' && isPrivacyPaused()) {
            throw new Error('Privacy Mode is active. AI processing is paused.');
        }
        const api = typeof window !== 'undefined' ? window.BrowserAssistantPrivacy : undefined;
        const outgoing = api?.redactPayloadForAi
            ? api.redactPayloadForAi(path, body, typeof privacySettings !== 'undefined' ? privacySettings : undefined).sanitizedBody
            : body;
        const response = await safeSendMessage(
            { action: 'apiRequest', path, method, body: outgoing },
            370000,
        );
        if (!response) throw new Error('Local server did not respond');
        if (response.error) {
            if (/^(?:Local server|Backend) is offline|timed out/i.test(response.error)) setServerStatus(false);
            throw new Error(response.error);
        }
        if (path !== '/health' && response.status) setServerStatus(true);
        return response;
    }

    async function saveScanHistory(results, provider, scanType, language = null) {
        try {
            const safeUrl = window.location.origin && window.location.origin !== 'null'
                ? window.location.origin + window.location.pathname
                : window.location.href.split(/[?#]/)[0];
            const response = await apiRequest('/history', 'POST', {
                scan_type: scanType,
                url: safeUrl,
                provider: provider || 'unknown',
                results: JSON.stringify(results),
                language,
            });
            if (!response.ok) throw new Error('History could not be saved');
        } catch (error) {
            // Answers remain available even if optional history persistence fails.
            console.warn('History save failed:', error.message);
        }
    }

    async function openHistory() {
        try {
            const response = await chrome.runtime.sendMessage({action: 'history:open'});
            if (!response?.ok) throw new Error(response?.error || 'Could not open saved history.');
        } catch (error) {
            const msg = error?.message || 'Could not open saved history.';
            if (document.getElementById('assistant-results')) {
                showError(`History Error: ${msg}`);
            } else {
                if (selectedTab === 'qa') {
                    automation.error = msg;
                    updateAutomationUI();
                }
                showAutomationNotice(`History Error: ${msg}`);
            }
        }
    }

    // ── Server health check ───────────────────────────────────────────────────
    function setServerStatus(online: boolean) {
        serverOnline = online;
        const dot = root.querySelector('.status-dot');
        if (!dot) return;
        dot.classList.remove('unknown', 'online', 'offline');
        dot.classList.add(online ? 'online' : 'offline');
        dot.setAttribute('title', online ? 'Server online' : 'Server offline');
    }

    async function checkServer() {
        if (isPrivacyPaused()) return;
        let online = false;
        try {
            const res = await apiRequest('/health', 'GET');
            online = res.ok;
            const version = res.data?.version;
            if (online && typeof version === 'string' && /^\d+(?:\.\d+){1,3}$/.test(version)) backendVersion = version;
        } catch { /* The next request can reconnect when the backend starts. */ }
        if (!disposed) { setServerStatus(online); updateAutomationUI(); }
    }

    // Check once on load
    checkServer();
    const backendStatusTimer = window.setInterval(() => {
        if (!isPrivacyPaused() && !document.hidden && (!serverOnline || !isCollapsed || (backendVersion && backendVersion !== extensionVersion))) {
            void checkServer();
        }
    }, 6000);
    lifecycle.signal.addEventListener('abort', () => window.clearInterval(backendStatusTimer), {once: true});

    // ── Smart text extraction ────────────────────────────────────────────────
    function extractSmartText() {
        const textLimit = ['code','mcq'].includes(detectPracticeType()) ? 60000 : 12000;
        /**
         * Instead of grabbing ALL page text (which includes navigation, ads,
         * footers, etc.), this function extracts only question-relevant content.
         * Falls back to full body text if smart extraction finds nothing.
         */

        // A user-highlighted question is the strongest possible signal.
        const selectedText = window.getSelection?.().toString().trim();
        if (selectedText && selectedText.length >= 10) {
            console.log(`Using selected text: ${selectedText.length} chars`);
            return selectedText.substring(0, textLimit);
        }

        // Priority 1: Try to find the main content area without duplicating nested wrappers
        const specificSelectors = [
            // Common question/problem containers
            '[class*="question"]',
            '[class*="problem"]',
            '[class*="challenge"]',
            '[class*="exercise"]',
            '[class*="quiz"]',
            '[class*="test-"]',
            '[class*="exam"]',
            '[class*="mcq"]',
            '[class*="task-"]',
            '[id*="question"]',
            '[id*="problem"]',
            '[id*="challenge"]',
            // Code editors and output areas
            '[class*="editor"]',
            '[class*="code-"]',
            '[class*="CodeMirror"]',
            '[class*="monaco"]',
            '[class*="ace_editor"]',
        ];
        const fallbackSelectors = [
            // Common content wrappers
            'main',
            'article',
            '[role="main"]',
            '[class*="content-area"]',
            '[class*="main-content"]',
            '[class*="practice"]',
            '[class*="assessment"]',
        ];

        const collect = (selectors: string[]) => {
            const entries: Array<{el: Element; text: string}> = [];
            const seenTexts = new Set<string>();
            for (const selector of selectors) {
                try {
                    const elements = document.querySelectorAll(selector);
                    elements.forEach(el => {
                        if (el.closest('#assistant-root,#assistant-agentic-root')) return;
                        if (entries.some(entry => entry.el === el || entry.el.contains(el))) return;
                        const text = ((el as HTMLElement).innerText ?? el.textContent ?? '').trim();
                        if (!text || text.length <= 20 || seenTexts.has(text)) return;
                        for (let i = entries.length - 1; i >= 0; i--) {
                            if (el.contains(entries[i].el)) {
                                seenTexts.delete(entries[i].text);
                                entries.splice(i, 1);
                            }
                        }
                        seenTexts.add(text);
                        entries.push({el, text});
                    });
                } catch (e) {
                    // Selector might be invalid, skip
                }
            }
            return entries.map(entry => entry.text).join('\n\n');
        };

        let smartText = collect(specificSelectors);
        if (smartText.length <= 100) smartText = collect(fallbackSelectors);

        // If smart extraction got meaningful content, use it
        if (smartText.length > 100) {
            console.log(`Smart extraction: ${smartText.length} chars from targeted selectors`);
            return smartText.substring(0, textLimit);
        }

        // Fallback: Use full body text but strip common noise
        console.log("Smart extraction fallback: using cleaned body text");
        return cleanBodyText(textLimit);
    }

    function cleanBodyText(textLimit = 12000) {
        /**
         * Extract body text while removing common noise elements
         * (navigation, footer, ads, sidebars, etc.)
         */
        const noiseSelectors = [
            'script', 'style', 'noscript', 'template', 'input[type="password"]',
            '[hidden]', '[aria-hidden="true"]', '[inert]',
            'nav', 'footer', 'header',
            '[class*="sidebar"]', '[class*="nav"]',
            '[class*="footer"]', '[class*="header"]',
            '[class*="menu"]', '[class*="toolbar"]',
            '[class*="cookie"]', '[class*="banner"]',
            '[class*="advertisement"]', '[class*="ad-"]',
            '[class*="social"]', '[class*="share"]',
            '[role="navigation"]', '[role="banner"]',
            '[role="complementary"]',
            '#assistant-root',
            '#assistant-agentic-root',
        ];

        // Clone body to avoid modifying the real DOM
        const clone = document.body.cloneNode(true) as HTMLElement;

        // Remove noise elements from the clone
        noiseSelectors.forEach(sel => {
            try {
                clone.querySelectorAll(sel).forEach(el => el.remove());
            } catch (e) { /* skip invalid selectors */ }
        });
        clone.querySelectorAll('[style]').forEach(el => {
            const style = el.getAttribute('style') || '';
            if (/(?:^|;)\s*display\s*:\s*none\b|(?:^|;)\s*visibility\s*:\s*hidden\b/i.test(style)) el.remove();
        });

        // textContent works on detached nodes; innerText requires layout
        const text = (clone.textContent || '').replace(/\s+/g, ' ').trim();
        return text.substring(0, textLimit);
    }

    function readSummaryPageText() {
        const source = document.querySelector('main,article,[role="main"]') || document.body;
        const ignored = 'script,style,noscript,template,nav,footer,header,[aria-hidden="true"],[hidden],[data-private],#assistant-root,#assistant-agentic-root,input,textarea,select';
        const walker = document.createTreeWalker(source, NodeFilter.SHOW_TEXT);
        const chunks: string[] = [];
        const visibleCache = new Map<Element, boolean>();
        const isElementVisible = (element: Element): boolean => {
            const chain: Element[] = [];
            let current: Element | null = element;
            let result = true;
            while (current && current !== source.parentElement) {
                const cached = visibleCache.get(current);
                if (cached !== undefined) { result = cached; break; }
                chain.push(current);
                const style = getComputedStyle(current);
                if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse'
                    || Number(style.opacity) === 0) {
                    result = false;
                    break;
                }
                current = current.parentElement;
            }
            for (let i = chain.length - 1; i >= 0; i--) {
                visibleCache.set(chain[i], result || (i < chain.length - 1 && visibleCache.get(chain[i + 1]) === false ? false : false));
            }
            if (result) {
                for (const node of chain) visibleCache.set(node, true);
            } else if (chain.length) {
                visibleCache.set(chain[chain.length - 1], false);
            }
            return result;
        };
        let total = 0;
        while (walker.nextNode() && total < 60000) {
            const node = walker.currentNode;
            const parent = node.parentElement;
            if (!parent || parent.closest(ignored)) continue;
            if (!isElementVisible(parent)) continue;
            const raw = node.textContent || '';
            const value = parent.closest('pre,code') ? raw : raw.replace(/\s+/g, ' ');
            if (!value.trim()) continue;
            const prefix = parent.closest('pre,code') || /^(P|DIV|H[1-6]|LI|TR|SECTION|ARTICLE)$/.test(parent.tagName) ? '\n' : ' ';
            chunks.push(prefix + value);
            total += prefix.length + value.length;
        }
        return chunks.join('').trim().slice(0, 60000);
    }

    function buildGeneralScanText(question: string, pageText: string): string {
        const prefix = question ? `[USER QUESTION]\n${question}\n\n[FULL PAGE CONTENT]\n` : '';
        if (prefix.length > 60000) throw new Error('The question is too long for a scan. Shorten it and retry.');
        return prefix + pageText.slice(0, 60000 - prefix.length);
    }

    function readAskPageText(maxChars = 60000): string {
        if (typeof document === 'undefined' || !document.body) return '';
        const ignored = 'script,style,noscript,template,input[type="password"],[aria-hidden="true"],[hidden],[inert],[data-private],#assistant-root,#assistant-agentic-root';
        const showText = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4;
        const canComputeStyle = typeof getComputedStyle === 'function';
        const blockTag = /^(P|DIV|H[1-6]|LI|TR|SECTION|ARTICLE|ASIDE|MAIN|HEADER|FOOTER|NAV|TD|TH|LABEL|FIELDSET|LEGEND|BLOCKQUOTE|PRE)$/;

        const collectRootText = (rootEl: Element | null, remaining: number): string => {
            if (!rootEl || remaining <= 0) return '';
            const ownerDoc = rootEl.ownerDocument || document;
            if (typeof ownerDoc.createTreeWalker !== 'function') {
                return (rootEl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, remaining);
            }
            const visibleCache = new Map<Element, boolean>();
            const isElementVisible = (element: Element): boolean => {
                if (!canComputeStyle) {
                    const styleAttr = element.getAttribute?.('style') || '';
                    return !/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:\.0+)?(?:\s*;|$))/i.test(styleAttr);
                }
                const chain: Element[] = [];
                let current: Element | null = element;
                let result = true;
                while (current && current !== rootEl.parentElement) {
                    const cached = visibleCache.get(current);
                    if (cached !== undefined) { result = cached; break; }
                    chain.push(current);
                    const style = getComputedStyle(current);
                    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse'
                        || Number(style.opacity) === 0) {
                        result = false;
                        break;
                    }
                    current = current.parentElement;
                }
                for (let i = chain.length - 1; i >= 0; i--) {
                    visibleCache.set(chain[i], result);
                }
                return result;
            };
            const walker = ownerDoc.createTreeWalker(rootEl, showText);
            const chunks: string[] = [];
            let total = 0;
            while (walker.nextNode() && total < remaining) {
                const node = walker.currentNode;
                const parent = node.parentElement;
                if (!parent || parent.closest?.(ignored)) continue;
                if (!isElementVisible(parent)) continue;
                const raw = node.textContent || '';
                const inCode = Boolean(parent.closest?.('pre,code'));
                const value = inCode ? raw : raw.replace(/\s+/g, ' ');
                if (!value.trim()) continue;
                const prefix = inCode || blockTag.test(parent.tagName) ? '\n' : ' ';
                chunks.push(prefix + value);
                total += prefix.length + value.length;
            }
            return chunks.join('').replace(/\n{3,}/g, '\n\n').trim().slice(0, remaining);
        };

        const parts: string[] = [];
        let used = 0;
        const selected = typeof window !== 'undefined' ? (window.getSelection?.().toString().trim() || '') : '';
        if (selected.length >= 10) {
            const snippet = `[SELECTED TEXT]\n${selected.slice(0, Math.min(selected.length, maxChars))}`;
            parts.push(snippet);
            used += snippet.length + 2;
        }
        const mainText = collectRootText(document.body, maxChars - used);
        if (mainText) {
            parts.push(mainText);
            used += mainText.length + 2;
        }
        if (used < maxChars && typeof document.querySelectorAll === 'function') {
            document.querySelectorAll('iframe').forEach(frame => {
                if (used >= maxChars) return;
                try {
                    const frameBody = (frame as HTMLIFrameElement).contentDocument?.body;
                    if (!frameBody) return;
                    const frameText = collectRootText(frameBody, maxChars - used);
                    if (frameText) {
                        const block = `[EMBEDDED FRAME]\n${frameText}`;
                        parts.push(block);
                        used += block.length + 2;
                    }
                } catch { /* Cross-origin iframe; ignore safely. */ }
            });
        }
        return parts.join('\n\n').trim().slice(0, maxChars);
    }

    // ── Panel open/close helpers (idempotent) ──────────────────────────────
    /**
     * OPEN the panel. Idempotent: if already open, does nothing.
     * Does NOT trigger a scan — just shows the UI.
     */
    function openPanel(source?: 'journal-ready') {
        if (source === 'journal-ready' && directRun?.type === 'Journal') return;
        if (!isCollapsed && !isHidden) return; // already open — no-op
        isHidden = false;
        isCollapsed = false;
        root.style.display = 'block';
        render();
    }

    /**
     * CLOSE the panel. Idempotent: if already closed, does nothing.
     * Collapses to badge AND hides it completely.
     */
    function closePanel() {
        if (isCollapsed && isHidden) return; // already closed — no-op
        isCollapsed = true;
        isHidden = true;
        root.style.display = 'none';
    }

    function showAutomationNotice(message: string) {
        automationNotice = message;
        window.clearTimeout(noticeTimer);
        const element = document.getElementById('assistant-automation-notice') || document.createElement('div');
        element.id = 'assistant-automation-notice';
        element.setAttribute('role', 'status');
        element.textContent = message;
        if (!element.isConnected) document.body.appendChild(element);
        noticeTimer = window.setTimeout(() => { automationNotice = ''; element.remove(); }, 5000);
    }

    function saveDirectRun() {
        if (!directRun) return;
        const record = {...directRun, revision: ++directRun.revision};
        try {
            if (record.status === 'Running') sessionStorage.setItem(directRunKey, JSON.stringify(record));
            else sessionStorage.removeItem(directRunKey);
        } catch { /* Storage is optional for runs on the current document. */ }
        void apiRequest('/automation-history', 'PUT', record).then(response => {
            if (!response.ok) throw Error('History write failed');
        }).catch(() => {
            if (!directRun || directRun.id === record.id) showAutomationNotice('Automation history could not be saved.');
        });
    }

    function finishDirectRun(status: string) {
        if (!directRun) return;
        directRun.status = status;
        directRun.ended_at = new Date().toISOString();
        saveDirectRun();
        directRun = null;
    }

    function updateDirectRun() {
        if (!directRun || directRunStarting) return;
        const journal = directRun.type === 'Journal' ? window.BrowserAssistantJournal?.getState() : null;
        const current = journal || automation;
        const completed = Math.max(directRun.completed, current.completed || 0);
        const failed = Math.max(directRun.failed, journal ? 0 : automation.deferredQuestions?.size || 0);
        const changed = directRun.completed !== completed || directRun.failed !== failed;
        Object.assign(directRun, {completed, failed});
        if (current.running || ['STARTING_PRACTICE', 'OPENING_NEXT_PRACTICE'].includes(current.state)) {
            if (changed) saveDirectRun();
            return;
        }
        if (current.state === 'SELECTED') {
            showAutomationNotice('Answer selected without submitting. Review and submit manually.');
            finishDirectRun('Completed');
            return;
        }
        const status = current.state === 'COMPLETED' ? 'Completed' : current.state === 'STOPPED' ? 'Stopped' : 'Failed';
        if (status === 'Failed' && directRun.failed === 0) directRun.failed = 1;
        showAutomationNotice(status === 'Failed' ? (journal?.message || automation.error || 'Automation could not continue.') : 'Automation ' + status.toLowerCase() + '.');
        finishDirectRun(status);
    }

    function toggleDirectAutomation(fromButton = false) {
        if (typeof isFullPrivacyLocked === 'function' && isFullPrivacyLocked()) {
            showAutomationNotice?.('Privacy Mode is active. Restore Assistant before starting automation.');
            return;
        }
        if (typeof isCollaborativeMode === 'function' && isCollaborativeMode() && privacyState?.automationEnabled === false) {
            showAutomationNotice?.('Automation is disabled in Collaborative Mode. Enable it in popup or Private Workspace.');
            return;
        }
        if (typeof isPrivacyPaused === 'function' && isPrivacyPaused()) {
            showAutomationNotice?.('AI processing is paused. Resume AI Processing before starting automation.');
            return;
        }
        if (directRunStarting) return;
        const journal = window.BrowserAssistantJournal;
        if (journal?.matches() && journal.getState().running) {
            journal.pause(); updateAutomationUI(); return;
        }
        if (automation.running) {
            pauseOrResumeAutomation();
            return;
        }
        if (directRun) return;
        automation.singleQuestion = false;
        automation.selectOnly = false;
        const context = getAutomationContext();
        const adapter = getAutomationAdapter(context);
        const question = getAuthorizedQuestion(context);
        const batch = location.origin === 'https://learning.ccbp.in' && /^\/problems-set\/?$/.test(location.pathname);
        const ide = window.BrowserAssistantCoding?.getOnlineIdeQuestion?.(document, location);
        const journalPage = Boolean(journal?.matches());
        const canNavigate = automationPolicy?.canExecute('navigate', context);
        const startPractice = !question && canNavigate && adapter?.getStartPractice?.(document);
        const waitingForInstructor = context.target.id === 'ccbp-learning-practice' && adapter?.isWaitingForInstructor?.(document);
        const type = journalPage ? 'Journal' : batch && canNavigate ? 'Batch Coding'
            : question?.type === 'code' || (ide && canNavigate) ? 'Coding'
            : waitingForInstructor ? 'Quiz'
            : question || startPractice ? (/quiz/i.test(location.pathname) ? 'Quiz' : 'MCQ')
            : null;
        if (!type) {
            if (fromButton) {
                void startPracticeAutomation().catch(error => {
                    automation.error = error?.message || 'Automation could not start.';
                    stopAutomation('ERROR');
                });
                return;
            }
            showAutomationNotice('Automation is unavailable on this page.');
            return;
        }
        const progress = document.querySelector('[data-practice-quiz] #progress')?.textContent;
        const total = type === 'Journal' || type === 'Coding' ? 1 : Number(progress?.match(/\bof\s+(\d+)/i)?.[1]) || null;
        directRun = {id: crypto.randomUUID(), type, url: location.origin + location.pathname,
            started_at: new Date().toISOString(), ended_at: null, total, completed: 0, failed: 0, status: 'Running', revision: 0};
        directRunStarting = true;
        saveDirectRun();
        const started = startPracticeAutomation();
        directRunStarting = false;
        updateDirectRun();
        void started.catch(error => {
            automation.error = error.message || 'Automation could not start.';
            stopAutomation('ERROR');
        });
    }

    function runSingleQuestionAutomation(submitAfterAnswer: boolean) {
        if (typeof isFullPrivacyLocked === 'function' && isFullPrivacyLocked()) {
            showAutomationNotice?.('Privacy Mode is active. Restore Assistant before running automation.');
            return;
        }
        if (typeof isCollaborativeMode === 'function' && isCollaborativeMode() && privacyState?.automationEnabled === false) {
            showAutomationNotice?.('Automation is disabled in Collaborative Mode. Enable it in popup or Private Workspace.');
            return;
        }
        if (typeof isPrivacyPaused === 'function' && isPrivacyPaused()) {
            showAutomationNotice?.('AI processing is paused. Resume AI Processing before running automation.');
            return;
        }
        if (directRunStarting) return;
        const journal = window.BrowserAssistantJournal;
        if (automation.running || directRun || (journal?.matches() && journal.getState().running)) {
            showAutomationNotice('Automation is already running. Pause or stop it first.');
            return;
        }
        automation.singleQuestion = true;
        automation.selectOnly = !submitAfterAnswer;
        const started = startPracticeAutomation();
        void started.catch(error => {
            automation.error = error?.message || 'Single-question action could not start.';
            stopAutomation('ERROR');
        });
    }

    function handleAutomationShortcut(e: KeyboardEvent, isTyping = false) {
        if (isTyping || e.repeat || e.isComposing || e.defaultPrevented) return false;
        if (e.altKey && !e.ctrlKey && !e.metaKey
            && (e.code === 'KeyA' || String(e.key).toLowerCase() === 'a')) {
            e.preventDefault();
            e.stopPropagation();
            toggleDirectAutomation();
            return true;
        }
        if (e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
            if (e.code === 'Digit4' || e.key === '$' || e.key === '4') {
                e.preventDefault();
                e.stopPropagation();
                runSingleQuestionAutomation(true);
                return true;
            }
            if (e.code === 'Digit3' || e.key === '#' || e.key === '3') {
                e.preventDefault();
                e.stopPropagation();
                runSingleQuestionAutomation(false);
                return true;
            }
        }
        return false;
    }

    // ⌃⇧ chords: Control + Shift. Control never rewrites the typed character,
    // so the physical key code arrives intact on every macOS keyboard layout.
    function isControlShiftChord(e: KeyboardEvent, letter: string) {
        return !e.repeat && !e.isComposing && !e.defaultPrevented
            && e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey
            && (e.code === `Key${letter}` || String(e.key).toUpperCase() === letter);
    }

    const panelActions = ['open', 'close', 'vision', 'minimal'] as const;
    let lastPanelGesture = {action: '', source: '', at: -Infinity};

    /** Shared by the page chords, the popup buttons and the browser commands. */
    function panelCommand(action: string, source: 'keyboard' | 'command' | 'popup' = 'keyboard') {
        if (!(panelActions as readonly string[]).includes(action)) return false;
        // A registered Chrome command can arrive alongside the same keydown that
        // triggered it. Run the gesture once, but never swallow a repeat from the
        // same source, so pressing the key twice still toggles twice.
        const now = performance.now();
        if (action === lastPanelGesture.action && source !== lastPanelGesture.source
            && now - lastPanelGesture.at < 300) {
            // Consume the echo so an intentional repeat from the same source
            // still runs the action.
            lastPanelGesture = {action, source, at: now};
            return true;
        }
        lastPanelGesture = {action, source, at: now};
        if (action === 'open') openPanel();
        else if (action === 'close') closePanel();
        else if (action === 'vision') {openPanel(); void visionScan();}
        else {isMinimalMode = !isMinimalMode; render();}
        return true;
    }

    /** ⌃⇧O open · ⌃⇧X close · ⌃⇧S vision scan · ⌃⇧M minimal mode. */
    function handlePanelShortcut(e: KeyboardEvent) {
        if (panelToken) return false; // the detached panel window owns its shortcuts
        // Resolve the chord once: preventDefault() below would make a second
        // match fail, because the matcher ignores already-prevented events.
        const letter = (['O', 'X', 'S', 'M'] as const).find(key => isControlShiftChord(e, key));
        if (!letter) return false;
        e.preventDefault();
        e.stopPropagation();
        return panelCommand({O: 'open', X: 'close', S: 'vision', M: 'minimal'}[letter], 'keyboard');
    }

    // Browser commands (chrome://extensions/shortcuts) and the popup buttons
    // reach the page even when a site swallows keydown events or focus is in an
    // iframe. Only this extension can send them.
    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
        const action = typeof request?.action === 'string' ? request.action : '';
        if (!action.startsWith('panel:')) return false;
        if (sender.id !== chrome.runtime.id || panelToken) return false;
        if (!panelCommand(action.slice(6), 'command')) return false;
        sendResponse({ok: true});
        return false;
    });

    // ── Keyboard shortcuts ────────────────────────────────────────────────────
    document.addEventListener('keydown', (e) => {
        // Block held-key auto-repeat to prevent rapid-fire race conditions
        if (e.repeat || e.isComposing) return;
        const pApi = typeof privacyApi === 'function' ? privacyApi() : undefined;
        if (pApi?.matchesShortcut && pApi.matchesShortcut(e, typeof privacySettings !== 'undefined' ? privacySettings.shortcut : pApi.DEFAULT_SHORTCUT)) {
            e.preventDefault();
            e.stopPropagation();
            void chrome.runtime?.sendMessage?.({ action: 'privacy:toggle', source: 'shortcut', authorized: true })?.catch?.(() => {});
            return;
        }
        if (panelToken && (e.key === '`' || e.key === ']' || e.key === '[')) return;
        const active = document.activeElement;
        const nonTypingInputTypes = new Set(['radio', 'checkbox', 'button', 'submit', 'reset', 'image', 'file']);
        const isTextInput = active instanceof HTMLInputElement
            && !nonTypingInputTypes.has((active.type || 'text').toLowerCase());
        const isTyping =
            isTextInput ||
            active instanceof HTMLTextAreaElement ||
            active instanceof HTMLSelectElement ||
            (active as HTMLElement)?.isContentEditable ||
            active?.getAttribute?.('role') === 'textbox';
        const editorSelector = 'input:not([type="radio"]):not([type="checkbox"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="image"]):not([type="file"]),textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],.monaco-editor,.CodeMirror,.cm-editor,.ace_editor';
        const shortcutTyping = isTyping
            || Boolean((active as Element | null)?.closest?.(editorSelector))
            || e.composedPath().some(node => node instanceof Element && node.matches(editorSelector));
        if (handleAutomationShortcut(e, shortcutTyping)) return;
        if (handlePanelShortcut(e)) return;

        if (isTyping) return;
        // Bare keys are unmodified only: ⌘[ / ⌘] must keep navigating history.
        if (e.altKey || e.ctrlKey || e.metaKey) return;

        switch (e.key) {
            // ── ` = OPEN panel ──
            case '`':
                e.preventDefault();
                e.stopPropagation();
                openPanel();
                break;

            // ── ] = CLOSE panel ──
            case ']':
                e.preventDefault();
                e.stopPropagation();
                closePanel();
                break;

            // ── \ = Vision scan (opens + scans screenshot) ──
            case '\\':
                e.preventDefault();
                e.stopPropagation();
                openPanel();
                visionScan();
                break;

            // ── [ = Toggle minimal mode ──
            case '[':
                e.preventDefault();
                e.stopPropagation();
                isMinimalMode = !isMinimalMode;
                render();
                break;
        }
    }, {capture:true,signal:lifecycle.signal});

    // ── Vision scan ───────────────────────────────────────────────────────────
    async function compressCapturedScreenshot(dataUrl: string, maxDimension = 1440, preferJpeg = false): Promise<string> {
        if (!dataUrl?.startsWith('data:image/') || typeof Image !== 'function' || typeof document?.createElement !== 'function') {
            return dataUrl;
        }
        try {
            const img = await new Promise<HTMLImageElement>((resolve, reject) => {
                const picture = new Image();
                const timer = window.setTimeout(() => { picture.src = ''; reject(new Error('timeout')); }, 2500);
                picture.onload = () => { window.clearTimeout(timer); resolve(picture); };
                picture.onerror = () => { window.clearTimeout(timer); reject(new Error('decode')); };
                picture.src = dataUrl;
            });
            const longest = Math.max(img.naturalWidth || 0, img.naturalHeight || 0);
            if (!longest || (longest <= maxDimension && (!preferJpeg || dataUrl.length <= 350_000))) {
                return dataUrl;
            }
            const scale = Math.min(1, maxDimension / longest);
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
            canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
            const ctx = canvas.getContext('2d');
            if (!ctx) return dataUrl;
            if (preferJpeg) {
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, canvas.width, canvas.height);
            }
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            const compressed = preferJpeg ? canvas.toDataURL('image/jpeg', 0.85) : canvas.toDataURL('image/png');
            return compressed.length < dataUrl.length ? compressed : dataUrl;
        } catch {
            return dataUrl;
        }
    }

    async function captureFullPageScreenshots(requestUrl: string): Promise<string[]> {
        if (typeof isPrivacyPaused === 'function' && isPrivacyPaused()) {
            throw new Error('Privacy Mode is active. Screenshot capture is paused.');
        }
        const myPrivacyGen = typeof privacyTaskGeneration === 'number' ? privacyTaskGeneration : 0;
        if (typeof window?.scrollTo !== 'function' || !document?.documentElement) {
            if (!panelToken && typeof requestAnimationFrame === 'function') await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const single = await safeSendMessage({ action: "captureVisibleTab", url: requestUrl });
            if (myPrivacyGen !== (typeof privacyTaskGeneration === 'number' ? privacyTaskGeneration : 0)
                || (typeof isPrivacyPaused === 'function' && isPrivacyPaused())) throw new Error('Privacy Mode activated.');
            if (!single?.dataUrl || single.error) throw new Error(single?.error || 'Screenshot capture failed');
            const masked = typeof redactScreenshotForPrivacy === 'function' ? await redactScreenshotForPrivacy(single.dataUrl) : single.dataUrl;
            const encoded = typeof compressCapturedScreenshot === 'function' ? await compressCapturedScreenshot(masked, 1280, true) : masked;
            return [encoded];
        }
        const docEl = document.scrollingElement || document.documentElement;
        const winH = window.innerHeight || docEl.clientHeight || 800;
        let scroller: Element | null = null;
        let origWinX = window.scrollX || 0;
        let origWinY = window.scrollY || 0;
        let origScrollTop = 0;

        const docMax = Math.max(0, (docEl.scrollHeight || 0) - winH);
        let maxScroll = docMax;
        if (maxScroll <= 20) {
            const candidates = [...document.querySelectorAll('main,article,[role="main"],section,div')];
            let best: Element | null = null;
            let bestDiff = 20;
            for (const el of candidates) {
                if (el.closest('#assistant-root,#assistant-agentic-root')) continue;
                const diff = el.scrollHeight - el.clientHeight;
                if (el.clientHeight >= 250 && diff > bestDiff) {
                    const oy = typeof getComputedStyle === 'function' ? getComputedStyle(el).overflowY : 'auto';
                    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
                        bestDiff = diff;
                        best = el;
                    }
                }
            }
            if (best) {
                scroller = best;
                origScrollTop = best.scrollTop;
                maxScroll = bestDiff;
            }
        }

        const viewH = scroller ? scroller.clientHeight : winH;
        const targets: number[] = [0];
        if (maxScroll > 20) {
            const step = Math.max(250, Math.floor(viewH * 0.85));
            const rawCount = Math.ceil(maxScroll / step) + 1;
            const maxSlices = 5;
            if (rawCount <= maxSlices) {
                for (let y = step; y < maxScroll; y += step) targets.push(Math.round(y));
                targets.push(Math.round(maxScroll));
            } else {
                for (let i = 1; i < maxSlices - 1; i++) {
                    targets.push(Math.round((maxScroll * i) / (maxSlices - 1)));
                }
                targets.push(Math.round(maxScroll));
            }
        }
        const uniqueTargets = [...new Set(targets)];
        const captures: string[] = [];
        const seenData = new Set<string>();
        try {
            for (let i = 0; i < uniqueTargets.length; i++) {
                const y = uniqueTargets[i];
                if (scroller) {
                    scroller.scrollTop = y;
                } else {
                    window.scrollTo({ top: y, left: origWinX, behavior: 'instant' as ScrollBehavior });
                }
                await new Promise(resolve => setTimeout(resolve, i === 0 ? 50 : 180));
                if (!panelToken && typeof requestAnimationFrame === 'function') await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                if (uniqueTargets.length > 1) {
                    setLoading(`Scanning page top to bottom (${i + 1}/${uniqueTargets.length})…`);
                }
                const response = await safeSendMessage({ action: "captureVisibleTab", url: requestUrl });
                if (myPrivacyGen !== (typeof privacyTaskGeneration === 'number' ? privacyTaskGeneration : 0)
                    || (typeof isPrivacyPaused === 'function' && isPrivacyPaused())) throw new Error('Privacy Mode activated.');
                if (!response?.dataUrl || response.error) {
                    if (captures.length > 0 && /MAX_CAPTURE_VISIBLE_TAB|quota/i.test(String(response?.error || ''))) {
                        break;
                    }
                    throw new Error(response?.error || 'Screenshot capture failed');
                }
                if (!seenData.has(response.dataUrl)) {
                    seenData.add(response.dataUrl);
                    const masked = typeof redactScreenshotForPrivacy === 'function' ? await redactScreenshotForPrivacy(response.dataUrl) : response.dataUrl;
                    const encoded = typeof compressCapturedScreenshot === 'function' ? await compressCapturedScreenshot(masked, 1280, true) : masked;
                    captures.push(encoded);
                }
            }
        } finally {
            if (scroller) scroller.scrollTop = origScrollTop;
            else window.scrollTo({ top: origWinY, left: origWinX, behavior: 'instant' as ScrollBehavior });
        }
        return captures;
    }

    async function visionScan(continueExistingScan: boolean | string = false, requestedLanguage = null, practiceType = selectedMode,
        fallbackContext?: Awaited<ReturnType<typeof prepareVisionQuestionContext>>) {
        if (typeof isPrivacyPaused === 'function' && isPrivacyPaused()) {
            showError?.('Privacy Mode is active. Vision Scan is paused.');
            return;
        }
        const myPrivacyGen = typeof privacyTaskGeneration === 'number' ? privacyTaskGeneration : 0;
        const allowRunning = continueExistingScan === true || Boolean(fallbackContext);
        if (isScanning && !allowRunning) return;
        const explicitLanguageArg = typeof continueExistingScan === 'string' ? continueExistingScan : requestedLanguage;
        const langOverride = explicitLanguageArg || (typeof document === 'undefined' || typeof document.getElementById !== 'function'
            ? '' : (document.getElementById('assistant-code-language') as HTMLInputElement | null)?.value?.trim()) || null;
        const scanWasAlreadyRunning = isScanning;
        isScanning = true;
        isCollapsed = false;
        render();
        setLoading("Capturing screen…");

        let timeoutId;
        let panelVisibility = '';
        const countdownVisibility = journalCountdownBadge?.style.visibility;
        const hiddenOverlays = ['#assistant-journal', '#assistant-automation-notice', '#assistant-agentic-root']
            .map(selector => (typeof document === 'undefined' || typeof document.querySelector !== 'function') ? null : document.querySelector<HTMLElement>(selector))
            .filter((el): el is HTMLElement => Boolean(el?.style))
            .map(el => ({el, visibility: el.style.visibility}));
        try {
            // Keep extension UI out of the captured screenshot.
            panelVisibility = root.style.visibility;
            root.style.visibility = 'hidden';
            if (journalCountdownBadge) journalCountdownBadge.style.visibility = 'hidden';
            hiddenOverlays.forEach(item => { item.el.style.visibility = 'hidden'; });
            const context = fallbackContext ?? await prepareVisionQuestionContext(langOverride);
            if (fallbackContext) await assertVisionQuestionCurrent(context);
            const visuals = window.BrowserAssistantQuestionVisuals;
            const generalScan = !context.question && !context.codingQuestion && !context.codingContext && practiceType === 'auto' && !langOverride;
            let images;
            if (context.question && visuals?.nodes(context.question).length) {
                setLoading('Reading complete question illustrations…');
                const snapshot = await visuals.capture(context.question, safeSendMessage);
                images = snapshot.images;
                context.visualSnapshot = snapshot.fingerprint;
            } else if (generalScan && typeof captureFullPageScreenshots === 'function') {
                images = await captureFullPageScreenshots(context.url);
            } else {
                if (!panelToken) await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                if (fallbackContext) await assertVisionQuestionCurrent(context);
                const response = await safeSendMessage({ action: "captureVisibleTab", url: context.url });
                if (myPrivacyGen !== (typeof privacyTaskGeneration === 'number' ? privacyTaskGeneration : 0)
                    || (typeof isPrivacyPaused === 'function' && isPrivacyPaused())) return;
                if (!response?.dataUrl || response.error) throw new Error(response?.error || 'Screenshot capture failed');
                const masked = typeof redactScreenshotForPrivacy === 'function'
                    ? await redactScreenshotForPrivacy(response.dataUrl)
                    : response.dataUrl;
                const encoded = typeof compressCapturedScreenshot === 'function' ? await compressCapturedScreenshot(masked, 1440, false) : masked;
                images = [encoded];
            }
            root.style.visibility = panelVisibility;
            if (journalCountdownBadge) journalCountdownBadge.style.visibility = countdownVisibility;
            hiddenOverlays.forEach(item => { item.el.style.visibility = item.visibility; });
            await assertVisionQuestionCurrent(context);
            setLoading("Analyzing and cross-checking…");

            const typedQuestion = (typeof document !== 'undefined' && typeof document.getElementById === 'function'
                ? (document.getElementById('assistant-question-input') as HTMLInputElement | null)?.value?.trim() : '')
                || (typeof customQuestionText === 'string' ? customQuestionText.trim() : '');
            let requestText = context.text;
            if (generalScan && typeof buildGeneralScanText === 'function') {
                const pageBodyText = typeof readSummaryPageText === 'function'
                    ? readSummaryPageText()
                    : (typeof extractSmartText === 'function' ? extractSmartText() : '');
                requestText = buildGeneralScanText(typedQuestion, pageBodyText);
            }

            const visionPayload = {
                image: images[0], images: images.slice(1), text: requestText,
                url: context.url,
                practice_type: context.codingContext ? 'code' : context.question ? 'mcq' : practiceType,
                language: context.codingContext?.language || (context.question ? undefined : langOverride),
                coding_context: context.codingContext || undefined,
                verify_answer: !generalScan,
                require_answer_agreement: context.question?.selectionType === 'single' || context.question?.selectionType === 'multiple' || context.question?.type === 'short-answer',
                allow_overview: !context.question && !context.codingContext && practiceType === 'auto' && !langOverride,
                general_scan: generalScan,
            };
            let res;
            const maxVisionAttempts = 3;
            for (let attempt = 1; attempt <= maxVisionAttempts; attempt++) {
                res = await apiRequest('/solve-vision', 'POST', visionPayload);
                if (res.ok) break;
                const detail = res.data?.detail;
                const retrySeconds = Number(detail?.retry_after_seconds);
                const canRetryRateLimit = res.status === 429
                    && detail?.code === 'vision_rate_limited'
                    && Number.isFinite(retrySeconds) && retrySeconds > 0 && retrySeconds <= 60;
                if (!canRetryRateLimit || attempt === maxVisionAttempts) break;
                let remainingMs = Math.ceil(retrySeconds * 1000);
                while (remainingMs > 0) {
                    if (context.codingContext && context.scanRevision !== codingScanRevision) {
                        throw new Error('A newer scan replaced this request. Scan again.');
                    }
                    if (context.url !== location.href) {
                        throw new Error('Page changed while scanning. Please scan the current question again.');
                    }
                    setLoading(`Vision rate-limited — retrying in ${Math.ceil(remainingMs / 1000)}s (attempt ${attempt + 1}/${maxVisionAttempts})…`);
                    const chunk = Math.min(250, remainingMs);
                    await new Promise(resolve => setTimeout(resolve, chunk));
                    remainingMs -= chunk;
                }
                await assertVisionQuestionCurrent(context);
                setLoading("Analyzing and cross-checking…");
            }

            if (!res.ok && res.status === 422 && (context.codingContext || context.codingQuestion) && requestText.trim().length >= 20) {
                const fallbackLang = context.codingContext?.language || context.codingQuestion?.language || langOverride || (typeof preferredCodingLanguage === 'string' && preferredCodingLanguage !== 'auto' ? preferredCodingLanguage : 'cpp');
                res = await apiRequest('/solve', 'POST', {
                    text: requestText,
                    url: context.url,
                    practice_type: 'code',
                    language: fallbackLang,
                    coding_context: context.codingContext || undefined,
                    review_before_submit: fallbackLang !== 'web',
                });
            }

            if (!res.ok) {
                if (typeof window !== 'undefined' && window.BrowserAssistantAnswerRequests) {
                    throw window.BrowserAssistantAnswerRequests.failure(res, 'Vision server error');
                }
                const err = res.data || {};
                const detail = err.detail;
                const msg = typeof detail === 'string' ? detail : (!Array.isArray(detail) && detail?.message) || err.message || 'Vision server error';
                throw Object.assign(new Error(msg), { status: res.status, code: typeof detail === 'object' && !Array.isArray(detail) ? detail?.code : undefined });
            }

            const data = res.data;
            if (myPrivacyGen !== (typeof privacyTaskGeneration === 'number' ? privacyTaskGeneration : 0)
                || (typeof isPrivacyPaused === 'function' && isPrivacyPaused())) return;
            await assertVisionQuestionCurrent(context);
            let parsed;
            try {
                parsed = JSON.parse(data.results);
            } catch (e) {
                throw new Error('Vision returned an invalid answer format. Please scan a clear, complete question again.');
            }
            if (!Array.isArray(parsed) || !parsed.length) throw new Error('The complete question could not be read. No guessed answer was returned.');
            if (!generalScan || context.codingContext || context.codingQuestion) {
                window.BrowserAssistantCodingContext?.assertResponse(data, context.codingContext, parsed);
            }
            assertVerifiedScanAnswers(parsed, data.answer_verified, context.question, data.selection_set_verified, data.answer_agreement);
            if (parsed.some(item => item?.type === 'code') && context.codingContext?.language !== 'web' && data.code_reviewed !== true) {
                throw new Error('The code has not passed review against the screenshot.');
            }
            displayResults(parsed, data.provider);
        } catch (error) {
            if (timeoutId) clearTimeout(timeoutId);
            console.error("Vision scan error:", error);
            const msg = error.name === 'AbortError'
                ? "Request timed out — server may be busy, please try again"
                : error.message;
            if (error.code === 'coding_language_required') showCodingLanguageChoice(msg, 'vision');
            else showError(`Vision Error: ${msg}`);
        } finally {
            root.style.visibility = panelVisibility;
            if (journalCountdownBadge) journalCountdownBadge.style.visibility = countdownVisibility;
            hiddenOverlays.forEach(item => { item.el.style.visibility = item.visibility; });
            // Text Scan can hand off to Vision without a visible error. In that
            // case, leave its in-progress state for the caller to clear.
            if (!scanWasAlreadyRunning) {
                isScanning = false;
                updateScanControls();
            }
        }
    }

    function assertVerifiedScanAnswers(results, verified, question, selectionSetVerified = false, answerAgreement = false) {
        if (question && (!Array.isArray(results) || results.length !== 1 || results[0]?.type !== 'mcq')) {
            throw new Error('Expected one verified answer for the current question.');
        }
        if (!Array.isArray(results) || !results.some(item => item?.type === 'mcq')) return;
        if (verified !== true) {
            throw new Error('Answer verification is required. Restart the updated Browser Assistant backend.');
        }
        if ((question?.selectionType === 'single' || question?.type === 'short-answer') && answerAgreement !== true) {
            throw new Error('Independent answer agreement is required. No unconfirmed answer was displayed. Update the backend or review the complete question.');
        }
        if (question?.selectionType === 'multiple' && selectionSetVerified !== true) {
            throw new Error('The complete checkbox answer could not be verified.');
        }
        if (question && question.type !== 'short-answer' && question.type !== 'ordering'
            && !answerIndexesFromResult(results, question).length) {
            throw new Error('The verified answer did not match the displayed options exactly.');
        }
    }

    function orderingReviewMessage(question, order, current) {
        const message = 'The page did not confirm the drag.';
        if (current?.type !== 'ordering' || current.text !== question.text || current.options.length !== order.length) {
            return message + ' Check the current rows before submitting.';
        }
        const positions = order.map(index => current.options.findIndex(option => option.text === question.options[index].text) + 1);
        if (positions.includes(0) || new Set(positions).size !== order.length) {
            return message + ' Check the current rows before submitting.';
        }
        return message + ` Arrange the current rows in the order ${positions.join(' → ')}.`;
    }

    async function prepareVisionQuestionContext(explicitLanguage = null) {
        const context: {
            url: string;
            text: string;
            question: ReturnType<typeof getAuthorizedQuestion>;
            codingQuestion?: ReturnType<typeof getAuthorizedQuestion>;
            visualSnapshot?: string;
            codeSnapshot?: string;
            codingContext?: any;
            explicitLanguage?: string;
            scanRevision?: number;
        } = {url: location.href, text: '', question: getAuthorizedQuestion()};
        if (!context.question || context.question.type === 'code') {
            context.codingQuestion = context.question;
            context.question = null;
            const coding = window.BrowserAssistantCodingContext;
            if (coding) {
                context.explicitLanguage = explicitLanguage;
                context.scanRevision = ++codingScanRevision;
                context.codingContext = await coding.capture(document, safeSendMessage, {
                    question: context.codingQuestion, explicitLanguage, url: context.url,
                    force: selectedMode === 'code' || Boolean(explicitLanguage),
                });
                if (context.codingContext) context.text = context.codingContext.problem_text;
            }
            return context;
        }
        let sources = [];
        if (location.origin === 'https://learning.ccbp.in' && document.querySelector('.ace_editor,.monaco-editor,.CodeMirror')) {
            let snapshot;
            for (let attempt = 0; attempt < 3; attempt++) {
                snapshot = await safeSendMessage({action:'mcqSnippets'});
                if (!snapshot?.ok && typeof browserAssistantReadMcqSnippets === 'function') snapshot = browserAssistantReadMcqSnippets();
                if (snapshot?.ok && snapshot.sources?.length) break;
                if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 180));
            }
            if (!snapshot?.ok || !snapshot.sources?.length) throw new Error('Complete option code could not be read. No answer was guessed from partial lines.');
            if (typeof browserAssistantCacheMcqSnippets === 'function') browserAssistantCacheMcqSnippets(snapshot);
            const fresh = getAuthorizedQuestion();
            if (!hasSameQuestionOptions(context.question, fresh)) throw new Error('Question changed while loading. Please scan again.');
            context.question = fresh;
            context.codeSnapshot = JSON.stringify(snapshot.editorSources || snapshot.sources);
            sources = snapshot.sources;
        }
        const question = context.question;
        const ordering = question.type === 'ordering';
        context.text = mcqTextWithFullSnippets(question, {sources}) + '\n'
            + (ordering ? 'Reorder ALL items. Return the complete permutation as a JSON array of 1-based item numbers.'
                : question.type === 'short-answer' ? shortAnswerInstruction(question)
                : question.selectionType === 'multiple' ? 'Select ALL correct options.' : 'Select one answer.')
            + '\n' + question.options.map((option,index)=>`${ordering ? index + 1 : String.fromCharCode(65+index)}. ${option.text}`).join('\n');
        return context;
    }

    async function assertVisionQuestionCurrent(context) {
        if (context.url !== location.href) throw new Error('Page changed while scanning. Please scan the current question again.');
        if (context.codingContext && window.BrowserAssistantCodingContext) {
            if (context.scanRevision !== codingScanRevision) throw new Error('A newer scan replaced this request. Scan again.');
            const fresh = await window.BrowserAssistantCodingContext.capture(document, safeSendMessage, {
                question: getAuthorizedQuestion()?.type === 'code' ? getAuthorizedQuestion() : null,
                explicitLanguage: context.explicitLanguage, url: location.href, force: true,
            });
            if (fresh?.context_fingerprint !== context.codingContext.context_fingerprint)
                throw new Error('Problem, editor code, or selected language changed while scanning. Scan again.');
        }
        if (context.codingQuestion && getAuthorizedQuestion()?.signature !== context.codingQuestion.signature) {
            throw new Error('The coding question changed while scanning. Scan the current problem again.');
        }
        if (!context.question) return;
        const fresh = getAuthorizedQuestion();
        if (!hasSameQuestionOptions(context.question, fresh)
            || (context.visualSnapshot && window.BrowserAssistantQuestionVisuals.fingerprint(fresh) !== context.visualSnapshot)) {
            throw new Error('Question or illustration changed while scanning. Please scan again.');
        }
        if (context.codeSnapshot) {
            const snapshot = await safeSendMessage({action:'mcqSnippets'});
            if (!snapshot?.ok || JSON.stringify(snapshot.editorSources || snapshot.sources) !== context.codeSnapshot) {
                throw new Error('The complete code changed while scanning. Please scan again.');
            }
        }
    }

    // ── Page text scan ────────────────────────────────────────────────────────
    async function scanPage(requestedLanguage = null) {
        if (typeof isPrivacyPaused === 'function' && isPrivacyPaused()) {
            showError?.('Privacy Mode is active. Text Scan is paused.');
            return;
        }
        const myPrivacyGen = typeof privacyTaskGeneration === 'number' ? privacyTaskGeneration : 0;
        if (isScanning) return;
        requestedLanguage = requestedLanguage || (typeof document === 'undefined' || typeof document.getElementById !== 'function'
            ? '' : (document.getElementById('assistant-code-language') as HTMLInputElement | null)?.value?.trim()) || null;
        isScanning = true;

        isCollapsed = false;
        render();
        setLoading("Solving…");

        const practiceType = detectPracticeType();
        console.log("Scanning… mode:", practiceType);

        const ideInfo = window.BrowserAssistantCoding?.parseIdeUrl?.(location) || null;
        if (ideInfo && typeof matchRememberedBackendQuestion === 'function' && typeof solveRememberedBackendQuestion === 'function') {
            const matched = matchRememberedBackendQuestion().question;
            if (matched) {
                isScanning = false;
                await solveRememberedBackendQuestion(matched);
                return;
            }
        }
        const capturedBackend = typeof rememberBackendQuestionFromPage === 'function' ? rememberBackendQuestionFromPage(true) : null;
        const hasInlineEditor = Boolean(window.BrowserAssistantCoding?.getQuestion?.(document));
        if (capturedBackend && capturedBackend.isBackend
            && (capturedBackend.targetFiles.length > 1
                || capturedBackend.predefinedFiles.length > 0
                || /^NJS/i.test(capturedBackend.workspace)
                || (!hasInlineEditor && capturedBackend.targetFiles.length >= 1))
            && typeof solveRememberedBackendQuestion === 'function') {
            isScanning = false;
            await solveRememberedBackendQuestion(capturedBackend);
            return;
        }

        let timeoutId;
        try {
            const context = await prepareVisionQuestionContext(requestedLanguage);
            const question = context.question;
            const codingQuestion = context.codingQuestion;
            const visuals = window.BrowserAssistantQuestionVisuals;
            let res;
            let usedVision = false;
            if (context.codingContext) {
                const coding = context.codingContext;
                res = await apiRequest('/solve', 'POST', {
                    text: coding.problem_text, url: context.url, practice_type: 'code', language: coding.language,
                    coding_context: coding, review_before_submit: coding.language !== 'web',
                });
            } else if (codingQuestion) {
                const webProject = codingQuestion.language === 'web';
                const editor = await safeSendMessage({action:'codingEditor', operation:webProject ? 'readProject' : 'read',
                    selector:codingQuestion.editorSelector});
                if (!editor?.ok) throw new Error(editor?.error || 'The current code editor could not be read.');
                res = await apiRequest('/solve', 'POST', {
                    text:`${codingQuestion.text}\nCurrent code:\n${editor.value}`, url:context.url,
                    practice_type:'code', language:codingQuestion.language, review_before_submit:!webProject,
                    starter_code:webProject ? null : editor.value,
                });
            } else if (question && visuals?.nodes(question).length) {
                usedVision = true;
                setLoading('Reading complete question illustrations…');
                await visuals.requireBackend(apiRequest, visuals.nodes(question).length);
                const snapshot = await visuals.capture(question, safeSendMessage);
                context.visualSnapshot = snapshot.fingerprint;
                await assertVisionQuestionCurrent(context);
                res = await apiRequest('/solve-vision', 'POST', {
                    image:snapshot.images[0], images:snapshot.images.slice(1),
                    text:context.text,
                    url:location.href, practice_type:'mcq', verify_answer:true,
                    require_answer_agreement: question.selectionType === 'single' || question.selectionType === 'multiple' || question.type === 'short-answer',
                });
            } else {
                const generalScan = !question && practiceType === 'auto';
                const typedQuestion = (typeof document !== 'undefined' && typeof document.getElementById === 'function'
                    ? (document.getElementById('assistant-question-input') as HTMLInputElement | null)?.value?.trim() : '')
                    || (typeof customQuestionText === 'string' ? customQuestionText.trim() : '');
                let rawPageText = question
                    ? context.text
                    : (generalScan && typeof readSummaryPageText === 'function'
                        ? (readSummaryPageText() || extractSmartText())
                        : extractSmartText());
                if (!question && typeof buildGeneralScanText === 'function') rawPageText = buildGeneralScanText(typedQuestion, rawPageText);
                res = await apiRequest('/solve', 'POST', {
                    text: rawPageText, url: context.url,
                    practice_type: question ? 'mcq' : practiceType,
                    verify_answer: Boolean(question) || (practiceType !== 'code' && !generalScan),
                    require_answer_agreement: question?.selectionType === 'single' || question?.selectionType === 'multiple' || question?.type === 'short-answer',
                    review_before_submit: !question && practiceType === 'code',
                    general_scan: generalScan,
                });
            }

            if (!res.ok) {
                const err = res.data || {};
                const detail = err.detail;
                const detailCode = typeof detail === 'object' && !Array.isArray(detail) ? detail?.code : undefined;
                if (!usedVision && res.status === 422 && detailCode === 'no_readable_question') {
                    console.info('No usable page text; automatically falling back to Vision scan.');
                    setLoading("Text isn't readable — analyzing the visible screen…");
                    const fallbackType = selectedMode === 'auto' && !codingQuestion && !question ? 'auto' : practiceType;
                    const lang = typeof detail === 'object' && !Array.isArray(detail) ? detail?.language : null;
                    await visionScan(true, fallbackType === 'code' ? lang : null, fallbackType, context);
                    return;
                }
                if (typeof window !== 'undefined' && window.BrowserAssistantAnswerRequests) {
                    throw window.BrowserAssistantAnswerRequests.failure(res, 'Backend error');
                }
                const msg = typeof detail === 'string' ? detail : (detail?.message || err.message || 'Backend error');
                throw Object.assign(new Error(msg), { status: res.status, code: detailCode });
            }

            const data = res.data;
            if (myPrivacyGen !== (typeof privacyTaskGeneration === 'number' ? privacyTaskGeneration : 0)
                || (typeof isPrivacyPaused === 'function' && isPrivacyPaused())) return;
            await assertVisionQuestionCurrent(context);
            if ((context.codingContext || codingQuestion) && (context.codingContext?.language || codingQuestion?.language) !== 'web' && data.code_reviewed !== true) {
                throw new Error('The coding solution could not be verified against the problem description.');
            }
            let parsed;
            try {
                parsed = JSON.parse(data.results);
            } catch (e) {
                if (question || practiceType !== 'code') throw new Error('The server returned an invalid answer format.');
                const raw = data.results || "";
                const optMatch = raw.match(/Option\s+([A-D])\s*[:\s]+(.+?)(?:\.|$)/i);
                if (optMatch) {
                    parsed = [{ type: "mcq", question: "Question", reasoning: "", answer: `Option ${optMatch[1].toUpperCase()}: ${optMatch[2].trim()}` }];
                } else {
                    parsed = [{ type: "mcq", question: "Result", reasoning: "", answer: raw.substring(0, 200) }];
                }
            }
            assertVerifiedScanAnswers(parsed, data.answer_verified, question, data.selection_set_verified, data.answer_agreement);
            window.BrowserAssistantCodingContext?.assertResponse(data, context.codingContext, parsed);
            displayResults(parsed, data.provider);
        } catch (error) {
            if (timeoutId) clearTimeout(timeoutId);
            console.error("Scan error:", error);
            if (error.name === 'AbortError') {
                showError("Request timed out — server may be busy, please try again");
            } else if (error.code === 'coding_language_required') {
                showCodingLanguageChoice(error.message, 'text');
            } else {
                showError(`Error: ${error.message}`);
            }
        } finally {
            isScanning = false;
            updateScanControls();
        }
    }

    async function askQuestion() {
        if (typeof isPrivacyPaused === 'function' && isPrivacyPaused()) {
            showError?.('Privacy Mode is active. Ask is paused.');
            return;
        }
        const myPrivacyGen = typeof privacyTaskGeneration === 'number' ? privacyTaskGeneration : 0;
        if (isScanning) return;
        const input = document.getElementById('assistant-question-input') as HTMLInputElement | null;
        const question = input?.value.trim() || customQuestionText.trim();
        const pageText = typeof readAskPageText === 'function' ? readAskPageText() : '';
        const pageUrl = typeof location !== 'undefined' && typeof location.href === 'string' ? location.href : '';
        const thread = typeof askConversation !== 'undefined' && Array.isArray(askConversation) ? askConversation : null;
        const shareToggle = typeof document.getElementById === 'function'
            ? document.getElementById('assistant-ask-share-screen') as HTMLInputElement | null
            : null;
        const shouldCaptureScreen = Boolean(
            (shareToggle ? shareToggle.checked : (typeof askShareScreen === 'boolean' ? askShareScreen : false))
            && typeof safeSendMessage === 'function'
            && /^https?:\/\//i.test(pageUrl)
        );
        if (!question && !pageText && !shouldCaptureScreen) {
            showError('Enter a question or open a page with readable text first.');
            return;
        }
        if (input && typeof customQuestionText === 'string') customQuestionText = input.value;
        isScanning = true;
        setLoading(shouldCaptureScreen ? 'Capturing screen, scanning page, and answering…' : (pageText ? 'Scanning page and answering…' : 'Answering question…'));
        updateScanControls();

        const renderAskThread = (container: HTMLElement, fallbackTurn: {
            question: string; answer: string; recognized: string;
            provider: string; model: string; uncertain: boolean;
            screenUsed: boolean; rememberedScreenUsed?: boolean; pageChars: number; screenUnavailable: boolean;
        }) => {
            container.replaceChildren();
            if (!thread || !thread.length) {
                const card = document.createElement('div');
                card.className = 'assistant-answer';
                const heading = document.createElement('div');
                heading.className = 'assistant-question-text';
                heading.textContent = fallbackTurn.question || fallbackTurn.recognized || 'Question from page';
                card.append(heading);
                if (fallbackTurn.question && fallbackTurn.recognized && fallbackTurn.recognized.toLowerCase() !== fallbackTurn.question.toLowerCase()) {
                    const detected = document.createElement('small');
                    detected.textContent = `Recognized question: ${fallbackTurn.recognized}`;
                    card.append(detected);
                }
                const metaParts: string[] = [];
                if (fallbackTurn.rememberedScreenUsed) metaParts.push('Remembered screen');
                else if (fallbackTurn.screenUsed) metaParts.push('Screen shared');
                else if (fallbackTurn.screenUnavailable) metaParts.push('Screen unavailable (text only)');
                if (fallbackTurn.pageChars > 0) metaParts.push(`Scanned page (${fallbackTurn.pageChars.toLocaleString()} chars)`);
                metaParts.push(fallbackTurn.uncertain ? 'Uncertain' : 'AI answer; independently unverified');
                const evidence = document.createElement('small');
                evidence.textContent = `${fallbackTurn.provider} (${fallbackTurn.model}) · ${metaParts.join(' · ')}`;
                const body = document.createElement('div');
                body.className = 'assistant-summary-body';
                body.textContent = fallbackTurn.answer;
                card.append(evidence, body);
                container.append(card);
                return;
            }
            const wrap = document.createElement('div');
            wrap.className = 'assistant-ask-thread';
            for (const turn of thread) {
                const item = document.createElement('div');
                item.className = turn.role === 'user' ? 'assistant-ask-turn assistant-ask-user' : 'assistant-answer assistant-ask-turn';
                if (turn.role === 'user') {
                    const label = document.createElement('small');
                    label.textContent = 'You';
                    const text = document.createElement('div');
                    text.className = 'assistant-question-text';
                    text.textContent = turn.content;
                    item.append(label, text);
                } else {
                    if (turn.recognized_question) {
                        const detected = document.createElement('small');
                        detected.textContent = `Recognized question: ${turn.recognized_question}`;
                        item.append(detected);
                    }
                    const metaParts: string[] = [];
                    if (turn.rememberedScreenUsed) metaParts.push('Remembered screen');
                    else if (turn.screenUsed) metaParts.push('Screen shared');
                    if (turn.pageChars) metaParts.push(`Scanned page (${turn.pageChars.toLocaleString()} chars)`);
                    metaParts.push(turn.uncertain ? 'Uncertain' : 'AI answer; independently unverified');
                    const evidence = document.createElement('small');
                    evidence.textContent = `${turn.provider || 'ai'} (${turn.model || 'unknown'}) · ${metaParts.join(' · ')}`;
                    const body = document.createElement('div');
                    body.className = 'assistant-summary-body';
                    body.textContent = turn.content;
                    item.append(evidence, body);
                }
                wrap.append(item);
            }
            container.append(wrap);
            if (typeof container.scrollTop === 'number' && typeof container.scrollHeight === 'number') {
                container.scrollTop = container.scrollHeight;
            }
        };

        try {
            let screenshotDataUrl = '';
            let screenUnavailable = false;
            let rememberedScreenUsed = false;
            const remembered = typeof askRememberedContext !== 'undefined' ? askRememberedContext : null;
            if (shouldCaptureScreen) {
                const panelRoot = typeof root !== 'undefined' ? root : null;
                const previousVisibility = panelRoot?.style?.visibility ?? '';
                try {
                    if (panelRoot?.style) panelRoot.style.visibility = 'hidden';
                    const capture = await safeSendMessage({ action: 'captureVisibleTab', url: pageUrl });
                    if (myPrivacyGen !== (typeof privacyTaskGeneration === 'number' ? privacyTaskGeneration : 0)
                        || (typeof isPrivacyPaused === 'function' && isPrivacyPaused())) return;
                    if (capture && typeof capture.dataUrl === 'string' && capture.dataUrl.startsWith('data:image/')) {
                        screenshotDataUrl = typeof redactScreenshotForPrivacy === 'function'
                            ? await redactScreenshotForPrivacy(capture.dataUrl)
                            : capture.dataUrl;
                    } else {
                        screenUnavailable = true;
                    }
                } catch {
                    screenUnavailable = true;
                } finally {
                    if (panelRoot?.style) panelRoot.style.visibility = previousVisibility;
                }
            }
            if (!screenshotDataUrl && remembered?.screenshotDataUrl) {
                screenshotDataUrl = remembered.screenshotDataUrl;
                rememberedScreenUsed = true;
                screenUnavailable = false;
            }
            const combinedPageText = (remembered && typeof buildCombinedAskPageText === 'function' && (remembered.url !== pageUrl || !pageText))
                ? buildCombinedAskPageText(remembered, pageUrl, pageText)
                : pageText;
            if (!question && !combinedPageText && !screenshotDataUrl) {
                showError('Enter a question, open a page with readable text, or focus the tab for screen capture.');
                return;
            }

            if (typeof askRememberedContext !== 'undefined' && !rememberedScreenUsed && (screenshotDataUrl || (pageText && !askRememberedContext))) {
                const storedShot = screenshotDataUrl && typeof compressAskScreenshot === 'function'
                    ? await compressAskScreenshot(screenshotDataUrl)
                    : '';
                askRememberedContext = {
                    url: pageUrl,
                    title: typeof document !== 'undefined' && typeof document.title === 'string' ? document.title.trim() : '',
                    pageText: (pageText || askRememberedContext?.pageText || '').slice(0, 20000),
                    screenshotDataUrl: storedShot || askRememberedContext?.screenshotDataUrl || '',
                    capturedAt: Date.now(),
                };
            }

            const payload: Record<string, unknown> = { question };
            if (combinedPageText) payload.page_text = combinedPageText;
            if (pageUrl) payload.url = pageUrl;
            if (screenshotDataUrl) payload.image = screenshotDataUrl;
            if (thread && thread.length > 0) {
                payload.history = thread.slice(-12).map(turn => ({ role: turn.role, content: turn.content }));
            }

            const response = await apiRequest('/ask', 'POST', payload);
            if (myPrivacyGen !== (typeof privacyTaskGeneration === 'number' ? privacyTaskGeneration : 0)
                || (typeof isPrivacyPaused === 'function' && isPrivacyPaused())) return;
            const askDetail = response.data?.detail;
            if (!response.ok) throw new Error(typeof askDetail === 'string' ? askDetail : (!Array.isArray(askDetail) && askDetail?.message) || 'Question request failed.');

            const recognized = typeof response.data.recognized_question === 'string'
                ? response.data.recognized_question.trim() : '';
            const screenUsed = Boolean(response.data.screen_used ?? (screenshotDataUrl && response.data.provider !== 'ollama'));
            const answerText = String(response.data.answer || '');
            if (thread) {
                thread.push({
                    role: 'user',
                    content: question || recognized || 'Read the screen and answer the question.',
                });
                thread.push({
                    role: 'assistant',
                    content: answerText,
                    recognized_question: (recognized && recognized.toLowerCase() !== question.toLowerCase()) ? recognized : '',
                    provider: String(response.data.provider || ''),
                    model: String(response.data.model || ''),
                    uncertain: Boolean(response.data.uncertain),
                    screenUsed,
                    rememberedScreenUsed: rememberedScreenUsed && screenUsed,
                    pageChars: combinedPageText.length,
                });
                if (thread.length > 20) thread.splice(0, thread.length - 20);
                if (input) input.value = '';
                if (typeof customQuestionText === 'string') customQuestionText = '';
            }
            if (typeof persistAskMemory === 'function') persistAskMemory();
            if (typeof updateAskMemoryBadge === 'function') updateAskMemoryBadge();
            const clearBtn = typeof document.getElementById === 'function'
                ? document.getElementById('assistant-ask-clear-btn') as HTMLButtonElement | null
                : null;
            if (clearBtn) clearBtn.hidden = !(thread && thread.length > 0 || (typeof askRememberedContext !== 'undefined' && Boolean(askRememberedContext)));

            let container = document.getElementById('assistant-results');
            if (!container && typeof selectedTab !== 'undefined' && selectedTab === 'qa' && typeof render === 'function') {
                selectedTab = typeof selectedMode !== 'undefined' ? selectedMode : 'auto';
                if (typeof isCollapsed !== 'undefined') isCollapsed = false;
                render();
                container = document.getElementById('assistant-results');
            }
            if (!container) {
                if (typeof showAutomationNotice === 'function') showAutomationNotice(answerText);
                if (typeof lastResultSummary !== 'undefined') {
                    lastResultSummary = 'OK';
                    if (typeof render === 'function') render();
                }
                return;
            }
            renderAskThread(container, {
                question,
                answer: answerText,
                recognized,
                provider: String(response.data.provider || ''),
                model: String(response.data.model || ''),
                uncertain: Boolean(response.data.uncertain),
                screenUsed,
                rememberedScreenUsed: rememberedScreenUsed && screenUsed,
                pageChars: combinedPageText.length,
                screenUnavailable,
            });
        } catch (error) {
            showError(`Question error: ${error.message}`);
        } finally {
            isScanning = false;
            updateScanControls();
        }
    }

    // ── Helpers ───────────────────────────────────────────────────────────────
    function showCodingLanguageChoice(message, mode) {
        const container = document.getElementById('assistant-results');
        if (!container) return;
        container.replaceChildren();
        const label = document.createElement('label');
        label.textContent = message + ' Language for this scan: ';
        const input = document.createElement('input');
        input.type = 'text'; input.placeholder = 'e.g. C++17, Java 21, PostgreSQL'; input.maxLength = 80;
        const button = document.createElement('button');
        button.className = 'assistant-btn'; button.textContent = 'Scan in this language';
        label.appendChild(input); container.append(label, button);
        button.onclick = event => {
            if (!isTrustedPanelGesture(event) || !input.value.trim()) return;
            if (mode === 'vision') void visionScan(input.value.trim(), 'code');
            else void scanPage(input.value.trim());
        };
        input.focus();
    }

    function setLoading(msg) {
        const c = document.getElementById('assistant-results');
        if (c) {
            c.innerHTML = `<div class="assistant-loading"><div class="assistant-spinner"></div>${escapeHtml(msg)}</div>`;
        } else {
            lastResultSummary = "WAIT";
            render();
        }
    }

    // Result rendering happens before the async scan finishes. Do not re-render
    // the panel afterwards (that would erase the result); just unlock its
    // buttons so the next Text or Vision scan works immediately.
    function updateScanControls() {
        for (const id of ['assistant-scan-btn', 'assistant-vision-btn', 'assistant-ask-btn']) {
            const button = document.getElementById(id) as HTMLButtonElement;
            if (button) button.disabled = isScanning;
        }
    }

    function showError(msg) {
        const c = document.getElementById('assistant-results');
        if (c) {
            const errorDiv = document.createElement('div');
            errorDiv.className = 'assistant-error';
            errorDiv.textContent = msg;
            c.innerHTML = '';
            c.appendChild(errorDiv);
        } else {
            lastResultSummary = "ERR";
            if (!isMinimalMode && selectedTab === 'qa' && typeof showAutomationNotice === 'function') {
                showAutomationNotice(msg);
            }
            render();
        }
    }

    function detectPracticeType() {
        if (selectedMode !== 'auto') return selectedMode;
        const visible = (node: Element) => !node.closest('#assistant-root,nav,header,footer,aside');
        const hasPassword = [...document.querySelectorAll('input[type="password"]')].some(visible);
        const path = window.location?.pathname || '';
        const isLoginPath = /\/(?:login|sign-?in|sign-?up|register|auth|sso|forgot-password|reset-password|otp|verify-otp)(?:\/|$)/i.test(path);
        const hasEditor = Boolean(document.querySelector('.ace_editor,.monaco-editor,.CodeMirror,.cm-editor'));
        if (hasPassword || (isLoginPath && !hasEditor)) return "auto";

        const radios = [...document.querySelectorAll('input[type="radio"],[role="radio"]')].filter(visible);
        const checkboxes = [...document.querySelectorAll('input[type="checkbox"],[role="checkbox"]')].filter(node => {
            if (!visible(node)) return false;
            const form = node.closest('form');
            if (form?.querySelector('input[type="password"]')) return false;
            const lbl = (node.closest('label')?.textContent || node.getAttribute('aria-label') || '').trim();
            return !/^(?:remember\s*me|keep\s+me\s+(?:signed|logged)\s+in|stay\s+signed\s+in|show\s+password|accept.*terms|privacy\s*policy|cookie)/i.test(lbl);
        });
        const hasInputs = radios.length >= 2 || checkboxes.length >= 2;
        // Sample main content rather than navigation chrome so sidebar labels
        // (e.g. "MCQ Practice" / "Coding Practice") do not misclassify pages.
        const mainRegion = document.querySelector('main, [role="main"], article');
        const sourceText = mainRegion
            ? (mainRegion.textContent || '')
            : (document.body.textContent || '');
        const upperText = sourceText.substring(0, 2000).toUpperCase();
        const title = (document.title || '').toUpperCase();

        // Detect aptitude/math pages FIRST (before generic MCQ detection)
        const aptitudeKeywords = ["APTITUDE", "QUANTITATIVE", "PERCENTAGE", "PROFIT AND LOSS", "PROFIT & LOSS",
            "SIMPLE INTEREST", "COMPOUND INTEREST", "TIME AND WORK", "TIME & WORK", "TIME AND DISTANCE",
            "TIME & DISTANCE", "RATIO AND PROPORTION", "RATIO & PROPORTION", "AVERAGE", "MIXTURE",
            "ALLIGATION", "PROBABILITY", "PERMUTATION", "COMBINATION", "LOGARITHM", "ARITHMETIC",
            "NUMBER SYSTEM", "MENSURATION", "ALGEBRA", "TRIGONOMETRY", "GEOMETRY", "BOATS AND STREAMS",
            "TRAINS", "PIPES AND CISTERN", "AGES", "CLOCK", "CALENDAR"];
        const isAptitude = aptitudeKeywords.some(kw => upperText.includes(kw) || title.includes(kw));
        if (isAptitude) return "aptitude";

        // Generic MCQ / Coding detection
        if (hasInputs) return "mcq";
        if (upperText.includes("MCQ PRACTICE") || /\bQUIZ\b|\bMCQ\b/.test(upperText)) return "mcq";
        if (upperText.includes("CODING PRACTICE") || hasEditor) return "code";
        if (title.includes("MCQ")) return "mcq";
        if (title.includes("CODING")) return "code";
        return "auto";
    }

    function selectTab(tab) {
        selectedTab = tab;
        if (tab !== 'qa') selectedMode = tab;
        render();
    }

    function bindTabKeyboardNavigation() {
        const tabs = [...root.querySelectorAll<HTMLElement>('[role="tab"]')];
        tabs.forEach((tab, index) => {
            tab.addEventListener('keydown', (event) => {
                let nextIndex = null;
                if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
                if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
                if (event.key === 'Home') nextIndex = 0;
                if (event.key === 'End') nextIndex = tabs.length - 1;
                if (nextIndex === null) return;
                event.preventDefault();
                const tabOrder = ['auto', 'mcq', 'aptitude', 'code', 'qa'];
                const nextTab = tabOrder[nextIndex];
                if (nextTab) selectTab(nextTab);
                else tabs[nextIndex].click();
                root.querySelectorAll<HTMLElement>('[role="tab"]')[nextIndex]?.focus();
            });
        });
    }

    function scanPanelMarkup() {
        const safeQuestion = escapeHtml(customQuestionText);
        const safeScratchpad = escapeHtml(scratchpadText);
        return `
            <section class="assistant-scan-panel" id="assistant-scan-panel" role="tabpanel" aria-labelledby="mode-${selectedTab === 'aptitude' ? 'apt' : selectedTab}">
                <div class="assistant-question-controls">
                    <input id="assistant-question-input" type="text" value="${safeQuestion}" maxlength="6000" placeholder="Ask a question or guide a scan..." />
                </div>
                <div class="assistant-btn-row">
                    <button class="assistant-btn" id="assistant-scan-btn">⚡ Scan (Text)</button>
                    <button class="assistant-btn secondary" id="assistant-vision-btn">⌁ Scan (Vision)</button>
                    <button class="assistant-btn secondary" id="assistant-ask-btn" type="button" title="Capture screen (optional), scan the entire page, remember this chat, and answer">Ask question</button>
                </div>
                <div class="assistant-ask-options">
                    <label class="assistant-ask-toggle" title="Attach the current visible screen so Ask can read diagrams, charts, equations, and visual layout">
                        <input id="assistant-ask-share-screen" type="checkbox" ${askShareScreen ? 'checked' : ''} />
                        <span>Share screen</span>
                    </label>
                    <div class="assistant-ask-actions">
                        <button class="assistant-ask-clear" id="assistant-ask-pin-btn" type="button" title="Capture and remember the current screen and page text across tabs (like Ask Gemini)">Remember screen</button>
                        <button class="assistant-ask-clear" id="assistant-ask-clear-btn" type="button" ${(askConversation.length || askRememberedContext) ? '' : 'hidden'} title="Clear Ask conversation and remembered screen">New chat</button>
                    </div>
                </div>
                <div class="assistant-ask-memory" id="assistant-ask-memory-status" ${askRememberedContext ? '' : 'hidden'}>${escapeHtml(formatAskMemoryLabel(askRememberedContext))}</div>
                ${['auto','code'].includes(selectedMode) ? '<label class="assistant-code-approach">Language override for this scan (optional)<input id="assistant-code-language" type="text" maxlength="80" placeholder="e.g. C++17, Java 21, PostgreSQL"></label>' : ''}
                <div class="assistant-body" id="assistant-results">
                    <div class="assistant-placeholder">No results yet.<br><small>Press <kbd>\`</kbd> to open or <kbd>]</kbd> to close.</small></div>
                </div>
                <div class="assistant-scratchpad-wrap">
                    <label for="assistant-scratchpad">Code scratchpad</label>
                    <textarea id="assistant-scratchpad" rows="6" spellcheck="false" placeholder="Paste or edit code here without changing the webpage">${safeScratchpad}</textarea>
                </div>
            </section>
        `;
    }

    function qaControlMarkup() {
        const activeCodingLanguage = typeof preferredCodingLanguage === 'string' ? preferredCodingLanguage : 'cpp';
        return `
            <section class="assistant-qa-panel" id="assistant-qa-panel" role="tabpanel" aria-labelledby="mode-qa">
                <div class="assistant-qa-heading">
                    <div>
                        <p class="assistant-eyebrow">AUTHORIZED AUTOMATION</p>
                        <h4>QA Control</h4>
                    </div>
                    <span class="assistant-qa-state" id="assistant-automation-state" aria-live="polite">${automation.state}</span>
                </div>
                <div class="assistant-automation-status" id="assistant-automation-status" aria-live="polite"></div>
                <div class="assistant-automation-status" id="assistant-backend-build" hidden></div>
                <dl class="assistant-qa-details">
                    <div class="assistant-qa-wide"><dt>Current page</dt><dd id="assistant-automation-page">—</dd></div>
                    <div><dt>Completed</dt><dd id="assistant-automation-completed">0</dd></div>
                    <div><dt>Progress</dt><dd id="assistant-automation-progress">0 / —</dd></div>
                    <div class="assistant-qa-wide"><dt>Current question</dt><dd id="assistant-automation-question">—</dd></div>
                    <div class="assistant-qa-wide"><dt>Coding language</dt><dd><select id="assistant-qa-language" data-panel-control="qa-coding-language" aria-label="Preferred coding language" style="width:100%;padding:3px 6px;border:1px solid var(--line-strong);border-radius:4px;background:transparent;color:var(--ink);font:inherit;color-scheme:inherit;"><option value="cpp" ${activeCodingLanguage === 'cpp' ? 'selected' : ''}>C++ (Default — auto-switch)</option><option value="auto" ${activeCodingLanguage === 'auto' ? 'selected' : ''}>Auto (Page Language)</option><option value="python" ${activeCodingLanguage === 'python' ? 'selected' : ''}>Python</option><option value="java" ${activeCodingLanguage === 'java' ? 'selected' : ''}>Java</option><option value="javascript" ${activeCodingLanguage === 'javascript' ? 'selected' : ''}>JavaScript / Node.js (Backend)</option><option value="typescript" ${activeCodingLanguage === 'typescript' ? 'selected' : ''}>TypeScript</option><option value="c" ${activeCodingLanguage === 'c' ? 'selected' : ''}>C</option><option value="csharp" ${activeCodingLanguage === 'csharp' ? 'selected' : ''}>C#</option><option value="go" ${activeCodingLanguage === 'go' ? 'selected' : ''}>Go</option><option value="sql" ${activeCodingLanguage === 'sql' ? 'selected' : ''}>SQL</option><option value="web" ${activeCodingLanguage === 'web' ? 'selected' : ''}>Web (HTML/CSS/JS)</option></select></dd></div>
                </dl>
                <div id="assistant-qa-ide-guide" class="assistant-qa-code-preview" hidden></div>
                <div class="assistant-qa-latest" id="assistant-journal-list-clock" hidden></div>
                <div class="assistant-qa-latest" id="assistant-automation-latest" aria-live="polite"></div>
                <div id="assistant-journal-slot"></div>
                <div class="assistant-automation-actions assistant-qa-actions">
                    <button class="assistant-auto-btn start" id="assistant-auto-start-btn" aria-keyshortcuts="Alt+A Alt+Shift+A" title="Start automation (Alt + A)">▶ Start automation</button>
                    <button class="assistant-auto-btn" id="assistant-auto-pause-btn" aria-keyshortcuts="Alt+A Alt+Shift+A" title="Pause or resume (Alt + A)" disabled>Pause</button>
                    <button class="assistant-auto-btn stop" id="assistant-auto-stop-btn" disabled>■ Stop</button>
                </div>
                <div class="assistant-automation-actions assistant-qa-single-actions">
                    <button class="assistant-auto-btn" id="assistant-auto-answer-submit-btn" type="button" aria-keyshortcuts="Shift+4" title="Answer and submit current question (Shift + 4)">✓ Answer &amp; submit</button>
                    <button class="assistant-auto-btn" id="assistant-auto-select-only-btn" type="button" aria-keyshortcuts="Shift+3" title="Select answer without submitting (Shift + 3)">◎ Select only</button>
                </div>
                <button class="assistant-auto-btn" id="assistant-qa-paste-code-btn" data-panel-control="qa-paste-code" type="button" style="width:100%;margin-top:4px;" title="Generate (if needed) and paste the whole code directly into the editor without submitting">⇩ Paste whole code</button>
                <button class="assistant-auto-btn" id="assistant-qa-remember-btn" data-panel-control="qa-remember-question" type="button" style="width:100%;margin-top:4px;" title="Remember the current CCBP or Topin backend question for use inside the IDE">Remember question</button>
                <div id="assistant-qa-code-preview" class="assistant-qa-code-preview" hidden></div>
                <div class="assistant-qa-shortcuts" aria-label="QA Control keyboard shortcuts">
                    <div class="assistant-qa-shortcuts-title">Keyboard Shortcuts</div>
                    <div class="assistant-qa-shortcut-row"><span>Start / Pause / Resume</span><kbd>Alt + A</kbd></div>
                    <div class="assistant-qa-shortcut-row"><span>Answer and submit</span><kbd>Shift + 4</kbd></div>
                    <div class="assistant-qa-shortcut-row"><span>Select without submitting</span><kbd>Shift + 3</kbd></div>
                </div>
                <button class="assistant-auto-btn" id="assistant-export-question-btn">Export question details</button>
            </section>
        `;
    }

    function buildQuestionDiagnostic(doc) {
        const text = node => (node.textContent || '').replace(/\s+/g, ' ').trim();
        const prompts = [...doc.querySelectorAll('p,h1,h2,h3,h4,div,span')].filter(node =>
            !node.closest('#assistant-root') && /rearrange|drag and drop to order/i.test(text(node))
            && ![...node.children].some(child => /rearrange|drag and drop to order/i.test(text(child))));
        for (const prompt of prompts) {
            for (let region = prompt.parentElement; region && region !== doc.body; region = region.parentElement) {
                if (!/submit/i.test(text(region)) || region.querySelector('#assistant-root')) continue;
                const clone = region.cloneNode(true);
                clone.querySelectorAll('script,style,iframe,img,video,canvas,#assistant-root').forEach(node => node.remove());
                for (const node of [clone, ...clone.querySelectorAll('*')]) {
                    for (const attribute of [...node.attributes]) {
                        if (!/^(class|id|role|tabindex|draggable|type|disabled|aria-[\w-]+|data-(rbd|rfd|dnd|sortable)[\w-]*)$/.test(attribute.name)) node.removeAttribute(attribute.name);
                    }
                    if (node.matches('input,textarea')) { node.removeAttribute('value'); node.textContent = ''; }
                }
                return clone.outerHTML;
            }
        }
        return null;
    }

    function exportQuestionDiagnostic(returnData = false) {
        const html = buildQuestionDiagnostic(document);
        if (!html) { automation.error = 'Open the drag-and-drop question before exporting details.'; updateAutomationUI(); return null; }
        if (returnData) return html;
        const url = URL.createObjectURL(new Blob([html], { type: 'text/plain' }));
        const link = document.createElement('a');
        link.href = url; link.download = 'question-controls.txt'; link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        return html;
    }

    // ── Render ────────────────────────────────────────────────────────────────
    function render() {
        if (disposed) return;
        if (typeof syncCollaborativeDisclosure === 'function') syncCollaborativeDisclosure();
        if (typeof isFullPrivacyLocked === 'function' && isFullPrivacyLocked()) {
            if (!isCollapsed) {
                renderPrivacyLockedPanel();
                return;
            }
            const isRecording = Boolean(privacyState?.recordingPrivacyActive || privacyState?.mode === 'recording');
            const isShareSafe = !isRecording && Boolean(privacyState?.shareSafeActive || privacyState?.mode === 'share-safe');
            const badgeCls = isRecording ? 'recording' : (isShareSafe ? 'share-safe' : 'privacy');
            const badgeText = isRecording ? 'REC' : (isShareSafe ? 'SHS' : 'PRV');
            const badgeLabel = isRecording ? 'Recording Privacy Mode Active' : (isShareSafe ? 'Share-Safe Mode Active' : 'Privacy Mode Active');
            root.innerHTML = `
                <button class="assistant-tab collapsed assistant-privacy-badge ${badgeCls}" id="assistant-trigger" type="button" aria-label="${badgeLabel}" title="${badgeLabel} (AI Paused)">
                    <span class="assistant-mark" aria-hidden="true">${badgeText}</span>
                </button>
            `;
            document.getElementById('assistant-trigger').onclick = () => { openPanel(); };
            return;
        }
        window.BrowserAssistantJournal?.detach();
        scheduleSurfaceTones();
        if (isCollapsed) {
            const content = lastResultSummary || "";
            // Escape for safe attribute injection (B7)
            const safeContent = content.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
            root.innerHTML = `
                <button class="assistant-tab collapsed ${content ? 'has-answer' : ''}" id="assistant-trigger" type="button" aria-label="Open Browser Assistant" title="Browser Assistant v${extensionVersion}" data-content="${safeContent}">
                    <span class="assistant-mark" aria-hidden="true">BA</span>
                    ${isMinimalMode ? '<div class="assistant-mode-indicator">MIN</div>' : ''}
                </button>
            `;
            document.getElementById('assistant-trigger').onclick = () => {
                lastResultSummary = "";
                openPanel();
            };
        } else {
            const statusDot = serverOnline === false
                ? '<span class="status-dot offline" title="Server offline"></span>'
                : serverOnline === true
                    ? '<span class="status-dot online" title="Server online"></span>'
                    : '<span class="status-dot unknown" title="Checking server…"></span>';

            root.innerHTML = `
                <div class="assistant-tab" id="assistant-panel">
                    <div class="assistant-header">
                        <div class="assistant-title-row">
                            <span class="assistant-mark" aria-hidden="true">BA</span>
                            <h3 class="assistant-title">Browser Assistant <span class="assistant-build">v${extensionVersion}</span></h3>
                            ${statusDot}
                        </div>
                        <div class="assistant-header-actions">
                            <button class="assistant-icon-btn" id="assistant-history-btn" type="button" aria-label="Open Scan History" title="Scan History">
                                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7M3 4v5h5M12 7v5l3.5 2"/></svg>
                            </button>
                            <button class="assistant-close" id="assistant-close-btn" type="button" aria-label="Close Browser Assistant" title="Close">&times;</button>
                        </div>
                    </div>
                    <div class="assistant-content">
                        <div class="assistant-mode-switcher" role="tablist" aria-label="Browser Assistant modes">
                            <button class="mode-btn ${selectedTab === 'auto' ? 'active' : ''}" id="mode-auto" type="button" role="tab" aria-selected="${selectedTab === 'auto'}" aria-controls="assistant-scan-panel" tabindex="${selectedTab === 'auto' ? '0' : '-1'}">AUTO</button>
                            <button class="mode-btn ${selectedTab === 'mcq' ? 'active' : ''}" id="mode-mcq" type="button" role="tab" aria-selected="${selectedTab === 'mcq'}" aria-controls="assistant-scan-panel" tabindex="${selectedTab === 'mcq' ? '0' : '-1'}">MCQ</button>
                            <button class="mode-btn ${selectedTab === 'aptitude' ? 'active' : ''}" id="mode-apt" type="button" role="tab" aria-selected="${selectedTab === 'aptitude'}" aria-controls="assistant-scan-panel" tabindex="${selectedTab === 'aptitude' ? '0' : '-1'}">MATH</button>
                            <button class="mode-btn ${selectedTab === 'code' ? 'active' : ''}" id="mode-code" type="button" role="tab" aria-selected="${selectedTab === 'code'}" aria-controls="assistant-scan-panel" tabindex="${selectedTab === 'code' ? '0' : '-1'}">CODE</button>
                            <button class="mode-btn qa-tab ${selectedTab === 'qa' ? 'active' : ''}" id="mode-qa" type="button" role="tab" aria-label="QA Control" aria-selected="${selectedTab === 'qa'}" aria-controls="assistant-qa-panel" tabindex="${selectedTab === 'qa' ? '0' : '-1'}">QA CONTROL</button>
                        </div>
                        ${selectedTab === 'qa' ? qaControlMarkup() : scanPanelMarkup()}
                    </div>
                </div>
            `;

            document.getElementById('assistant-close-btn').onclick = closePanel;
            document.getElementById('mode-auto').onclick = () => selectTab('auto');
            document.getElementById('mode-mcq').onclick  = () => selectTab('mcq');
            document.getElementById('mode-apt').onclick  = () => selectTab('aptitude');
            document.getElementById('mode-code').onclick = () => selectTab('code');
            document.getElementById('mode-qa').onclick = () => selectTab('qa');
            bindTabKeyboardNavigation();
            document.getElementById('assistant-history-btn').onclick = openHistory;
            document.getElementById('assistant-scan-btn')?.addEventListener('click', () => { void scanPage(); });
            document.getElementById('assistant-vision-btn')?.addEventListener('click', () => { void visionScan(); });
            document.getElementById('assistant-ask-btn')?.addEventListener('click', askQuestion);
            const shareScreenToggle = document.getElementById('assistant-ask-share-screen') as HTMLInputElement | null;
            shareScreenToggle?.addEventListener('change', () => {
                askShareScreen = shareScreenToggle.checked;
                try { void chrome.storage?.local?.set({ assistantAskShareScreen: askShareScreen }); } catch {}
            });
            document.getElementById('assistant-ask-pin-btn')?.addEventListener('click', () => { void pinAskScreen(); });
            document.getElementById('assistant-ask-clear-btn')?.addEventListener('click', () => {
                askConversation = [];
                askRememberedContext = null;
                persistAskMemory();
                updateAskMemoryBadge();
                const results = document.getElementById('assistant-results');
                if (results) {
                    results.replaceChildren();
                    const placeholder = document.createElement('div');
                    placeholder.className = 'assistant-placeholder';
                    placeholder.textContent = 'Started a new conversation. Click Remember screen or Ask question to read this screen.';
                    results.append(placeholder);
                }
            });
            const questionInput = document.getElementById('assistant-question-input') as HTMLInputElement | null;
            questionInput?.addEventListener('input', () => { customQuestionText = questionInput.value; });
            const scratchpad = document.getElementById('assistant-scratchpad') as HTMLTextAreaElement | null;
            scratchpad?.addEventListener('input', () => { scratchpadText = scratchpad.value; });
            questionInput?.addEventListener('keydown', (ev) => {
                if (ev.key === 'Enter' && !ev.shiftKey) {
                    ev.preventDefault();
                    void askQuestion();
                }
            });
            document.getElementById('assistant-auto-start-btn')?.addEventListener('click', () => toggleDirectAutomation(true));
            document.getElementById('assistant-auto-answer-submit-btn')?.addEventListener('click', () => runSingleQuestionAutomation(true));
            document.getElementById('assistant-auto-select-only-btn')?.addEventListener('click', () => runSingleQuestionAutomation(false));
            document.getElementById('assistant-qa-paste-code-btn')?.addEventListener('click', () => { void pasteWholeCodeIntoEditor(); });
            document.getElementById('assistant-qa-remember-btn')?.addEventListener('click', () => { rememberBackendQuestionFromPage(false); });
            document.getElementById('assistant-export-question-btn')?.addEventListener('click', () => exportQuestionDiagnostic());
            updateBackendIdeGuide();
            updateQaCodePreview();
            document.getElementById('assistant-auto-pause-btn')?.addEventListener('click', pauseOrResumeAutomation);
            document.getElementById('assistant-auto-stop-btn')?.addEventListener('click', () => stopAutomation());
            const qaLanguageSelect = document.getElementById('assistant-qa-language') as HTMLSelectElement | null;
            if (qaLanguageSelect) {
                qaLanguageSelect.value = preferredCodingLanguage;
                qaLanguageSelect.addEventListener('change', () => {
                    preferredCodingLanguage = qaLanguageSelect.value || 'cpp';
                    try { void chrome.storage?.local?.set({ assistantPreferredCodingLanguage: preferredCodingLanguage }); } catch {}
                });
            }
            updateAutomationUI();

            // Disable scan buttons while a scan is in progress (B3: prevent double-click)
            if (isScanning) {
                const textScan = document.getElementById('assistant-scan-btn') as HTMLButtonElement;
                const visionScanButton = document.getElementById('assistant-vision-btn') as HTMLButtonElement;
                const askBtn = document.getElementById('assistant-ask-btn') as HTMLButtonElement;
                if (textScan) textScan.disabled = true;
                if (visionScanButton) visionScanButton.disabled = true;
                if (askBtn) askBtn.disabled = true;
            }
        }
    }

    function updateBackendIdeGuide() {
        const container = document.getElementById('assistant-qa-ide-guide');
        if (!container) return;
        const ide = window.BrowserAssistantCoding?.parseIdeUrl?.(location) || null;
        const matched = matchRememberedBackendQuestion();
        const question = matched.question;
        const matchKind = matched.matchKind;
        const activeKey = matched.key;
        const activeSolution = (activeKey && typeof backendSolutionsByKey !== 'undefined' && backendSolutionsByKey?.[activeKey])
            ? backendSolutionsByKey[activeKey]
            : lastGeneratedCode;
        const storedFiles = activeSolution?.files && typeof activeSolution.files === 'object' ? activeSolution.files : null;
        const allSaved = typeof rememberedQuestionsList === 'function' ? rememberedQuestionsList() : [];
        if (!question && !ide && !storedFiles && !allSaved.length) {
            container.hidden = true;
            container.replaceChildren();
            return;
        }
        container.hidden = false;
        const activeFile = ide ? (window.BrowserAssistantCoding?.extractActiveIdeFilePath?.(document) || '') : '';
        const doNotModifyList = (activeSolution?.do_not_modify?.length ? activeSolution.do_not_modify : question?.predefinedFiles) || [];
        const submitCmd = activeSolution?.submit_command || question?.submitCommand || (ide?.workspace ? `ccbp submit ${ide.workspace}` : '');
        const createdSet = new Set<string>(activeSolution?.create_files || []);
        const editedSet = new Set<string>(activeSolution?.edit_files || []);
        const fileList = storedFiles
            ? Object.keys(storedFiles)
            : (question?.targetFiles || []);
        const splitFn = typeof splitIdeFolderAndFile === 'function'
            ? splitIdeFolderAndFile
            : (p: string) => {
                const c = String(p || '').trim().replace(/^\.\//, '');
                const i = c.lastIndexOf('/');
                return i <= 0 ? { folder: '(root)', name: c } : { folder: `${c.slice(0, i)}/`, name: c.slice(i + 1) };
            };
        const terminalCmd = storedFiles && window.BrowserAssistantCoding?.buildTerminalCreateCommand
            ? window.BrowserAssistantCoding.buildTerminalCreateCommand(storedFiles, doNotModifyList)
            : '';
        const savedListHtml = allSaved.length
            ? `<div class="assistant-ide-guide-note" style="margin-bottom:4px;"><strong>Remembered questions (${allSaved.length}):</strong>${allSaved.map((entry, idx) => {
                const isSelected = entry.key === activeKey;
                const status = entry.solved ? 'SOLVED' : 'SAVED';
                const shortTitle = entry.question.title || `Question ${idx + 1}`;
                const wsTag = entry.question.workspace ? ` · ${entry.question.workspace}` : '';
                return `<div style="display:flex;align-items:center;gap:4px;margin-top:3px;">
                    <button class="assistant-copy-btn${isSelected ? ' copied' : ''}" data-ide-select-q="${escapeHtml(entry.key)}" type="button" style="flex:1;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:${isSelected ? '700' : '500'};" title="${escapeHtml(shortTitle)}">Q${idx + 1}: ${escapeHtml(shortTitle)}${escapeHtml(wsTag)} · ${status}</button>
                    <button class="assistant-copy-btn" data-ide-remove-q="${escapeHtml(entry.key)}" type="button" aria-label="Remove remembered question ${idx + 1}" title="Remove">×</button>
                </div>`;
            }).join('')}</div>`
            : '';
        const predefHtml = doNotModifyList.length
            ? `<div class="assistant-code-approach"><strong>Do NOT modify:</strong> ${doNotModifyList.map(escapeHtml).join(', ')}</div>`
            : '';
        const targetHtml = fileList.length
            ? `<div class="assistant-code-approach" style="margin-top:4px;"><strong>Folders &amp; files (${storedFiles ? 'ready' : 'create/edit'}):</strong>${fileList.map((filePath, idx) => {
                const { folder, name } = splitFn(filePath);
                const isOpen = Boolean(activeFile && matchBackendFileByActiveTab(activeFile, [filePath]));
                const badge = isOpen ? 'OPEN NOW' : (createdSet.has(filePath) ? 'CREATE' : (editedSet.has(filePath) ? 'EDIT' : 'CREATE/EDIT'));
                const actionBtns = storedFiles
                    ? `<button class="assistant-paste-btn" data-ide-paste-idx="${idx}" type="button">Paste</button><button class="assistant-copy-btn" data-ide-copy-idx="${idx}" type="button">Copy</button>`
                    : '';
                return `<div style="display:flex;align-items:center;justify-content:space-between;gap:4px;margin-top:3px;font-size:11px;">
                    <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(filePath)}"><code>${escapeHtml(folder)}</code><strong>${escapeHtml(name)}</strong> · ${escapeHtml(badge)}</span>
                    <span style="display:flex;gap:3px;flex-shrink:0;">${actionBtns}</span>
                </div>`;
            }).join('')}</div>`
            : '';
        const activeHtml = activeFile
            ? `<div class="assistant-code-complexity">Open editor tab: ${escapeHtml(activeFile)}</div>`
            : '';
        const termHtml = terminalCmd
            ? `<button class="assistant-copy-btn" id="assistant-ide-copy-terminal" type="button" style="width:100%;margin-top:6px;">Copy command: create folders &amp; write all files</button>`
            : '';
        const submitHtml = submitCmd
            ? `<div style="display:flex;align-items:center;gap:4px;margin-top:4px;"><code style="flex:1;padding:2px 5px;border:1px solid var(--line-strong);border-radius:4px;font-size:11px;user-select:all;">${escapeHtml(submitCmd)}</code><button class="assistant-copy-btn" id="assistant-ide-copy-submit" type="button">Copy</button></div>`
            : '';
        container.innerHTML = `
            <div class="assistant-code-header">
                <span>${escapeHtml(question ? question.title : (activeSolution?.title || `IDE ${ide?.workspace || ''}`))}${matchKind ? ` · ${escapeHtml(matchKind)}` : ''}</span>
            </div>
            ${savedListHtml}${activeHtml}${predefHtml}${targetHtml}${termHtml}${submitHtml}
            ${question ? `<button class="assistant-auto-btn start" id="assistant-ide-solve-btn" type="button" style="width:100%;margin-top:6px;">${storedFiles ? 'Re-solve this question' : 'Solve this remembered question'}</button>` : '<div class="assistant-code-approach">Open each question page once to auto-remember all 3 questions.</div>'}
        `;
        container.querySelectorAll<HTMLButtonElement>('[data-ide-select-q]').forEach(btn => {
            const k = btn.dataset.ideSelectQ;
            if (k && typeof selectRememberedBackendQuestion === 'function') btn.onclick = () => selectRememberedBackendQuestion(k);
        });
        container.querySelectorAll<HTMLButtonElement>('[data-ide-remove-q]').forEach(btn => {
            const k = btn.dataset.ideRemoveQ;
            if (k && typeof removeRememberedBackendQuestion === 'function') btn.onclick = () => removeRememberedBackendQuestion(k);
        });
        if (storedFiles) {
            container.querySelectorAll<HTMLButtonElement>('[data-ide-copy-idx]').forEach(btn => {
                const f = fileList[Number(btn.dataset.ideCopyIdx)];
                if (f && storedFiles[f]) btn.onclick = () => copyToClipboard(storedFiles[f], '');
            });
            container.querySelectorAll<HTMLButtonElement>('[data-ide-paste-idx]').forEach(btn => {
                const f = fileList[Number(btn.dataset.idePasteIdx)];
                if (f && storedFiles[f]) btn.onclick = () => { void pasteWholeCodeIntoEditor(storedFiles[f], f); };
            });
        }
        const termBtn = document.getElementById('assistant-ide-copy-terminal');
        if (termBtn && terminalCmd) termBtn.onclick = () => copyToClipboard(terminalCmd, 'assistant-ide-copy-terminal');
        const copySubmit = document.getElementById('assistant-ide-copy-submit');
        if (copySubmit && submitCmd) copySubmit.onclick = () => copyToClipboard(submitCmd, 'assistant-ide-copy-submit');
        const solveBtn = document.getElementById('assistant-ide-solve-btn');
        if (solveBtn && question) solveBtn.onclick = () => { void solveRememberedBackendQuestion(question); };
    }

    async function solveRememberedBackendQuestion(question: AssistantBackendIdeQuestion) {
        if (typeof isPrivacyPaused === 'function' && isPrivacyPaused()) return;
        if (!question?.text || isScanning) return;
        const qKey = backendQuestionKey(question);
        if (qKey) rememberedBackendStore = { ...rememberedBackendStore, selectedKey: qKey, latest: question };
        isScanning = true;
        updateAutomationUI();
        try {
            const activeFile = window.BrowserAssistantCoding?.extractActiveIdeFilePath?.(document) || '';
            const metaLines = [
                `Question Title: ${question.title}`,
                question.submitCommand ? `Submit Command: ${question.submitCommand}` : '',
                question.predefinedFiles?.length ? `PREDEFINED FILES (DO NOT MODIFY): ${question.predefinedFiles.join(', ')}` : '',
                question.targetFiles?.length ? `FILES TO CREATE / EDIT: ${question.targetFiles.join(', ')}` : '',
                activeFile ? `Currently open file in IDE: ${activeFile}` : '',
            ].filter(Boolean).join('\n');
            const response = await apiRequest('/solve', 'POST', {
                url: question.url || location.href,
                practice_type: 'code',
                language: 'javascript',
                backend_project: true,
                review_before_submit: true,
                text: `${metaLines}\n\n${question.text}`,
            });
            if (!response?.ok) throw window.BrowserAssistantAnswerRequests.failure(response);
            const parsed = JSON.parse(response.data?.results || '[]');
            if (!Array.isArray(parsed) || !parsed.length) throw new Error('No backend solution was returned.');
            parsed.forEach((item: any) => {
                if (item && item.type === 'code') {
                    if (qKey) item.questionKey = qKey;
                    if (question.submitCommand && !item.submit_command) item.submit_command = question.submitCommand;
                    if ((!Array.isArray(item.do_not_modify) || !item.do_not_modify.length) && question.predefinedFiles?.length) {
                        item.do_not_modify = question.predefinedFiles;
                    }
                }
            });
            displayResults(parsed, response.data?.provider || 'backend-project');
        } catch (error) {
            const msg = error?.message || 'Failed to solve backend question.';
            automation.error = msg;
            if (typeof showAutomationNotice === 'function') showAutomationNotice(msg);
            updateAutomationUI();
        } finally {
            isScanning = false;
            updateAutomationUI();
        }
    }

    function updateQaCodePreview() {
        const container = document.getElementById('assistant-qa-code-preview');
        if (!container) return;
        const item = typeof lastGeneratedCode !== 'undefined' ? lastGeneratedCode : null;
        const fileEntries = item?.files && typeof item.files === 'object'
            ? Object.entries(item.files).filter(([, src]) => typeof src === 'string' && src.trim())
            : [];
        if (!item?.code && !fileEntries.length) {
            container.hidden = true;
            container.replaceChildren();
            return;
        }
        container.hidden = false;
        const meta = [item.time_complexity, item.space_complexity].filter(Boolean).map(escapeHtml).join(' · ');
        const langLabel = escapeHtml(formatLanguageName(item.language || 'cpp'));
        if (fileEntries.length) {
            const splitFn = typeof splitIdeFolderAndFile === 'function'
                ? splitIdeFolderAndFile
                : (p: string) => {
                    const c = String(p || '').trim().replace(/^\.\//, '');
                    const i = c.lastIndexOf('/');
                    return i <= 0 ? { folder: '(root)', name: c } : { folder: `${c.slice(0, i)}/`, name: c.slice(i + 1) };
                };
            container.innerHTML = `
                <div class="assistant-code-header">
                    <span>${escapeHtml(item.title || 'Backend Project')} · ${fileEntries.length} file(s)</span>
                </div>
                ${item.approach ? `<div class="assistant-code-approach">${escapeHtml(item.approach)}</div>` : ''}
                ${fileEntries.map(([name, src], idx) => {
                    const parts = splitFn(name);
                    return `<div style="margin-top:6px;">
                        <div class="assistant-code-header">
                            <span title="${escapeHtml(name)}"><code>${escapeHtml(parts.folder)}</code><strong>${escapeHtml(parts.name)}</strong></span>
                            <div style="display:flex;gap:4px;">
                                <button class="assistant-paste-btn" data-qa-file-paste="${idx}" type="button">Paste</button>
                                <button class="assistant-copy-btn" data-qa-file-copy="${idx}" type="button">Copy</button>
                            </div>
                        </div>
                        <pre class="assistant-code-block" style="max-height:140px;overflow:auto;user-select:text;"><code>${escapeHtml(src)}</code></pre>
                    </div>`;
                }).join('')}
            `;
            container.querySelectorAll<HTMLButtonElement>('[data-qa-file-copy]').forEach(btn => {
                const entry = fileEntries[Number(btn.dataset.qaFileCopy)];
                if (entry) btn.onclick = () => copyToClipboard(entry[1], '');
            });
            container.querySelectorAll<HTMLButtonElement>('[data-qa-file-paste]').forEach(btn => {
                const entry = fileEntries[Number(btn.dataset.qaFilePaste)];
                if (entry) btn.onclick = () => { void pasteWholeCodeIntoEditor(entry[1], entry[0]); };
            });
            return;
        }
        container.innerHTML = `
            <div class="assistant-code-header">
                <span>${escapeHtml(item.title || 'Solution')} · ${langLabel}</span>
                <div style="display:flex;gap:4px;">
                    <button class="assistant-copy-btn" id="assistant-qa-copy-code-btn" data-panel-control="qa-copy-code" type="button" aria-label="Copy code">Copy</button>
                </div>
            </div>
            ${item.approach ? `<div class="assistant-code-approach">${escapeHtml(item.approach)}</div>` : ''}
            ${meta ? `<div class="assistant-code-complexity">${meta}</div>` : ''}
            <pre class="assistant-code-block" style="max-height:220px;overflow:auto;user-select:text;"><code>${escapeHtml(item.code)}</code></pre>
        `;
        const copyBtn = document.getElementById('assistant-qa-copy-code-btn');
        if (copyBtn) copyBtn.onclick = () => copyToClipboard(item.code, 'assistant-qa-copy-code-btn');
    }

    function matchBackendFileByActiveTab(activeFile: string, candidates: string[]): string {
        if (!activeFile || !candidates.length) return '';
        const norm = (value: string) => value.trim().replace(/^\.\//, '');
        const activeNorm = norm(activeFile);
        const exact = candidates.find(item => norm(item) === activeNorm);
        if (exact) return exact;
        const activeBase = activeNorm.split('/').pop() || '';
        const baseMatches = candidates.filter(item => (norm(item).split('/').pop() || '') === activeBase);
        return baseMatches.length === 1 ? baseMatches[0] : '';
    }

    async function pasteWholeCodeIntoEditor(explicitCode?: string, targetLabel?: string) {
        const activeIdeFile = window.BrowserAssistantCoding?.extractActiveIdeFilePath?.(document) || '';
        const readonlyList = Array.isArray(lastGeneratedCode?.do_not_modify) ? lastGeneratedCode.do_not_modify : [];
        if (activeIdeFile && readonlyList.length && matchBackendFileByActiveTab(activeIdeFile, readonlyList)) {
            const allowed = Object.keys(lastGeneratedCode?.files || {});
            const hint = allowed.length ? ` Open one of: ${allowed.join(', ')}.` : '';
            const msg = `Blocked paste: ${activeIdeFile} is marked Do NOT modify.${hint}`;
            automation.error = msg;
            if (typeof showAutomationNotice === 'function') showAutomationNotice(msg);
            updateAutomationUI();
            return;
        }
        let code = (typeof explicitCode === 'string' && explicitCode.trim()) ? explicitCode : '';
        if (!code && lastGeneratedCode?.files && typeof lastGeneratedCode.files === 'object') {
            const fileEntries = Object.entries(lastGeneratedCode.files).filter(([, src]) => typeof src === 'string' && src.trim());
            if (fileEntries.length) {
                const matchedKey = matchBackendFileByActiveTab(activeIdeFile, fileEntries.map(([k]) => k));
                if (matchedKey) {
                    code = lastGeneratedCode.files[matchedKey];
                    targetLabel = targetLabel || matchedKey;
                } else {
                    const cmd = window.BrowserAssistantCoding?.buildTerminalCreateCommand?.(lastGeneratedCode.files, readonlyList) || '';
                    let copiedCmd = false;
                    if (cmd) {
                        try {
                            await navigator.clipboard?.writeText?.(cmd);
                            copiedCmd = true;
                        } catch {}
                    }
                    const fileList = fileEntries.map(([k]) => k).join(', ');
                    const msg = copiedCmd
                        ? `No matching file tab open. Copied terminal command to create: ${fileList}. Paste in Terminal 0, or open a file tab and click Paste code.`
                        : `Open one of (${fileList}) in the IDE before pasting.`;
                    automation.error = '';
                    if (typeof showAutomationNotice === 'function') showAutomationNotice(msg);
                    updateAutomationUI();
                    return;
                }
            }
        }
        if (!code) {
            code = (lastGeneratedCode?.code?.trim() ? lastGeneratedCode.code : (typeof scratchpadText === 'string' && scratchpadText.trim() ? scratchpadText : ''));
        }
        if (!code) {
            const ide = window.BrowserAssistantCoding?.parseIdeUrl?.(location);
            const matched = matchRememberedBackendQuestion().question;
            if (ide && matched) {
                await solveRememberedBackendQuestion(matched);
                return;
            }
            rememberBackendQuestionFromPage(true);
            runSingleQuestionAutomation(false);
            return;
        }
        try {
            const isBackendPaste = Boolean(
                (targetLabel && /\.(?:js|mjs|cjs|json)$/i.test(targetLabel))
                || (lastGeneratedCode?.files && Object.keys(lastGeneratedCode.files).length)
                || lastGeneratedCode?.language === 'javascript'
            );
            const pref = isBackendPaste
                ? 'javascript'
                : (typeof preferredCodingLanguage === 'string' && preferredCodingLanguage !== 'auto' ? preferredCodingLanguage : 'cpp');
            if (!isBackendPaste && window.BrowserAssistantCoding?.setPreferredLanguage?.(document, pref)) {
                await new Promise(resolve => setTimeout(resolve, 200));
            }
            // Prefer the v3.0.21 multi-frame/Sandpack/CCBP IDE paste router first.
            const ideWorkspace = window.BrowserAssistantCoding?.parseIdeUrl?.(location)?.workspace || undefined;
            const smartPaste = await safeSendMessage({
                action: 'pasteEditorCode',
                code,
                ...(targetLabel ? { targetFile: targetLabel } : {}),
                language: pref,
                ...(ideWorkspace ? { workspace: ideWorkspace } : {}),
            });
            if (smartPaste?.ok) {
                automation.error = '';
                const label = targetLabel ? ` into ${smartPaste.file || targetLabel}` : ' into editor';
                if (typeof showAutomationNotice === 'function') showAutomationNotice(`Code pasted directly${label}.`);
                updateAutomationUI();
                return;
            }
            const question = window.BrowserAssistantCoding?.getQuestion?.(document, pref)
                || window.BrowserAssistantCoding?.getQuestion?.(document);
            const selector = question?.editorSelector
                || '.monaco-editor,.ace_editor,.CodeMirror,.cm-editor,textarea[data-code-editor],textarea[name="code"],textarea[id="code"],textarea[name="source"]';
            const current = await safeSendMessage({ action: 'codingEditor', operation: 'read', selector });
            if (!current?.ok) throw new Error(smartPaste?.error || current?.error || 'Could not locate an editable coding editor on this page.');
            const written = await safeSendMessage({ action: 'codingEditor', operation: 'write', selector, expected: current.value, value: code });
            if (!written?.ok) throw new Error(written?.error || 'Direct paste failed.');
            automation.error = '';
            const label = targetLabel ? ` into ${targetLabel}` : ' into editor';
            if (typeof showAutomationNotice === 'function') showAutomationNotice(`Code pasted directly${label}.`);
            updateAutomationUI();
        } catch (error) {
            let copied = false;
            try {
                await navigator.clipboard?.writeText?.(code);
                copied = true;
            } catch {}
            const where = targetLabel ? ` inside ${targetLabel}` : ' inside the editor';
            const msg = copied
                ? `Direct paste blocked — copied to clipboard. Click${where} and press Ctrl+V.`
                : (error?.message || 'Direct paste failed. Use Copy code and press Ctrl+V.');
            automation.error = copied ? '' : msg;
            if (typeof showAutomationNotice === 'function') showAutomationNotice(msg);
            updateAutomationUI();
        }
    }

    // ── Display results ───────────────────────────────────────────────────────
    function displayResults(results, provider) {
        // A scan may be launched with a keyboard shortcut while QA Control is
        // visible. Show that result in the active scan surface without touching
        // the separate automation state.
        if (selectedTab === 'qa') selectedTab = selectedMode;
        if (results && results.length > 0) {
            const scanType = provider?.includes('vision') ? 'vision' : 'text';
            void saveScanHistory(results, provider, scanType);
        }
        // Minimal mode: show answer letter on the badge
        if (isMinimalMode) {
            if (results && results.length > 0) {
                const first = results[0];
                if (first.type === 'mcq') {
                    const match = (first.answer || "").match(/^Option\s*([A-E])/i)
                        || (first.answer || "").match(/\(([A-E])\)/i)
                        || (first.answer || "").match(/^([A-E])[:\s.-]/i)
                        || (first.answer || "").match(/\b([A-E])\b/i);
                    lastResultSummary = match ? match[1].toUpperCase() : "Ans";
                } else {
                    lastResultSummary = "OK";
                }
            } else {
                lastResultSummary = "None";
            }
            render();
            return;
        }

        if (results && results.length > 0) {
            isCollapsed = false;
            render();
            const container = document.getElementById('assistant-results');
            if (container) renderFullResults(container, results, provider);
        } else {
            const container = document.getElementById('assistant-results');
            if (container) container.innerHTML = '<div class="assistant-placeholder">No results found.</div>';
        }
    }

    function renderFullResults(container, results, provider) {
        const multiFileGuide = results.find(item => item?.type === 'code' && item.files && typeof item.files === 'object'
            && item.language !== 'web');
        const createdSet = new Set<string>(Array.isArray(multiFileGuide?.create_files) ? multiFileGuide.create_files : []);
        const editedSet = new Set<string>(Array.isArray(multiFileGuide?.edit_files) ? multiFileGuide.edit_files : []);
        const doNotModifyList: string[] = Array.isArray(multiFileGuide?.do_not_modify) ? multiFileGuide.do_not_modify : [];
        const submitCmd: string = typeof multiFileGuide?.submit_command === 'string' ? multiFileGuide.submit_command : '';
        const terminalCmd = multiFileGuide?.files && window.BrowserAssistantCoding?.buildTerminalCreateCommand
            ? window.BrowserAssistantCoding.buildTerminalCreateCommand(multiFileGuide.files, doNotModifyList)
            : '';
        if (multiFileGuide && typeof lastGeneratedCode !== 'undefined') {
            lastGeneratedCode = {
                code: multiFileGuide.code || '',
                language: multiFileGuide.language || 'javascript',
                title: multiFileGuide.title || 'Backend Solution',
                approach: multiFileGuide.approach || '',
                time_complexity: multiFileGuide.time_complexity || '',
                space_complexity: multiFileGuide.space_complexity || '',
                questionKey: typeof multiFileGuide.questionKey === 'string' ? multiFileGuide.questionKey : undefined,
                files: { ...multiFileGuide.files },
                do_not_modify: [...doNotModifyList],
                create_files: Array.isArray(multiFileGuide.create_files) ? [...multiFileGuide.create_files] : [],
                edit_files: Array.isArray(multiFileGuide.edit_files) ? [...multiFileGuide.edit_files] : [],
                submit_command: submitCmd || undefined,
            };
            if (typeof persistLastGeneratedCode === 'function') persistLastGeneratedCode(multiFileGuide.questionKey);
            if (typeof updateBackendIdeGuide === 'function') updateBackendIdeGuide();
            if (typeof updateQaCodePreview === 'function') updateQaCodePreview();
        }
        // Flatten multi-file code cards and append any deterministic Terminal Commands card.
        const flatResults = [];
        for (const result of results) {
            if (result.type === 'code' && result.files && typeof result.files === 'object') {
                const entries = Object.entries(result.files);
                entries.forEach(([name, code], fileIdx) => {
                    flatResults.push({
                        ...result,
                        files: undefined,
                        commands: undefined,
                        setup_note: undefined,
                        code,
                        title: name,
                        approach: fileIdx === 0 ? result.approach : '',
                        time_complexity: fileIdx === 0 ? result.time_complexity : '',
                        space_complexity: fileIdx === 0 ? result.space_complexity : '',
                        file_action: createdSet.has(name) ? 'CREATE' : (editedSet.has(name) ? 'EDIT' : (multiFileGuide ? 'CREATE/EDIT' : '')),
                        language_label: undefined,
                        language: window.BrowserAssistantCodingContext?.normalize(name.replace(/^.*\./, ''))?.language || result.language,
                    });
                });
                const cmds = Array.isArray(result.commands) ? result.commands.filter(c => typeof c === 'string' && c.trim()) : [];
                if (cmds.length) {
                    flatResults.push({
                        type: 'commands',
                        title: 'Terminal Commands — Setup & Run',
                        commands: cmds,
                        setup_note: typeof result.setup_note === 'string' ? result.setup_note.trim() : '',
                    });
                }
            } else {
                flatResults.push(result);
                const cmds = result.type === 'code' && Array.isArray(result.commands)
                    ? result.commands.filter(c => typeof c === 'string' && c.trim()) : [];
                if (cmds.length) {
                    flatResults.push({
                        type: 'commands',
                        title: 'Terminal Commands — Setup & Run',
                        commands: cmds,
                        setup_note: typeof result.setup_note === 'string' ? result.setup_note.trim() : '',
                    });
                }
            }
        }
        results = flatResults;
        // Show provider with verified badge if applicable
        provider = provider || "unknown";
        const isVerified = provider.includes('[verified]');
        const safeProvider = escapeHtml(provider.toUpperCase());
        const providerBadge = isVerified
            ? `<div class="assistant-provider-badge verified">✅ via ${safeProvider}</div>`
            : `<div class="assistant-provider-badge">via ${safeProvider}</div>`;
        let guideHtml = '';
        if (multiFileGuide) {
            const fileNames = Object.keys(multiFileGuide.files);
            const createList = (Array.isArray(multiFileGuide.create_files) && multiFileGuide.create_files.length) ? multiFileGuide.create_files : fileNames;
            guideHtml = `<div class="assistant-code-container" style="margin-bottom:8px;">
                <div class="assistant-code-header"><span>IDE File Guide</span>${terminalCmd ? `<button class="assistant-copy-btn" id="assistant-copy-terminal-cmd" type="button">Copy terminal command</button>` : ''}</div>
                <div class="assistant-ide-guide-note"><strong>Create / edit:</strong> ${createList.map(escapeHtml).join(', ')}</div>
                ${doNotModifyList.length ? `<div class="assistant-ide-guide-note"><strong>Do NOT modify:</strong> ${doNotModifyList.map(escapeHtml).join(', ')}</div>` : ''}
                ${submitCmd ? `<div style="display:flex;align-items:center;gap:4px;margin-top:4px;"><code style="flex:1;padding:2px 5px;border:1px solid var(--line-strong);border-radius:4px;font-size:11px;user-select:all;">${escapeHtml(submitCmd)}</code><button class="assistant-copy-btn" id="assistant-guide-copy-submit" type="button">Copy</button></div>` : ''}
            </div>`;
        }
        container.innerHTML = providerBadge + guideHtml;
        if (terminalCmd) {
            const termBtn = document.getElementById('assistant-copy-terminal-cmd');
            if (termBtn) termBtn.onclick = () => copyToClipboard(terminalCmd, 'assistant-copy-terminal-cmd');
        }
        if (submitCmd) {
            const subBtn = document.getElementById('assistant-guide-copy-submit');
            if (subBtn) subBtn.onclick = () => copyToClipboard(submitCmd, 'assistant-guide-copy-submit');
        }

        results.forEach((res, index) => {
            if (res.type === 'code') {
                const codeContent = res.code || res.answer || "";
                if (!codeContent) return;
                const language = (res.language || 'text').toLowerCase().replace(/[^a-z0-9-]/g, '');
                const codeBox = document.createElement('div');
                codeBox.className = 'assistant-code-container';
                const approach = res.approach
                    ? `<div class="assistant-code-approach">${escapeHtml(res.approach)}</div>`
                    : '';
                const notice = res.language_notice ? `<div class="assistant-code-approach">${escapeHtml(res.language_notice)}</div>` : '';
                const complexity = [res.time_complexity, res.space_complexity]
                    .filter(Boolean)
                    .map(escapeHtml)
                    .join(' · ');
                const complexityHtml = complexity
                    ? `<div class="assistant-code-complexity">${complexity}</div>`
                    : '';
                const actionPrefix = res.file_action ? `${escapeHtml(res.file_action)} · ` : '';
                codeBox.innerHTML = `
                    <div class="assistant-code-header">
                        <span>${actionPrefix}${escapeHtml(res.title || 'Solution')} — Language: ${escapeHtml(res.language_label || formatLanguageName(res.language))}</span>
                        <div class="assistant-code-actions">
                            <button class="assistant-paste-btn" id="paste-btn-${index}" type="button" aria-label="Paste code">Paste</button>
                            <button class="assistant-copy-btn" id="copy-btn-${index}" type="button" aria-label="Copy code">Copy</button>
                        </div>
                    </div>
                    ${notice}${approach}${complexityHtml}
                    <pre class="assistant-code-block"><code class="language-${language}">${escapeHtml(codeContent)}</code></pre>
                `;
                container.appendChild(codeBox);
                if (!multiFileGuide && res.language !== 'web' && typeof lastGeneratedCode !== 'undefined') {
                    lastGeneratedCode = {
                        code: codeContent,
                        language: res.language || 'cpp',
                        title: res.title || 'Solution',
                        approach: res.approach || '',
                        time_complexity: res.time_complexity || '',
                        space_complexity: res.space_complexity || '',
                    };
                    if (typeof scratchpadText !== 'undefined') scratchpadText = codeContent;
                    if (typeof persistLastGeneratedCode === 'function') persistLastGeneratedCode();
                    if (typeof updateQaCodePreview === 'function') updateQaCodePreview();
                }
                const pasteBtn = document.getElementById(`paste-btn-${index}`);
                if (pasteBtn) pasteBtn.onclick = event => { if (typeof isTrustedPanelGesture === 'function' ? isTrustedPanelGesture(event) : (!event || event.isTrusted !== false)) void pasteIntoEditor(codeContent, `paste-btn-${index}`, res.title, res.language); };
                document.getElementById(`copy-btn-${index}`).onclick = event => { if (typeof isTrustedPanelGesture === 'function' ? isTrustedPanelGesture(event) : (!event || event.isTrusted !== false)) void copyToClipboard(codeContent, `copy-btn-${index}`); };
            } else if (res.type === 'commands') {
                const cmdText = (res.commands || []).join('\n');
                if (!cmdText) return;
                const cmdBox = document.createElement('div');
                cmdBox.className = 'assistant-code-container assistant-commands-container';
                const noteHtml = res.setup_note
                    ? `<div class="assistant-commands-note">${escapeHtml(res.setup_note)}</div>`
                    : '';
                cmdBox.innerHTML = `
                    <div class="assistant-code-header">
                        <span>${escapeHtml(res.title || 'Terminal Commands — Setup & Run')}</span>
                        <div class="assistant-code-actions">
                            <button class="assistant-commands-copy-btn" id="cmd-copy-btn-${index}" type="button">Copy</button>
                        </div>
                    </div>
                    ${noteHtml}
                    <pre class="assistant-code-block"><code class="language-bash">${escapeHtml(cmdText)}</code></pre>
                `;
                container.appendChild(cmdBox);
                document.getElementById(`cmd-copy-btn-${index}`).onclick = event => { if (typeof isTrustedPanelGesture === 'function' ? isTrustedPanelGesture(event) : (!event || event.isTrusted !== false)) void copyToClipboard(cmdText, `cmd-copy-btn-${index}`); };
            } else if (res.type === 'theory') {
                const item = document.createElement('div');
                item.className = 'assistant-answer assistant-theory-container';
                const reasoningHtml = res.reasoning
                    ? `<details class="assistant-reasoning" style="margin-top:8px;">
                         <summary data-panel-control="reasoning-${index}">Show reasoning</summary>
                         <div class="assistant-reasoning-text">${escapeHtml(res.reasoning)}</div>
                       </details>`
                    : '';
                item.innerHTML = `
                    <div class="assistant-question-text" style="font-weight:600; margin-bottom:6px;">${escapeHtml(res.question || res.title || 'Theory Question')}</div>
                    <div class="assistant-theory-text" style="line-height:1.6; font-size:12.5px; white-space:pre-wrap;">${escapeHtml(res.answer || res.text || '')}</div>
                    ${reasoningHtml}
                `;
                container.appendChild(item);
            } else if (res.type === 'overview') {
                const item = document.createElement('div');
                item.className = 'assistant-answer';
                item.innerHTML = `
                    <div class="assistant-question-text">${escapeHtml(res.title || 'General question')}</div>
                    <div class="assistant-answer-text">${escapeHtml(res.answer || res.summary || '')}</div>
                `;
                container.appendChild(item);
            } else {
                const item = document.createElement('div');
                item.className = 'assistant-answer';

                // Show reasoning if available (collapsible)
                const reasoningHtml = res.reasoning
                    ? `<details class="assistant-reasoning">
                         <summary data-panel-control="reasoning-${index}">Show reasoning</summary>
                         <div class="assistant-reasoning-text">${escapeHtml(res.reasoning)}</div>
                       </details>`
                    : '';

                item.innerHTML = `
                    <div class="assistant-question-text">${escapeHtml(res.question || 'Question')}</div>
                    <div class="assistant-answer-text">${escapeHtml(res.answer || 'No answer found')}</div>
                    ${reasoningHtml}
                `;
                container.appendChild(item);
            }
        });
    }

    function escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function formatLanguageName(language) {
        const names = {
            python: 'Python',
            cpp: 'C++',
            java: 'Java',
            javascript: 'JavaScript',
            typescript: 'TypeScript',
            c: 'C',
            csharp: 'C#',
            go: 'Go',
            rust: 'Rust',
            kotlin: 'Kotlin',
            php: 'PHP',
            sql: 'SQL',
            ruby: 'Ruby',
            swift: 'Swift',
            scala: 'Scala',
            r: 'R',
            dart: 'Dart',
            bash: 'Bash',
            html: 'HTML',
            css: 'CSS',
        };
        const key = (language || '').toLowerCase();
        return names[key] || language || 'code';
    }

    async function copyToClipboard(text, btnId) {
        try {
            await navigator.clipboard.writeText(text);
            const btn = document.getElementById(btnId);
            if (!btn) return; // Button may have been destroyed by re-render
            btn.innerText = 'Copied!';
            btn.classList.add('copied');
            btn.classList.remove('copy-error');
            btn.removeAttribute('title');
            setTimeout(() => {
                const b = document.getElementById(btnId);
                if (b) { b.innerText = 'Copy code'; b.classList.remove('copied'); }
            }, 2000);
        } catch (err) {
            console.error('Clipboard error:', err);
            const btn = document.getElementById(btnId);
            if (btn) {
                btn.innerText = 'Copy failed';
                btn.classList.add('copy-error');
                btn.setAttribute('title', 'Clipboard permission was denied. Select the code and copy it manually.');
            }
        }
    }

    async function pasteIntoEditor(code: string, btnId: string, targetFile?: string, language?: string) {
        const setButtonState = (label: string, state: 'idle' | 'pasted' | 'error', title?: string) => {
            const btn = document.getElementById(btnId) as HTMLButtonElement | null;
            if (!btn) return;
            btn.disabled = false;
            btn.innerText = label;
            btn.classList.toggle('pasted', state === 'pasted');
            btn.classList.toggle('paste-error', state === 'error');
            if (title) btn.setAttribute('title', title);
            else btn.removeAttribute('title');
        };
        const btn = document.getElementById(btnId) as HTMLButtonElement | null;
        if (btn) {
            btn.disabled = true;
            btn.innerText = 'Pasting…';
        }
        for (const stale of document.querySelectorAll('[data-browser-assistant-paste-target]')) {
            stale.removeAttribute('data-browser-assistant-paste-target');
        }
        const focusedTarget = typeof lastFocusedEditor !== 'undefined' && lastFocusedEditor && document.contains(lastFocusedEditor)
            ? lastFocusedEditor : null;
        if (focusedTarget) focusedTarget.setAttribute('data-browser-assistant-paste-target', '1');
        try {
            let workspace: string | undefined;
            if (location.origin === 'https://learning.ccbp.in') {
                for (const node of document.querySelectorAll('code,span,div,p,input,pre')) {
                    const text = ((node as HTMLInputElement).value || node.textContent || '').trim();
                    const match = text.match(/^ccbp\s+submit\s+([a-z0-9]{6,24})$/i);
                    if (match) { workspace = match[1]; break; }
                }
            }
            const cleanTarget = targetFile && !/^solution$/i.test(targetFile.trim()) ? targetFile.trim() : undefined;
            const result = await safeSendMessage({
                action: 'pasteEditorCode',
                code,
                ...(cleanTarget ? { targetFile: cleanTarget } : {}),
                ...(language ? { language } : {}),
                ...(workspace ? { workspace } : {}),
            });
            if (result?.ok) {
                const card = document.getElementById(btnId)?.closest('.assistant-code-container');
                card?.querySelector('.assistant-paste-hint')?.remove();
                setButtonState('Pasted ✓', 'pasted');
                setTimeout(() => {
                    if (document.getElementById(btnId)) setButtonState('Paste', 'idle');
                }, 2000);
                return;
            }
            const reason = result?.error || 'Could not paste into editor.';
            const shortLabel = /not found/i.test(reason) ? 'File missing'
                : /read-only/i.test(reason) ? 'Read-only'
                : /No active code editor|Open the IDE|CCBP IDE/i.test(reason) ? 'Open IDE'
                : /Click inside|could not be focused/i.test(reason) ? 'Click editor'
                : 'Paste failed';
            if (/not found/i.test(reason) && cleanTarget) {
                const card = document.getElementById(btnId)?.closest('.assistant-code-container');
                const safeRel = cleanTarget.replace(/\\/g, '/').replace(/^\/+/, '');
                const slash = safeRel.lastIndexOf('/');
                const cmd = (!safeRel.includes('..') && /^[A-Za-z0-9][A-Za-z0-9_./-]{0,180}$/.test(safeRel))
                    ? (slash > 0 ? `mkdir -p ${safeRel.slice(0, slash)} && touch ${safeRel}` : `touch ${safeRel}`)
                    : '';
                if (card && cmd) {
                    card.querySelector('.assistant-paste-hint')?.remove();
                    const hint = document.createElement('div');
                    hint.className = 'assistant-paste-hint';
                    const cmdBtnId = `${btnId}-create-cmd`;
                    hint.innerHTML = `<span>Create <strong>${escapeHtml(cleanTarget)}</strong> first (IDE Explorer "New File" or terminal): <code>${escapeHtml(cmd)}</code>, then click Paste again.</span>`
                        + `<button class="assistant-commands-copy-btn" id="${cmdBtnId}" type="button">Copy cmd</button>`;
                    card.appendChild(hint);
                    const copyCmdBtn = document.getElementById(cmdBtnId);
                    if (copyCmdBtn) copyCmdBtn.onclick = event => { if (typeof isTrustedPanelGesture === 'function' ? isTrustedPanelGesture(event) : (!event || event.isTrusted !== false)) void copyToClipboard(cmd, cmdBtnId); };
                }
            }
            setButtonState(shortLabel, 'error', reason);
            setTimeout(() => {
                if (document.getElementById(btnId)) setButtonState('Paste', 'idle');
            }, 2500);
        } catch (err) {
            const reason = (err as Error)?.message || 'Paste failed.';
            setButtonState('Paste failed', 'error', reason);
            setTimeout(() => {
                if (document.getElementById(btnId)) setButtonState('Paste', 'idle');
            }, 2500);
        } finally {
            focusedTarget?.removeAttribute('data-browser-assistant-paste-target');
        }
    }

    async function resumeAuthorizedQaAfterNavigation() {
        if (typeof isPrivacyPaused === 'function' && isPrivacyPaused()) return;
        let resume;
        try {
            resume = JSON.parse(sessionStorage.getItem(AUTO_RESUME_KEY) || 'null');
            sessionStorage.removeItem(AUTO_RESUME_KEY);
        } catch { return; }
        const context = getAutomationContext();
        const isFresh = Number.isFinite(resume?.createdAt) && resume.createdAt <= Date.now() + 5000
            && Date.now() - resume.createdAt < 120000;
        if (!isFresh || resume.targetId !== context.target?.id || context.mode !== 'FULL') return;
        if (resume.stage === 'instructor' && (resume.targetId !== 'ccbp-learning-practice'
            || (location.href !== resume.fromUrl && !isClassQuizRoute(location.pathname)))) return;
        if (!directRun) { isCollapsed = false; render(); }
        const adapter = getAutomationAdapter(context);
        if (!adapter) return;

        if (resume.stage === 'course') {
            const nextPractice = await waitForCourseAction(() => adapter.getNextCoursePractice?.(document, resume.currentTitle));
            if (!nextPractice) { automation.state = 'PAUSED'; automation.error = 'Next MCQ practice was not found.'; updateAutomationUI(); return; }
            automation.state = 'OPENING_NEXT_PRACTICE'; updateAutomationUI();
            saveCourseResume('start', context);
            nextPractice.scrollIntoView({ block: 'center', behavior: 'smooth' });
            setTimeout(() => nextPractice.click(), 250);
            setTimeout(() => { void resumeAuthorizedQaAfterNavigation(); }, 900);
            return;
        }

        if (resume.stage === 'start') {
            const startPractice = await waitForCourseAction(() => adapter.getStartPractice?.(document));
            if (!startPractice) { automation.state = 'PAUSED'; automation.error = 'Start Practice button was not found.'; updateAutomationUI(); return; }
            automation.state = 'STARTING_PRACTICE'; updateAutomationUI();
            saveCourseResume('solve', context);
            startPractice.click();
            setTimeout(() => { void resumeAuthorizedQaAfterNavigation(); }, 900);
            return;
        }

        if (resume.stage === 'solve') {
            const ready = await waitForCourseAction(() => getAuthorizedQuestion(context)
                || (context.target.id === 'ccbp-learning-practice' && adapter.isWaitingForInstructor?.(document)));
            if (!ready) { automation.state = 'PAUSED'; automation.error = 'New MCQ question did not load.'; updateAutomationUI(); return; }
        }
        void startPracticeAutomation();
    }

    let reopenedAfterUpdate = false;
    try {
        const reopen = sessionStorage.getItem('browserAssistantReopenAfterUpdate');
        reopenedAfterUpdate = reopen !== null;
        sessionStorage.removeItem('browserAssistantReopenAfterUpdate');
        if (reopen === 'true') {isCollapsed=false;selectedTab='qa';automation.state='UPDATED';}
        else if (reopen && reopen !== 'false') {
            const state = JSON.parse(reopen);
            isCollapsed = state.isCollapsed !== false;
            isHidden = state.isHidden === true;
            if (['auto','mcq','aptitude','code','qa'].includes(state.selectedTab)) selectedTab = state.selectedTab;
            if (['auto','mcq','aptitude','code'].includes(state.selectedMode)) selectedMode = state.selectedMode;
            if (isHidden) root.style.display = 'none';
            automation.state = 'UPDATED';
        }
    } catch {}
    render();
    void syncDetachedPanel();
    requestWorkspaceUpdate();
    function hasDirectRunContinuation() {
        try {
            return [AUTO_RESUME_KEY, CODING_BATCH_KEY, 'assistantPendingJournal'].some(key => sessionStorage.getItem(key));
        } catch { return false; }
    }
    if (directRun && !hasDirectRunContinuation()) finishDirectRun('Stopped');
    window.addEventListener('pagehide', () => {
        if (automation.running && !automation.paused && automation.state === 'WAITING_FOR_INSTRUCTOR'
            && automation.targetId === 'ccbp-learning-practice') {
            saveCourseResume('instructor', getAutomationContext(), {fromUrl: location.href});
        }
        if (!hasDirectRunContinuation()) finishDirectRun('Stopped');
    }, {signal:lifecycle.signal});
    if (!reopenedAfterUpdate) void resumeCodingBatch().then(resumed => {
        if (!resumed) return resumeAuthorizedQaAfterNavigation();
    });
    let lastObservedBackendUrl = location.href;
    let backendAutoRememberTimer: number | null = null;
    function scheduleBackendAutoSync() {
        if (isPrivacyPaused()) return;
        if (backendAutoRememberTimer !== null) clearTimeout(backendAutoRememberTimer);
        backendAutoRememberTimer = window.setTimeout(() => {
            backendAutoRememberTimer = null;
            if (window.BrowserAssistantCoding?.parseIdeUrl?.(location)) {
                updateBackendIdeGuide();
                updateQaCodePreview();
            } else {
                rememberBackendQuestionFromPage(true);
            }
        }, 700);
    }
    if (window.BrowserAssistantCoding?.parseIdeUrl?.(location)) {
        updateBackendIdeGuide();
        updateQaCodePreview();
        setTimeout(() => { updateBackendIdeGuide(); updateQaCodePreview(); }, 1800);
    } else {
        setTimeout(() => { rememberBackendQuestionFromPage(true); }, 1200);
        setTimeout(() => { rememberBackendQuestionFromPage(true); }, 3500);
    }
    // Keep auto-remember & IDE guide synced across React SPA route changes (Topin / CCBP).
    const backendUrlPoll = window.setInterval(() => {
        if (isPrivacyPaused()) return;
        if (location.href !== lastObservedBackendUrl) {
            lastObservedBackendUrl = location.href;
            scheduleBackendAutoSync();
        }
    }, 1000);
    lifecycle.signal.addEventListener('abort', () => {
        clearInterval(backendUrlPoll);
        if (backendAutoRememberTimer !== null) clearTimeout(backendAutoRememberTimer);
    });
    if (typeof MutationObserver === 'function' && /(?:topin\.tech|ccbp\.in)$/i.test(location.hostname || '')) {
        const backendObserver = new MutationObserver(() => {
            if (isPrivacyPaused()) return;
            if (!window.BrowserAssistantCoding?.parseIdeUrl?.(location)) {
                scheduleBackendAutoSync();
            }
        });
        backendObserver.observe(document.body || document.documentElement, { childList: true, subtree: true });
        lifecycle.signal.addEventListener('abort', () => { backendObserver.disconnect(); document.getElementById('assistant-collaborative-disclosure')?.remove(); });
    }
})();
