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
            const parseIpv4 = (host: string): number[] | null => {
                const c = host.replace(/\.$/, '').toLowerCase();
                if (/^\d+$/.test(c)) {
                    const n = Number(c);
                    return Number.isInteger(n) && n >= 0 && n <= 0xFFFFFFFF ? [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255] : null;
                }
                const parts = c.split('.');
                if (parts.length !== 4) return null;
                const octets: number[] = [];
                for (const p of parts) {
                    if (!/^(?:0|[1-9]\d{0,2})$/.test(p)) return null;
                    const n = Number(p);
                    if (n < 0 || n > 255) return null;
                    octets.push(n);
                }
                return octets;
            };
            const isPrivateHostName = (host: string): boolean => {
                const h = host.replace(/^\[|\]$/g, '').split('%')[0].replace(/\.$/, '').toLowerCase();
                if (!h || h === '0.0.0.0' || h === '::' || h === '::1' || h === '0:0:0:0:0:0:0:1'
                    || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.localhost')
                    || h === 'metadata' || h === 'metadata.google.internal') return true;
                const ipv4 = parseIpv4(h);
                if (ipv4) {
                    const [a, b] = ipv4;
                    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127)
                        || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
                        || (a === 192 && b === 168) || a >= 224;
                }
                if (h.includes(':')) {
                    if (h.startsWith('::ffff:')) {
                        const mapped = h.slice(7);
                        const mappedIpv4 = parseIpv4(mapped);
                        if (mappedIpv4) return isPrivateHostName(mappedIpv4.join('.'));
                        const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
                        if (hexMatch) {
                            const hi = parseInt(hexMatch[1], 16);
                            const lo = parseInt(hexMatch[2], 16);
                            return isPrivateHostName(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
                        }
                        return true;
                    }
                    if (h.startsWith('64:ff9b:') || /^(?:fc|fd)[0-9a-f]{2}:/i.test(h)
                        || /^fe[89ab][0-9a-f]:/i.test(h) || /^ff[0-9a-f]{2}:/i.test(h)) return true;
                }
                return false;
            };
            const isPrivateHost = !local && isPrivateHostName(parsed.hostname);
            if (parsed.username || parsed.password || !['http:', 'https:'].includes(parsed.protocol)
                || (!local && parsed.protocol !== 'https:') || parsed.pathname !== '/' || parsed.search || parsed.hash
                || isPrivateHost) {
                throw Error('Use a plain HTTPS server URL, or an HTTP loopback URL for a local server.');
            }
        }
        await chrome.storage.local.set({assistantBackendUrl: rawUrl, assistantBackendToken: token});
        backendSettingsStatus!.textContent = `Saved: ${rawUrl || 'http://127.0.0.1:8000'}`;
        backendSettingsStatus!.hidden = false;
        checkPopupHealth();
    } catch (error) {
        backendSettingsStatus!.textContent = error.message;
        backendSettingsStatus!.hidden = false;
    }
});

const agenticEnabledInput = document.querySelector<HTMLInputElement>('#agentic-enabled');
const agenticTokenInput = document.querySelector<HTMLInputElement>('#agentic-token');
const saveAgenticBtn = document.querySelector<HTMLButtonElement>('#save-agentic');
const agenticSettingsStatus = document.getElementById('agentic-settings-status');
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
        if (pwStop) pwStop.hidden = !settings.enabled && state.status === 'inactive';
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
            const boxes = PresentationWorkspace.computeArrangementLayout(
                plan.displays || [],
                plan.presentationDisplay?.id || '',
                plan.workspaceDisplay?.id || '',
            );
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
    pwWidth?.addEventListener('change', () => {
        const val = Number(pwWidth.value);
        if (Number.isFinite(val) && val > 0) void sendPw('presentation:updateSettings', { settings: { panelWidth: val } });
    });
    pwHeight?.addEventListener('change', () => {
        const val = Number(pwHeight.value);
        if (Number.isFinite(val) && val > 0) void sendPw('presentation:updateSettings', { settings: { panelHeight: val } });
    });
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
