// Popup health check script
const el = document.getElementById('server-status');
let lastBackendState: 'checking' | 'connected' | 'offline' | 'paused' = 'checking';
function updateCollabBackendField() {
    const backendEl = document.getElementById('col-val-backend');
    if (!backendEl) return;
    if (lastBackendState === 'connected') { backendEl.textContent = 'CONNECTED'; backendEl.className = 'col-val ok'; }
    else if (lastBackendState === 'offline') { backendEl.textContent = 'OFFLINE'; backendEl.className = 'col-val off'; }
    else if (lastBackendState === 'paused') { backendEl.textContent = 'PAUSED'; backendEl.className = 'col-val warn'; }
    else { backendEl.textContent = 'CHECKING'; backendEl.className = 'col-val'; }
}
function checkPopupHealth() {
    if (!el) return;
    el.textContent = 'Checking…';
    el.className = '';
    lastBackendState = 'checking';
    updateCollabBackendField();
    new Promise<{ groq_configured?: boolean; gemini_configured?: boolean; ollama_fallback_enabled?: boolean; version?: string }>((resolve, reject) => {
        chrome.runtime.sendMessage(
            { action: 'apiRequest', path: '/health', method: 'GET' },
            (response) => {
                if (chrome.runtime.lastError || !response || response.error || !response.ok) {
                    reject(new Error(response?.error || 'Server unavailable'));
                    return;
                }
                resolve(response.data);
            },
        );
    })
        .then(d => {
            const versionTag = typeof d.version === 'string' && d.version.trim() ? ` · v${d.version.trim()}` : '';
            const groqPart = d.groq_configured ? 'Groq ✓' : 'no Groq key';
            const geminiPart = typeof d.gemini_configured === 'boolean'
                ? ` · Gemini ${d.gemini_configured ? '✓' : '—'}`
                : '';
            const ollamaPart = d.ollama_fallback_enabled === true ? ' · Ollama ✓' : '';
            el.textContent = `online${versionTag} (${groqPart}${geminiPart}${ollamaPart})`;
            el.className = 'online';
            lastBackendState = 'connected';
            updateCollabBackendField();
        })
        .catch(() => {
            el.textContent = 'offline';
            el.className = 'offline';
            lastBackendState = 'offline';
            updateCollabBackendField();
        });
}
// Wait to probe /health until privacy state is checked so Privacy Mode sends zero network requests.
// Collaborative Mode keeps the backend health check connected even if the user pauses AI manually.
const popupInitialHealthCheck = () => {
    const pApi = (globalThis as any).BrowserAssistantPrivacy;
    if (!chrome.runtime?.sendMessage) { checkPopupHealth(); return; }
    void chrome.runtime.sendMessage({ action: 'privacy:getState' }).then(res => {
        const isCollab = res?.ok && (pApi?.isCollaborative
            ? pApi.isCollaborative(res.state)
            : res.state?.phase === 'COLLABORATIVE_ACTIVE');
        const paused = res?.ok && !isCollab && (pApi?.isPaused ? pApi.isPaused(res.state) : Boolean(res.state?.aiPaused));
        if (paused) {
            if (el) { el.textContent = 'paused (Privacy Mode)'; el.className = 'paused'; }
            lastBackendState = 'paused';
            updateCollabBackendField();
            return;
        }
        checkPopupHealth();
    }).catch(() => { checkPopupHealth(); });
};
popupInitialHealthCheck();

const backendUrl = document.querySelector<HTMLInputElement>('#backend-url');
const backendToken = document.querySelector<HTMLInputElement>('#backend-token');
const saveBackend = document.querySelector<HTMLButtonElement>('#save-backend');
const backendSettingsStatus = document.getElementById('backend-settings-status');
void chrome.storage.local.get(['assistantBackendUrl', 'assistantBackendToken']).then(saved => {
    if (backendUrl) backendUrl.value = typeof saved.assistantBackendUrl === 'string' ? saved.assistantBackendUrl : '';
    if (backendToken) backendToken.value = typeof saved.assistantBackendToken === 'string' ? saved.assistantBackendToken : '';
});
for (const input of [backendUrl, backendToken]) {
    input?.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            saveBackend?.click();
        }
    });
}
saveBackend?.addEventListener('click', async () => {
    try {
        const rawUrl = backendUrl?.value.trim() || '';
        const token = backendToken?.value.trim() || '';
        if (rawUrl) {
            const parsed = new URL(rawUrl);
            const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
            if (parsed.username || parsed.password || !['http:', 'https:'].includes(parsed.protocol)
                || (!local && parsed.protocol !== 'https:') || parsed.pathname !== '/' || parsed.search || parsed.hash) {
                throw Error('Use a plain HTTPS server URL, or an HTTP loopback URL for a local server.');
            }
        }
        await chrome.storage.local.set({assistantBackendUrl: rawUrl, assistantBackendToken: token});
        backendSettingsStatus!.textContent = `Saved: ${rawUrl || 'http://127.0.0.1:8000'}`;
        backendSettingsStatus!.hidden = false;
        popupInitialHealthCheck();
    } catch (error) {
        backendSettingsStatus!.textContent = error.message;
        backendSettingsStatus!.hidden = false;
    }
});

const agenticEnabledInput = document.querySelector<HTMLInputElement>('#agentic-enabled');
const agenticTokenInput = document.querySelector<HTMLInputElement>('#agentic-token');
const saveAgenticBtn = document.querySelector<HTMLButtonElement>('#save-agentic');
const agenticSettingsStatus = document.getElementById('agentic-settings-status');
const agenticOriginsSection = document.getElementById('agentic-origins-section');
const refreshAgenticOriginsBtn = document.querySelector<HTMLButtonElement>('#refresh-agentic-origins');
const agenticOriginsStatus = document.getElementById('agentic-origins-status');
const agenticOriginsList = document.getElementById('agentic-origins-list');

async function getLocalAgenticOrigins(): Promise<string[]> {
    if (!chrome.storage?.local) return [];
    const saved = await chrome.storage.local.get('assistantAgenticOrigins');
    const raw = Array.isArray(saved?.assistantAgenticOrigins) ? saved.assistantAgenticOrigins : [];
    const seen = new Set<string>();
    for (const item of raw) {
        if (typeof item !== 'string') continue;
        try {
            const parsed = new URL(item);
            if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password) {
                seen.add(parsed.origin);
            }
        } catch { /* Skip malformed entries. */ }
    }
    return [...seen];
}

async function sendAgenticPopupMessage(msg: AssistantMessage): Promise<AssistantMessageResponse> {
    return await new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage(msg, (response) => {
                if (chrome.runtime.lastError) {
                    resolve({ok: false, error: chrome.runtime.lastError.message || 'Agentic request failed.'});
                    return;
                }
                resolve(response || {});
            });
        } catch (error) {
            resolve({ok: false, error: error instanceof Error ? error.message : 'Agentic request failed.'});
        }
    });
}

