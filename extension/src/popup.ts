// Popup health check script
const el = document.getElementById('server-status');
function checkPopupHealth() {
    if (!el) return;
    el.textContent = 'Checking…';
    el.className = '';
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
        })
        .catch(() => {
            el.textContent = 'offline';
            el.className = 'offline';
        });
}
checkPopupHealth();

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
        checkPopupHealth();
        void refreshBillingStatus();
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

// ── Plan, Razorpay upgrade & server-side daily quota controller ───────────────
const planBadge = document.getElementById('plan-badge');
const planQuota = document.getElementById('plan-quota');
const planFeatures = document.getElementById('plan-features');
const licenseInput = document.querySelector<HTMLInputElement>('#license-key-input');
const licenseActivateBtn = document.querySelector<HTMLButtonElement>('#license-activate-btn');
const licenseRemoveBtn = document.querySelector<HTMLButtonElement>('#license-remove-btn');
const planUpgradeBtn = document.querySelector<HTMLButtonElement>('#plan-upgrade-btn');
const planStatus = document.getElementById('plan-status');

function setPlanStatus(text: string, isError = false) {
    if (!planStatus) return;
    planStatus.textContent = text;
    planStatus.hidden = !text;
    planStatus.dataset.error = String(isError);
}

function renderBillingSnapshot(data: any, hasStoredKey: boolean) {
    if (!planBadge || !planQuota) return;
    const enabled = data?.licensing_enabled === true;
    const isPro = data?.plan === 'pro' && data?.license_valid === true;
    if (isPro) {
        planBadge.textContent = 'Pro Active';
        planBadge.className = 'plan-badge pro';
        const textLim = data?.limits?.text_scan || {};
        const expiry = data?.expires_at ? new Date(Number(data.expires_at) * 1000).toLocaleDateString() : 'active';
        planQuota.textContent = `Key ${data.key_prefix || 'active'} · expires ${expiry} · ${textLim.total_used ?? 0} / ${textLim.limit ?? 500} calls today`;
        if (planFeatures) planFeatures.textContent = 'Unlocked: Text Scan, Vision Scan, Coding, Journal & Agentic V3';
    } else if (!enabled) {
        planBadge.textContent = 'Unlimited (Local)';
        planBadge.className = 'plan-badge';
        planQuota.textContent = 'Licensing is disabled on this backend (LICENSING_ENABLED=false).';
        if (planFeatures) planFeatures.textContent = 'Enable LICENSING_ENABLED=true on your hosted server to enforce Free/Pro limits.';
    } else {
        planBadge.textContent = 'Free Plan';
        planBadge.className = 'plan-badge free';
        const textLim = data?.limits?.text_scan || {};
        planQuota.textContent = `Text scans today: ${textLim.used ?? 0} / ${textLim.limit ?? 10} (${textLim.remaining ?? 0} left)`;
        if (planFeatures) planFeatures.textContent = 'Pro unlocks: Vision Scan, Coding Solutions, Journal & Agentic V3';
    }
    if (licenseRemoveBtn) licenseRemoveBtn.hidden = !hasStoredKey;
    if (planUpgradeBtn) {
        const monthly = data?.plans?.pro_monthly;
        const priceLabel = monthly?.amount_paise ? `₹${Math.round(Number(monthly.amount_paise) / 100)}/mo` : 'Razorpay';
        planUpgradeBtn.textContent = isPro ? `Renew (${priceLabel})` : `Upgrade (${priceLabel})`;
    }
}

async function refreshBillingStatus() {
    if (!planBadge || !chrome.runtime?.sendMessage) return;
    const saved = await chrome.storage.local.get('assistantLicenseKey').catch(() => ({} as Record<string, unknown>));
    const storedKey = typeof saved.assistantLicenseKey === 'string' ? saved.assistantLicenseKey.trim() : '';
    if (licenseInput && document.activeElement !== licenseInput) licenseInput.value = storedKey;
    try {
        const res = await chrome.runtime.sendMessage({ action: 'apiRequest', path: '/billing/status', method: 'GET' });
        if (!res?.ok) throw new Error(res?.error || 'Could not load plan status.');
        renderBillingSnapshot(res.data, Boolean(storedKey));
    } catch {
        planBadge.textContent = 'Offline';
        planBadge.className = 'plan-badge';
        if (planQuota) planQuota.textContent = 'Connect to backend to check plan & daily quota.';
        if (licenseRemoveBtn) licenseRemoveBtn.hidden = !storedKey;
    }
}

licenseActivateBtn?.addEventListener('click', async () => {
    const rawKey = licenseInput?.value.trim() || '';
    if (!rawKey) { setPlanStatus('Enter your Pro license key first.', true); return; }
    if (licenseActivateBtn) licenseActivateBtn.disabled = true;
    setPlanStatus('Verifying license key…');
    try {
        const res = await chrome.runtime.sendMessage({
            action: 'apiRequest', path: '/billing/activate', method: 'POST', body: { license_key: rawKey },
        });
        if (!res?.ok) {
            const detail = res?.data?.detail;
            throw new Error((typeof detail === 'object' && detail?.message) || res?.error || 'Invalid license key.');
        }
        await chrome.storage.local.set({ assistantLicenseKey: rawKey });
        renderBillingSnapshot(res.data, true);
        setPlanStatus('Pro license activated! All features unlocked.');
    } catch (error) {
        setPlanStatus(error instanceof Error ? error.message : 'Activation failed.', true);
    } finally {
        if (licenseActivateBtn) licenseActivateBtn.disabled = false;
    }
});

licenseRemoveBtn?.addEventListener('click', async () => {
    await chrome.storage.local.remove('assistantLicenseKey');
    if (licenseInput) licenseInput.value = '';
    setPlanStatus('License key removed from this browser.');
    void refreshBillingStatus();
});

planUpgradeBtn?.addEventListener('click', async () => {
    try {
        const res = await chrome.runtime.sendMessage({ action: 'billing:openCheckout' });
        if (!res?.ok) throw new Error(res?.error || 'Could not open Razorpay Checkout.');
    } catch (error) {
        setPlanStatus(error instanceof Error ? error.message : 'Checkout unavailable.', true);
    }
});

void refreshBillingStatus();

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