function setAgenticOriginsStatus(text: string) {
    if (!agenticOriginsStatus) return;
    agenticOriginsStatus.textContent = text;
    agenticOriginsStatus.hidden = !text;
}

function formatPopupAgenticError(res: AssistantMessageResponse, fallback: string): string {
    const detail = res?.data?.detail;
    if (typeof detail === 'string' && detail.trim()) return detail;
    if (detail && typeof detail === 'object' && !Array.isArray(detail) && typeof detail.message === 'string' && detail.message.trim()) {
        return detail.message;
    }
    return res?.error || fallback;
}

async function refreshAgenticOrigins() {
    if (!agenticOriginsList) return;
    const enabled = Boolean(agenticEnabledInput?.checked);
    const localOrigins = await getLocalAgenticOrigins();
    if (!enabled) {
        agenticOriginsList.replaceChildren();
        setAgenticOriginsStatus(localOrigins.length ? `${localOrigins.length} saved locally (Agentic disabled).` : 'Enable Agentic V3 to verify websites on the backend.');
        return;
    }
    setAgenticOriginsStatus('Checking backend…');
    const res = await sendAgenticPopupMessage({action: 'agent:api', path: '/agent/origins', method: 'GET'});
    const backendOrigins = new Set<string>();
    const backendAvailable = Boolean(res.ok && Array.isArray(res.data?.items));
    if (backendAvailable) {
        for (const item of res.data!.items!) {
            const origin = (item as {origin?: unknown})?.origin;
            if (typeof origin === 'string' && origin.trim()) backendOrigins.add(origin.trim());
        }
    }
    const merged = [...new Set([...backendOrigins, ...localOrigins])].sort();
    agenticOriginsList.replaceChildren();
    if (!merged.length) {
        setAgenticOriginsStatus(backendAvailable
            ? 'No websites authorized yet.'
            : `Backend unavailable: ${formatPopupAgenticError(res, 'check Server URL and token.')}`);
        return;
    }
    for (const origin of merged) {
        const verified = backendOrigins.has(origin);
        const li = document.createElement('li');
        li.className = 'agentic-origin-row';
        const top = document.createElement('div');
        top.className = 'agentic-origin-top';
        const info = document.createElement('span');
        info.className = 'agentic-origin-label';
        info.textContent = origin;
        info.title = origin;
        const badge = document.createElement('span');
        badge.className = verified ? 'agentic-origin-badge verified' : 'agentic-origin-badge';
        badge.textContent = verified ? 'Verified' : (backendAvailable ? 'Local only' : 'Unchecked');
        top.append(info, badge);
        const actions = document.createElement('div');
        actions.className = 'agentic-origin-actions';
        if (!verified && localOrigins.includes(origin)) {
            const verifyBtn = document.createElement('button');
            verifyBtn.type = 'button';
            verifyBtn.textContent = 'Verify';
            verifyBtn.addEventListener('click', async () => {
                const verifyRes = await sendAgenticPopupMessage({
                    action: 'agent:api',
                    path: '/agent/origins',
                    method: 'POST',
                    body: {origin, trusted_user_gesture: true},
                });
                if (!verifyRes.ok || (verifyRes.data as {verified?: unknown})?.verified !== true) {
                    setAgenticOriginsStatus(formatPopupAgenticError(verifyRes, `Failed to verify ${origin}.`));
                    return;
                }
                await refreshAgenticOrigins();
            });
            actions.append(verifyBtn);
        }
        const revokeBtn = document.createElement('button');
        revokeBtn.type = 'button';
        revokeBtn.textContent = 'Revoke';
        revokeBtn.addEventListener('click', async () => {
            const revokeRes = await sendAgenticPopupMessage({
                action: 'agent:api',
                path: '/agent/origins/revoke',
                method: 'POST',
                body: {origin, trusted_user_gesture: true},
            });
            const remaining = (await getLocalAgenticOrigins()).filter(item => item !== origin);
            if (chrome.storage?.local) {
                await chrome.storage.local.set({assistantAgenticOrigins: remaining});
            }
            if (!revokeRes.ok) {
                setAgenticOriginsStatus(`Removed locally; backend revoke failed: ${formatPopupAgenticError(revokeRes, 'server error')}`);
                return;
            }
            await refreshAgenticOrigins();
        });
        actions.append(revokeBtn);
        li.append(top, actions);
        agenticOriginsList.append(li);
    }
    const enforcement = (res.data as {enforcement_required?: boolean})?.enforcement_required;
    setAgenticOriginsStatus(backendAvailable
        ? `${backendOrigins.size} verified on backend${enforcement ? ' (strict check ON)' : ''}.`
        : `Showing local list only: ${formatPopupAgenticError(res, 'backend check failed.')}`);
}

if (chrome.storage?.local) {
    void chrome.storage.local.get(['assistantAgenticEnabled', 'assistantAgenticToken']).then(saved => {
        if (agenticEnabledInput) agenticEnabledInput.checked = saved?.assistantAgenticEnabled === true;
        if (agenticTokenInput) agenticTokenInput.value = typeof saved?.assistantAgenticToken === 'string' ? saved.assistantAgenticToken : '';
        void refreshAgenticOrigins();
    }).catch(() => {});
}
refreshAgenticOriginsBtn?.addEventListener('click', () => {
    void refreshAgenticOrigins();
});
saveAgenticBtn?.addEventListener('click', async () => {
    try {
        const enabled = Boolean(agenticEnabledInput?.checked);
        const token = agenticTokenInput?.value.trim() || '';
        if (enabled && !token) throw Error('An Agentic API token is required before enabling Agentic V3.');
        await chrome.storage.local.set({assistantAgenticEnabled: enabled, assistantAgenticToken: token});
        if (agenticSettingsStatus) {
            agenticSettingsStatus.textContent = enabled ? 'Agentic V3 enabled (token saved).' : 'Agentic V3 disabled.';
            agenticSettingsStatus.hidden = false;
        }
        await refreshAgenticOrigins();
    } catch (error) {
        if (agenticSettingsStatus) {
            agenticSettingsStatus.textContent = error.message;
            agenticSettingsStatus.hidden = false;
        }
    }
});
void agenticOriginsSection;

const journalCountdown = document.getElementById('journal-countdown');
let journalTimers: AssistantJournalTimer[] = [];
function showJournalCountdown() {
    const now = Date.now();
    const times = journalTimers.filter(timer => timer.deadline > now).map(timer => {
        const seconds = Math.ceil((timer.deadline - now) / 1000);
        return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
    });
    journalCountdown.hidden = !times.length;
    journalCountdown.textContent = times.length ? `Journal time left ≈ ${times.join(' · ')}` : '';
}

const journalTimerStorage = chrome.storage.local;
let journalTimerRevision = 0;
async function refreshPopupJournalTimers() {
    const request = ++journalTimerRevision;
    try {
        const timers = await chrome.runtime.sendMessage<AssistantMessage, AssistantJournalTimer[]>({action: 'journalCountdowns'});
        if (request !== journalTimerRevision) return;
        journalTimers = Array.isArray(timers) ? timers : [];
        showJournalCountdown();
    } catch { /* A closed popup no longer needs an update. */ }
}
journalTimerStorage.onChanged.addListener(changes => {
    if (Object.keys(changes).some(key => key.startsWith('assistantJournalTimer') || key.startsWith('assistantJournalConfirmed:'))) {
        void refreshPopupJournalTimers();
    }
});
void refreshPopupJournalTimers();
setInterval(showJournalCountdown, 1000);

const separatePanelButton = document.querySelector<HTMLButtonElement>('#open-separate-panel');
const separatePanelStatus = document.getElementById('separate-panel-status');
if (separatePanelButton) {
    void chrome.storage.local.get('assistantPanelMode').then(settings => {
        if (settings.assistantPanelMode === 'separate') separatePanelButton.textContent = 'Resume separate panel for this tab';
    }).catch(() => {});
    separatePanelButton.addEventListener('click', async () => {
        separatePanelButton.disabled = true;
        separatePanelStatus.hidden = true;
        try {
            const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
            const result = await chrome.runtime.sendMessage({action: 'panel:open', targetTabId: tab?.id});
            if (!result?.ok) throw Error(result?.error || 'Could not open the separate panel.');
            window.close();
        } catch (error) {
            separatePanelStatus.textContent = error.message;
            separatePanelStatus.hidden = false;
            separatePanelButton.disabled = false;
        }
    });
}

// ── Presentation Workspace popup controller ─────────────────────────────────────
(() => {
    const pwEnabled = document.querySelector<HTMLInputElement>('#pw-enabled');
    const pwBody = document.getElementById('pw-body');
    const pwBadge = document.getElementById('pw-status-badge');
    const pwDetect = document.querySelector<HTMLButtonElement>('#pw-detect-displays');
    const pwSummary = document.getElementById('pw-display-summary');
    const pwPreview = document.getElementById('pw-preview');
    const pwTheme = document.querySelector<HTMLSelectElement>('#pw-theme');
    const pwWidth = document.querySelector<HTMLInputElement>('#pw-width');
    const pwHeight = document.querySelector<HTMLInputElement>('#pw-height');
    const pwStart = document.querySelector<HTMLButtonElement>('#pw-start');
    const pwRestore = document.querySelector<HTMLButtonElement>('#pw-restore-default');
    const pwStop = document.querySelector<HTMLButtonElement>('#pw-stop');
    const pwNotice = document.getElementById('pw-notice');
    const pwError = document.getElementById('pw-error');
    const pwShareApp = document.querySelector<HTMLSelectElement>('#pw-share-app');
    const pwShareSteps = document.getElementById('pw-share-steps');
    if (!pwEnabled || !pwBody || typeof PresentationWorkspace === 'undefined') return;

    function resolveTone(theme: string): 'light' | 'dark' {
        if (theme === 'dark') return 'dark';
        if (theme === 'auto' && typeof window.matchMedia === 'function') {
            return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
        }
        return 'light';
    }

    function screenHint() {
        return {
            availLeft: (window.screen as any).availLeft ?? 0,
            availTop: (window.screen as any).availTop ?? 0,
            availWidth: window.screen.availWidth,
            availHeight: window.screen.availHeight,
            width: window.screen.width,
            height: window.screen.height,
            devicePixelRatio: window.devicePixelRatio || 1,
        };
    }

    function renderShareGuide(preset: string, plan: any) {
        if (!pwShareSteps) return;
        const guidance = PresentationWorkspace.getShareAppGuidance(
            preset as any,
            Boolean(plan?.singleDisplayMode),
            plan?.presentationDisplay?.name || 'Primary Display',
        );
        pwShareSteps.replaceChildren();
        const summary = document.createElement('p');
        summary.textContent = guidance.summary;
        const list = document.createElement('ol');
        for (const step of guidance.steps) {
            const li = document.createElement('li');
            li.textContent = step;
            list.appendChild(li);
        }
        const note = document.createElement('p');
        note.className = 'pw-muted';
        note.textContent = guidance.note;
        pwShareSteps.append(summary, list, note);
    }

    function renderState(payload: any) {
        const settings = payload?.settings;
        const state = payload?.state;
        const plan = payload?.plan;
        if (!settings || !state || !plan) return;
        pwEnabled.checked = Boolean(settings.enabled);
        pwBody.hidden = !settings.enabled;
        document.body.dataset.tone = resolveTone(settings.theme || 'light');
        if (pwTheme) pwTheme.value = settings.theme || 'light';
        if (pwWidth) pwWidth.value = String(settings.panelWidth || 440);
        if (pwHeight) pwHeight.value = String(settings.panelHeight || 720);
        if (pwShareApp) pwShareApp.value = settings.shareAppPreset || 'teams';
        if (pwBadge) {
            pwBadge.textContent = !settings.enabled
                ? 'Inactive'
                : state.status === 'error'
                ? 'Error'
                : state.status === 'active'
                ? 'Active'
                : state.status === 'single-display-fallback'
                ? 'Single-Display'
                : plan.singleDisplayMode
                ? 'Ready (Single-Display)'
                : 'Ready';
        }
        if (pwSummary) {
            const extCount = plan.extendedDisplays?.length ?? plan.displays?.length ?? 1;
            pwSummary.textContent = extCount > 1
                ? `${extCount} extended displays · Workspace -> ${plan.workspaceDisplay?.name || 'Secondary Display'}`
                : '1 display active · Single-Display Fallback';
        }
        if (pwPreview) {
            const boxes = PresentationWorkspace.computeArrangementLayout(plan.displays || [], settings, plan);
            pwPreview.replaceChildren();
            for (const box of boxes) {
                const el = document.createElement('div');
                el.className = 'pw-preview-box';
                el.dataset.role = box.role;
                el.style.left = `${box.leftPct}%`;
                el.style.top = `${box.topPct}%`;
                el.style.width = `${box.widthPct}%`;
                el.style.height = `${box.heightPct}%`;
                const title = document.createElement('span');
                title.textContent = box.label;
                const dims = document.createElement('span');
                dims.textContent = box.dimensionsLabel;
                el.append(title, dims);
                pwPreview.appendChild(el);
            }
        }
        if (pwNotice) {
            const note = state.recoveryNotice || plan.recoveryNotice || '';
            pwNotice.textContent = note;
            pwNotice.hidden = !note;
        }
        if (pwError) {
            const err = state.lastError || '';
            pwError.textContent = err;
            pwError.hidden = !err;
        }
        renderShareGuide(settings.shareAppPreset || 'teams', plan);
    }

    async function sendPw(action: string, extra?: object) {
        const res = await chrome.runtime.sendMessage({ action, screenHint: screenHint(), ...(extra || {}) });
        if (res?.ok) renderState(res);
        else if (res?.error && pwError) {
            pwError.textContent = res.error;
            pwError.hidden = false;
        }
        return res;
    }

    pwEnabled.addEventListener('change', () => void sendPw('presentation:updateSettings', { settings: { enabled: pwEnabled.checked } }));
    pwDetect?.addEventListener('click', () => void sendPw('presentation:syncDisplays'));
    pwTheme?.addEventListener('change', () => void sendPw('presentation:updateSettings', { settings: { theme: pwTheme.value } }));
    pwWidth?.addEventListener('change', () => void sendPw('presentation:updateSettings', { settings: { panelWidth: Number(pwWidth.value) } }));
    pwHeight?.addEventListener('change', () => void sendPw('presentation:updateSettings', { settings: { panelHeight: Number(pwHeight.value) } }));
    pwShareApp?.addEventListener('change', () => void sendPw('presentation:updateSettings', { settings: { shareAppPreset: pwShareApp.value } }));
    pwRestore?.addEventListener('click', () => void sendPw('presentation:restoreDefault'));
    pwStop?.addEventListener('click', () => void sendPw('presentation:stop'));
    pwStart?.addEventListener('click', async () => {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        await sendPw('presentation:start', { targetTabId: tab?.id });
    });

    chrome.storage?.onChanged?.addListener(changes => {
        if (changes?.assistantPresentationWorkspaceSettings || changes?.assistantPresentationWorkspaceState) {
            void sendPw('presentation:getState');
        }
    });
    void sendPw('presentation:getState');
})();

// ── Privacy & Share-Safe Mode popup controller ────────────────────────────────
(() => {
    const card = document.getElementById('privacy-control-card');
    const badge = document.getElementById('privacy-status-badge');
    const subtitle = document.getElementById('privacy-subtitle');
    const sessionStatus = document.getElementById('privacy-session-status');
    const interruptedEl = document.getElementById('privacy-interrupted-summary');
    const privacyToggleBtn = document.querySelector<HTMLButtonElement>('#privacy-toggle-btn');
    const shareSafeToggleBtn = document.querySelector<HTMLButtonElement>('#share-safe-toggle-btn');
    const recordingStartBtn = document.querySelector<HTMLButtonElement>('#recording-start-btn');
    const recordingPanel = document.getElementById('recording-status-panel');
    const recordingStatusToggleBtn = document.querySelector<HTMLButtonElement>('#recording-status-toggle-btn');
    const recordingStatusGrid = document.getElementById('recording-status-grid');
    const recValState = document.getElementById('rec-val-state');
    const recValSource = document.getElementById('rec-val-source');
    const recValWindows = document.getElementById('rec-val-windows');
    const recValBackend = document.getElementById('rec-val-backend');
    const recValReason = document.getElementById('rec-val-reason');
    const recordingStopBtn = document.querySelector<HTMLButtonElement>('#recording-stop-btn');
    const recordingClearTempBtn = document.querySelector<HTMLButtonElement>('#recording-clear-temp-btn');
    const recordingRestoreBtn = document.querySelector<HTMLButtonElement>('#recording-restore-btn');
    const recordingRestoreConfirm = document.getElementById('recording-restore-confirm');
    const recordingRestoreConfirmYes = document.querySelector<HTMLButtonElement>('#recording-restore-confirm-yes');
    const recordingRestoreConfirmNo = document.querySelector<HTMLButtonElement>('#recording-restore-confirm-no');
    const collabModeBtn = document.querySelector<HTMLButtonElement>('#collaborative-mode-btn');
    const collabConsentRow = document.getElementById('collaborative-consent-row');
    const collabConsentBox = document.querySelector<HTMLInputElement>('#collaborative-consent-checkbox');
    const collabPanel = document.getElementById('collaborative-status-panel');
    const colValAi = document.getElementById('col-val-ai');
    const colValShare = document.getElementById('col-val-share');
    const colValAuto = document.getElementById('col-val-auto');
    const colValPrivacy = document.getElementById('col-val-privacy');
    const colAiToggleBtn = document.querySelector<HTMLButtonElement>('#col-ai-toggle-btn');
    const colAutoToggleBtn = document.querySelector<HTMLButtonElement>('#col-auto-toggle-btn');
    const colEndBtn = document.querySelector<HTMLButtonElement>('#col-end-btn');
    const colOpenSettingsBtn = document.querySelector<HTMLButtonElement>('#col-open-settings-btn');
    const privacySettingsDetails = document.querySelector<HTMLDetailsElement>('#privacy-settings-details');
    const activityList = document.getElementById('privacy-activity-list');
    const shareStreamBtn = document.querySelector<HTMLButtonElement>('#share-safe-stream-btn');
    const restoreBtn = document.querySelector<HTMLButtonElement>('#privacy-restore-btn');
    const openPrivateWorkspaceBtn = document.querySelector<HTMLButtonElement>('#open-private-workspace-btn');
    const actionStatus = document.getElementById('privacy-action-status');
    const shortcutInput = document.querySelector<HTMLInputElement>('#privacy-shortcut-input');
    const shortcutRecordBtn = document.querySelector<HTMLButtonElement>('#privacy-shortcut-record');
    const shortcutResetBtn = document.querySelector<HTMLButtonElement>('#privacy-shortcut-reset');
    const shortcutKbd = document.getElementById('popup-privacy-shortcut-kbd');
    const clearTempBtn = document.querySelector<HTMLButtonElement>('#privacy-clear-temp-btn');
    const clearHistoryBtn = document.querySelector<HTMLButtonElement>('#privacy-clear-history-btn');
    const historyConfirm = document.getElementById('privacy-history-confirm');
    const historyConfirmYes = document.querySelector<HTMLButtonElement>('#privacy-history-confirm-yes');
    const historyConfirmNo = document.querySelector<HTMLButtonElement>('#privacy-history-confirm-no');
    const capsList = document.getElementById('privacy-capabilities-list');
    const limitationNote = document.getElementById('privacy-limitation-note');

    const settingInputs: Array<[string, string]> = [
        ['#privacy-close-sidebar', 'closeSidebarOnPrivacy'],
        ['#privacy-close-aux-recording', 'closeAuxiliaryWindowsOnRecording'],
        ['#privacy-clear-temp', 'clearTempDataOnPrivacy'],
        ['#privacy-auto-pw', 'autoPauseOnPresentationStart'],
        ['#privacy-redact-keys', 'redactApiKeys'],
        ['#privacy-redact-passwords', 'redactPasswords'],
        ['#privacy-redact-emails', 'redactEmails'],
        ['#privacy-redact-phones', 'redactPhones'],
        ['#privacy-redact-screen', 'redactSensitiveScreenRegions'],
    ];
    if (!card || !badge) return;

    let currentState: any = null;
    let currentSettings: any = null;
    let recordingShortcut = false;
    const activeShareStreams = new Map<string, MediaStream>();

    function pApi() {
        return (globalThis as any).BrowserAssistantPrivacy;
    }

    function setStatusMsg(text: string, isError = false) {
        if (!actionStatus) return;
        actionStatus.textContent = text;
        actionStatus.hidden = !text;
        actionStatus.dataset.error = String(isError);
    }

    function renderActivityLog(log: any[]) {
        if (!activityList) return;
        activityList.replaceChildren();
        const entries = Array.isArray(log) ? [...log].reverse().slice(0, 12) : [];
        if (!entries.length) {
            const empty = document.createElement('li');
            empty.textContent = 'No mode transitions recorded yet.';
            activityList.appendChild(empty);
            return;
        }
        for (const entry of entries) {
            const li = document.createElement('li');
            const detail = document.createElement('span');
            detail.textContent = `${entry.event}: ${entry.detail}`;
            const time = document.createElement('span');
            time.className = 'privacy-meta';
            time.textContent = new Date(entry.at || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            li.append(detail, time);
            activityList.appendChild(li);
        }
    }

    function renderCapabilities(caps: any) {
        const api = pApi();
        const resolved = caps || api?.getShareCapabilities?.();
        if (!resolved) return;
        if (capsList) {
            capsList.replaceChildren();
            for (const item of (resolved.items || [])) {
                const li = document.createElement('li');
                const tag = document.createElement('span');
                tag.className = item.supported ? 'privacy-cap-tag auto' : 'privacy-cap-tag manual';
                tag.textContent = item.supported ? 'Auto' : 'Manual';
                const txt = document.createElement('span');
                txt.textContent = `${item.label} — ${item.detail}`;
                li.append(tag, txt);
                capsList.appendChild(li);
            }
        }
        if (limitationNote) limitationNote.textContent = resolved.limitationNotice || '';
    }

    function renderPrivacy(payload: any) {
        const api = pApi();
        const state = payload?.state || api?.defaultState?.();
        const settings = payload?.settings || api?.defaultSettings?.();
        if (!state || !settings) return;
        currentState = state;
        currentSettings = settings;
        const isCollab = api?.isCollaborative ? api.isCollaborative(state) : state.phase === 'COLLABORATIVE_ACTIVE';
        const isFullLock = api?.isFullPrivacyLocked
            ? api.isFullPrivacyLocked(state)
            : Boolean(state.phase && state.phase !== 'NORMAL' && state.phase !== 'COLLABORATIVE_ACTIVE');
        const isRecording = api?.isRecordingPrivacy
            ? api.isRecordingPrivacy(state)
            : (isFullLock && Boolean(state.recordingPrivacyActive || state.mode === 'recording'));
        const paused = api?.isPaused ? api.isPaused(state) : Boolean(state.aiPaused || isFullLock);
        const isShareSafe = isFullLock && !isRecording && (state.shareSafeActive || state.mode === 'share-safe');
        const modeClass = isCollab ? 'collaborative' : (isRecording ? 'recording' : (!isFullLock ? 'normal' : (isShareSafe ? 'share-safe' : 'privacy')));
        const sessions: any[] = Array.isArray(state.activeSessions) ? state.activeSessions : [];
        const sessionCount = sessions.length;
        const autoEnabled = state.automationEnabled !== false;

        card.dataset.privacyMode = modeClass;
        badge.className = `privacy-badge ${modeClass}`;
        badge.textContent = api?.formatPrivacyStatusLabel
            ? api.formatPrivacyStatusLabel(state)
            : (isCollab ? 'Collaborative Mode' : (isRecording ? 'Recording Privacy Mode' : (!isFullLock ? 'Normal Mode' : (isShareSafe ? 'Share-Safe Mode' : 'Privacy Mode'))));
        if (subtitle) {
            subtitle.textContent = isCollab
                ? (paused ? 'Collaborative · AI Processing Paused' : 'Collaborative · AI Processing RUNNING')
                : (isRecording
                    ? (state.recordingSessionActive ? 'Recording Active · AI Processing Paused' : 'Recording Stopped · Confirm Restore')
                    : (paused ? 'AI Processing Paused' : 'AI Processing Ready'));
        }
        if (sessionStatus) {
            const parts: string[] = [];
            if (isCollab) {
                parts.push(sessionCount > 0
                    ? `Active session(s): ${sessionCount} · Visible disclosure ON`
                    : 'Manual Collaborative Mode · Visible disclosure ON');
            } else if (isRecording) {
                parts.push(state.recordingSessionActive
                    ? `Recording Privacy active (${state.recordingSource === 'media-stream' ? 'browser capture' : 'manual'})`
                    : 'Recording stopped · Explicit confirmation required to restore');
            } else if (state.shareSessionActive) {
                parts.push(state.shareSessionSource === 'presentation-workspace'
                    ? 'Active session: Presentation Workspace'
                    : 'Active session: Browser screen share');
            } else if (state.awaitingRestoreAfterShare) {
                parts.push('Sharing ended · Waiting for Restore authorization');
            } else if (isFullLock) {
                parts.push('Session paused · No screen content sent');
            } else {
                parts.push('No active sharing session · External apps require manual control');
            }
            if (state.lastClearedAt && !isCollab) {
                const when = new Date(state.lastClearedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                parts.push(`Temp cleared ${when}`);
            }
            sessionStatus.textContent = parts.join(' · ');
        }
        if (interruptedEl) {
            if (isFullLock && state.interruptedTaskSummary) {
                interruptedEl.textContent = state.interruptedTaskSummary;
                interruptedEl.hidden = false;
            } else {
                interruptedEl.hidden = true;
            }
        }
        if (privacyToggleBtn) {
            privacyToggleBtn.textContent = isFullLock && !isShareSafe && !isRecording ? 'Privacy Active' : 'Privacy Mode';
            privacyToggleBtn.setAttribute('aria-pressed', String(isFullLock && !isShareSafe && !isRecording));
            privacyToggleBtn.classList.toggle('active', isFullLock && !isShareSafe && !isRecording);
        }
        if (shareSafeToggleBtn) {
            shareSafeToggleBtn.textContent = isShareSafe ? 'Share-Safe Active' : 'Share-Safe Mode';
            shareSafeToggleBtn.setAttribute('aria-pressed', String(isShareSafe));
            shareSafeToggleBtn.classList.toggle('active', isShareSafe);
        }
        if (recordingStartBtn) {
            recordingStartBtn.textContent = isRecording
                ? (state.recordingSessionActive ? 'Recording Privacy Active' : 'Recording Stopped (Locked)')
                : 'Start Recording Privacy Mode';
            recordingStartBtn.setAttribute('aria-pressed', String(isRecording));
            recordingStartBtn.classList.toggle('active', isRecording);
        }
        if (recordingPanel) recordingPanel.hidden = !isRecording;
        if (isRecording) {
            if (recValState) {
                recValState.textContent = state.recordingSessionActive ? 'ACTIVE' : 'STOPPED';
                recValState.className = `col-val ${state.recordingSessionActive ? 'off' : 'warn'}`;
            }
            if (recValSource) {
                recValSource.textContent = state.recordingSource === 'media-stream'
                    ? 'BROWSER SHARE'
                    : (state.recordingSource === 'presentation-workspace' ? 'PRESENTATION' : 'MANUAL');
            }
            if (recValWindows) recValWindows.textContent = String(state.closedWindowsCount || 0);
            if (recValBackend) {
                recValBackend.textContent = state.phase === 'WAITING_FOR_USER_AUTH' ? 'PAUSED (SYNCED)' : 'PAUSING';
                recValBackend.className = 'col-val warn';
            }
            if (recValReason) {
                const clearedNote = state.lastClearedAt
                    ? ` · Temp cleared ${new Date(state.lastClearedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                    : '';
                recValReason.textContent = `${state.activationReason || 'Recording Privacy Mode paused AI processing.'}${clearedNote}`;
            }
            if (recordingStopBtn) {
                recordingStopBtn.disabled = state.recordingSessionActive === false;
                recordingStopBtn.textContent = state.recordingSessionActive === false ? 'Recording Stopped' : 'Stop Recording Privacy Mode';
            }
        } else if (recordingRestoreConfirm) {
            recordingRestoreConfirm.hidden = true;
        }
        if (collabModeBtn) {
            collabModeBtn.textContent = isCollab ? 'Collaborative Active' : 'Collaborative Mode';
            collabModeBtn.setAttribute('aria-pressed', String(isCollab));
            collabModeBtn.classList.toggle('active', isCollab);
        }
        if (collabConsentRow) collabConsentRow.hidden = isCollab;
        if (collabConsentBox && state.userConsentAccepted && !isCollab) {
            collabConsentBox.checked = true;
        }
        if (collabPanel) collabPanel.hidden = !isCollab;
        if (isCollab) {
            if (colValAi) {
                colValAi.textContent = paused ? 'PAUSED' : 'RUNNING';
                colValAi.className = `col-val ${paused ? 'warn' : 'ok'}`;
            }
            if (colValShare) {
                colValShare.textContent = sessionCount > 0 ? `ACTIVE (${sessionCount})` : (state.shareSessionActive ? 'ACTIVE' : 'MANUAL');
                colValShare.className = `col-val ${(sessionCount > 0 || state.shareSessionActive) ? 'ok' : ''}`;
            }
            if (colValAuto) {
                colValAuto.textContent = autoEnabled ? 'ENABLED' : 'DISABLED';
                colValAuto.className = `col-val ${autoEnabled ? 'ok' : 'warn'}`;
            }
            if (colValPrivacy) {
                colValPrivacy.textContent = state.privacyProtectionActive !== false ? 'ACTIVE' : 'OFF';
                colValPrivacy.className = 'col-val ok';
            }
            if (colAiToggleBtn) colAiToggleBtn.textContent = paused ? 'Resume AI Processing' : 'Pause AI Processing';
            if (colAutoToggleBtn) colAutoToggleBtn.textContent = autoEnabled ? 'Stop Automation' : 'Enable Automation';
            updateCollabBackendField();
        }
        if (restoreBtn) {
            restoreBtn.hidden = !isFullLock || isRecording;
            restoreBtn.disabled = state.phase !== 'WAITING_FOR_USER_AUTH' && isFullLock;
        }
        if (shareStreamBtn) {
            shareStreamBtn.textContent = activeShareStreams.size > 0
                ? `Stop Browser Share (${activeShareStreams.size})`
                : (isCollab ? 'Add Browser Share' : 'Share Window / Tab');
        }
        if (shortcutInput && !recordingShortcut) {
            shortcutInput.value = settings.shortcut || 'Alt+Shift+P';
        }
        if (shortcutKbd) {
            shortcutKbd.textContent = settings.shortcut || 'Alt+Shift+P';
        }
        for (const [selector, field] of settingInputs) {
            const box = document.querySelector<HTMLInputElement>(selector);
            if (box) box.checked = Boolean(settings[field]);
        }
        if (el) {
            if (isFullLock) {
                el.textContent = isRecording ? 'paused (Recording Privacy Mode)' : 'paused (Privacy Mode)';
                el.className = 'paused';
                lastBackendState = 'paused';
                updateCollabBackendField();
            } else if (el.className === 'paused' || (isCollab && lastBackendState === 'paused')) {
                checkPopupHealth();
            }
        }
        renderActivityLog(state.activityLog || []);
        if (payload?.capabilities) renderCapabilities(payload.capabilities);
    }

    async function sendPrivacy(msg: AssistantMessage): Promise<any> {
        try {
            const res = await chrome.runtime.sendMessage(msg);
            if (res?.ok && res.state) renderPrivacy(res);
            else if (res?.error) setStatusMsg(res.error, true);
            return res;
        } catch (error) {
            setStatusMsg(error instanceof Error ? error.message : 'Privacy action failed.', true);
            return { ok: false };
        }
    }

    privacyToggleBtn?.addEventListener('click', () => {
        const isFullLock = pApi()?.isFullPrivacyLocked
            ? pApi().isFullPrivacyLocked(currentState)
            : Boolean(currentState?.phase && currentState.phase !== 'NORMAL' && currentState.phase !== 'COLLABORATIVE_ACTIVE');
        if (isFullLock && !currentState?.shareSafeActive) {
            void sendPrivacy({ action: 'privacy:restore', authorized: true }).then(res => {
                if (res?.ok) setStatusMsg('Assistant restored. Previous tasks were not auto-restarted.');
            });
        } else {
            void sendPrivacy({ action: 'privacy:activate', mode: 'privacy', reason: 'Manual Privacy Mode activation', shareSessionSource: 'manual' }).then(res => {
                if (res?.ok) setStatusMsg('Privacy Mode active. AI paused and temporary data cleared.');
            });
        }
    });

    shareSafeToggleBtn?.addEventListener('click', () => {
        const isFullLock = pApi()?.isFullPrivacyLocked
            ? pApi().isFullPrivacyLocked(currentState)
            : Boolean(currentState?.phase && currentState.phase !== 'NORMAL' && currentState.phase !== 'COLLABORATIVE_ACTIVE');
        const isShareSafe = isFullLock && Boolean(currentState?.shareSafeActive || currentState?.mode === 'share-safe');
        if (isShareSafe) {
            void sendPrivacy({ action: 'privacy:restore', authorized: true }).then(res => {
                if (res?.ok) setStatusMsg('Assistant restored after Share-Safe Mode.');
            });
        } else {
            void sendPrivacy({ action: 'privacy:activate', mode: 'share-safe', reason: 'Manual Share-Safe Mode activation', shareSessionSource: 'manual' }).then(res => {
                if (res?.ok) setStatusMsg('Share-Safe Mode active. Ready to share safely.');
            });
        }
    });

    recordingStartBtn?.addEventListener('click', () => {
        const isRec = pApi()?.isRecordingPrivacy ? pApi().isRecordingPrivacy(currentState) : false;
        if (isRec) {
            setStatusMsg('Recording Privacy Mode is already active. Use Stop Recording Privacy Mode, then Restore Assistant.');
            return;
        }
        const firstSessionId = activeShareStreams.keys().next().value;
        void sendPrivacy({
            action: 'recording:start',
            shareSessionSource: firstSessionId ? 'media-stream' : 'manual',
            sessionId: firstSessionId,
            reason: firstSessionId
                ? 'Recording Privacy Mode started with linked browser screen share'
                : 'Recording Privacy Mode started (manual)',
        }).then(res => {
            if (res?.ok) setStatusMsg('Recording Privacy Mode active. AI paused, panels/windows closed, and temporary data cleared.');
        });
    });

    recordingStatusToggleBtn?.addEventListener('click', () => {
        if (!recordingStatusGrid) return;
        const willHide = !recordingStatusGrid.hidden;
        recordingStatusGrid.hidden = willHide;
        recordingStatusToggleBtn.textContent = willHide ? 'View Recording Mode Status' : 'Hide Status';
    });

    recordingStopBtn?.addEventListener('click', async () => {
        for (const [id, stream] of activeShareStreams.entries()) {
            for (const track of stream.getTracks()) track.stop();
            activeShareStreams.delete(id);
        }
        const res = await sendPrivacy({ action: 'recording:stop', shareSessionSource: 'manual' });
        if (res?.ok) setStatusMsg('Recording stopped. AI remains paused — click Restore Assistant and confirm when ready.');
    });

    recordingClearTempBtn?.addEventListener('click', () => {
        void sendPrivacy({ action: 'recording:clearTemp' }).then(res => {
            if (res?.ok) setStatusMsg(`Cleared ${Array.isArray(res.cleared) ? res.cleared.length : 0} temporary item(s). Preferences preserved.`);
        });
    });

    recordingRestoreBtn?.addEventListener('click', () => {
        if (recordingRestoreConfirm) recordingRestoreConfirm.hidden = false;
    });
    recordingRestoreConfirmNo?.addEventListener('click', () => {
        if (recordingRestoreConfirm) recordingRestoreConfirm.hidden = true;
    });
    recordingRestoreConfirmYes?.addEventListener('click', () => {
        if (recordingRestoreConfirm) recordingRestoreConfirm.hidden = true;
        void sendPrivacy({ action: 'recording:restore', authorized: true, confirmed: true }).then(res => {
            if (res?.ok) {
                const bh = res.backendHealth;
                const bhLabel = bh?.ok
                    ? `backend online${bh.version ? ` v${bh.version}` : ''}`
                    : (bh?.status === 'auth_required' ? 'backend requires API password' : 'backend offline');
                setStatusMsg(`Assistant restored (${bhLabel}). Cancelled requests were NOT restarted.`);
                checkPopupHealth();
            }
        });
    });

    collabModeBtn?.addEventListener('click', () => {
        const isCollab = pApi()?.isCollaborative ? pApi().isCollaborative(currentState) : currentState?.phase === 'COLLABORATIVE_ACTIVE';
        if (isCollab) {
            setStatusMsg('Collaborative Mode is already active. Use End Collaborative Session below to return to Normal Mode.');
            return;
        }
        if (!collabConsentBox?.checked) {
            collabConsentBox?.focus();
            setStatusMsg('Check the consent box first to activate Collaborative Mode with visible AI disclosure.', true);
            return;
        }
        void sendPrivacy({
            action: 'collaborative:activate',
            consentAccepted: true,
            reason: 'Manual Collaborative Mode activation from popup',
        }).then(res => {
            if (res?.ok) {
                setStatusMsg('Collaborative Mode active. AI stays running with visible disclosure and credential redaction.');
                checkPopupHealth();
            }
        });
    });

    colAiToggleBtn?.addEventListener('click', () => {
        const paused = pApi()?.isPaused ? pApi().isPaused(currentState) : Boolean(currentState?.aiPaused);
        void sendPrivacy({ action: paused ? 'collaborative:resumeAi' : 'collaborative:pauseAi' }).then(res => {
            if (res?.ok) setStatusMsg(paused ? 'AI processing resumed in Collaborative Mode.' : 'AI processing paused. Backend remains connected.');
        });
    });

    colAutoToggleBtn?.addEventListener('click', () => {
        const nextEnabled = currentState?.automationEnabled === false;
        void sendPrivacy({ action: 'collaborative:setAutomation', enabled: nextEnabled }).then(res => {
            if (res?.ok) setStatusMsg(nextEnabled ? 'Automation enabled in Collaborative Mode.' : 'Automation stopped. AI text processing remains available.');
        });
    });

    colEndBtn?.addEventListener('click', () => {
        for (const [id, stream] of activeShareStreams.entries()) {
            for (const track of stream.getTracks()) track.stop();
            activeShareStreams.delete(id);
        }
        void sendPrivacy({ action: 'collaborative:end', authorized: true }).then(res => {
            if (res?.ok) setStatusMsg('Collaborative session ended. Returned to Normal Mode.');
        });
    });

    colOpenSettingsBtn?.addEventListener('click', () => {
        if (privacySettingsDetails) {
            privacySettingsDetails.open = true;
            privacySettingsDetails.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
    });

    restoreBtn?.addEventListener('click', () => {
        void sendPrivacy({ action: 'privacy:restore', authorized: true }).then(res => {
            if (res?.ok) setStatusMsg('Assistant restored. Cancelled requests remain stopped.');
        });
    });

    openPrivateWorkspaceBtn?.addEventListener('click', async () => {
        openPrivateWorkspaceBtn.disabled = true;
        try {
            const res = await chrome.runtime.sendMessage({ action: 'privateWorkspace:open' });
            if (!res?.ok) throw new Error(res?.error || 'Could not open Private Workspace window.');
            setStatusMsg(res.reused ? 'Focused Private Workspace window.' : 'Opened Private Workspace window.');
        } catch (err) {
            setStatusMsg(err instanceof Error ? err.message : 'Could not open Private Workspace.', true);
        } finally {
            openPrivateWorkspaceBtn.disabled = false;
        }
    });

    shareStreamBtn?.addEventListener('click', async () => {
        const isCollab = pApi()?.isCollaborative ? pApi().isCollaborative(currentState) : currentState?.phase === 'COLLABORATIVE_ACTIVE';
        if (activeShareStreams.size > 0) {
            const ids = [...activeShareStreams.keys()];
            for (const id of ids) {
                const stream = activeShareStreams.get(id);
                if (stream) {
                    for (const track of stream.getTracks()) track.stop();
                }
                activeShareStreams.delete(id);
                await sendPrivacy({
                    action: isCollab ? 'collaborative:removeSession' : 'privacy:shareSessionEnded',
                    shareSessionSource: 'media-stream',
                    sessionId: id,
                });
            }
            setStatusMsg(isCollab
                ? 'Browser sharing stopped. Collaborative Mode stays active.'
                : 'Sharing ended. Privacy Mode remains active until you restore.');
            return;
        }
        if (!navigator.mediaDevices?.getDisplayMedia) {
            setStatusMsg('Browser getDisplayMedia is unavailable here. Use manual mode controls instead.', true);
            return;
        }
        try {
            const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
            const sessionId = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `share_${Date.now()}`;
            activeShareStreams.set(sessionId, stream);
            const [videoTrack] = stream.getVideoTracks();
            videoTrack?.addEventListener('ended', () => {
                activeShareStreams.delete(sessionId);
                void sendPrivacy({
                    action: (pApi()?.isCollaborative?.(currentState) ? 'collaborative:removeSession' : 'privacy:shareSessionEnded'),
                    shareSessionSource: 'media-stream',
                    sessionId,
                });
                setStatusMsg(pApi()?.isCollaborative?.(currentState)
                    ? 'Screen sharing ended. Collaborative Mode remains active.'
                    : 'Screen sharing ended. Click Restore Assistant when ready.');
            }, { once: true });
            await sendPrivacy({
                action: 'privacy:shareSessionStarted',
                mode: isCollab ? 'collaborative' : 'share-safe',
                consentAccepted: isCollab ? true : undefined,
                shareSessionSource: 'media-stream',
                sessionId,
                label: 'Browser screen share',
                reason: isCollab
                    ? 'Collaborative screen-sharing session started'
                    : 'Browser screen-sharing session started',
            });
            setStatusMsg(isCollab
                ? 'Screen sharing linked to Collaborative Mode. AI stays active with visible disclosure.'
                : 'Screen sharing linked. Share-Safe Mode will stay locked until you restore.');
        } catch (error) {
            const msg = error instanceof Error ? error.message : 'Screen sharing was cancelled.';
            setStatusMsg(/denied|cancel|dismiss/i.test(msg) ? 'Screen share cancelled. No changes made.' : msg, false);
        }
    });

    async function saveShortcutValue(raw: string) {
        const api = pApi();
        const parsed = api?.parseShortcut ? api.parseShortcut(raw) : null;
        if (!parsed) {
            setStatusMsg('Use a non-reserved chord with Ctrl, Alt, or Meta plus a key (e.g. Alt+Shift+P).', true);
            return;
        }
        await sendPrivacy({ action: 'privacy:updateSettings', settings: { shortcut: parsed.canonical } });
        setStatusMsg(`Shortcut saved: ${parsed.canonical}`);
    }

    shortcutRecordBtn?.addEventListener('click', () => {
        recordingShortcut = !recordingShortcut;
        shortcutRecordBtn.textContent = recordingShortcut ? 'Press keys…' : 'Record';
        if (recordingShortcut && shortcutInput) {
            shortcutInput.value = '';
            shortcutInput.focus();
            setStatusMsg('Press your desired modifier + key combination (Esc to cancel).');
        }
    });

    shortcutInput?.addEventListener('keydown', event => {
        if (!recordingShortcut) {
            if (event.key === 'Enter') {
                event.preventDefault();
                void saveShortcutValue(shortcutInput.value);
            }
            return;
        }
        if (event.key === 'Escape') {
            recordingShortcut = false;
            if (shortcutRecordBtn) shortcutRecordBtn.textContent = 'Record';
            shortcutInput.value = currentSettings?.shortcut || 'Alt+Shift+P';
            setStatusMsg('');
            return;
        }
        event.preventDefault();
        const formatted = pApi()?.formatShortcutFromEvent?.(event);
        if (!formatted) return;
        recordingShortcut = false;
        if (shortcutRecordBtn) shortcutRecordBtn.textContent = 'Record';
        shortcutInput.value = formatted;
        void saveShortcutValue(formatted);
    });

    shortcutInput?.addEventListener('change', () => {
        if (!recordingShortcut) void saveShortcutValue(shortcutInput.value);
    });

    shortcutResetBtn?.addEventListener('click', () => {
        recordingShortcut = false;
        if (shortcutRecordBtn) shortcutRecordBtn.textContent = 'Record';
        void saveShortcutValue('Alt+Shift+P');
    });

    for (const [selector, field] of settingInputs) {
        document.querySelector<HTMLInputElement>(selector)?.addEventListener('change', event => {
            const target = event.currentTarget as HTMLInputElement;
            void sendPrivacy({ action: 'privacy:updateSettings', settings: { [field]: target.checked } });
        });
    }

    clearTempBtn?.addEventListener('click', () => {
        void sendPrivacy({ action: 'privacy:clearSensitiveData', scope: 'temp' }).then(res => {
            if (res?.ok) setStatusMsg(`Cleared ${Array.isArray(res.cleared) ? res.cleared.length : 0} temporary cache item(s). Preferences preserved.`);
        });
    });

    clearHistoryBtn?.addEventListener('click', () => {
        if (historyConfirm) historyConfirm.hidden = false;
    });
    historyConfirmNo?.addEventListener('click', () => {
        if (historyConfirm) historyConfirm.hidden = true;
    });
    historyConfirmYes?.addEventListener('click', () => {
        if (historyConfirm) historyConfirm.hidden = true;
        void sendPrivacy({ action: 'privacy:clearSensitiveData', scope: 'history' }).then(res => {
            if (res?.ok) setStatusMsg('Saved scan history deleted from local backend.');
        });
    });

    chrome.storage?.onChanged?.addListener?.((changes, area) => {
        if (area && area !== 'local') return;
        const api = pApi();
        if (changes?.[api?.STATE_KEY || 'assistantPrivacyState'] || changes?.[api?.SETTINGS_KEY || 'assistantPrivacySettings']) {
            void sendPrivacy({ action: 'privacy:getState' });
        }
    });

    renderCapabilities(null);
    void sendPrivacy({ action: 'privacy:getState' });
})();
