// Popup health check script
const el = document.getElementById('server-status');
new Promise<{ groq_configured?: boolean }>((resolve, reject) => {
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
        el.textContent = d.groq_configured ? 'online (Groq ✓)' : 'online (no Groq key)';
        el.className = 'online';
    })
    .catch(() => {
        el.textContent = 'offline';
        el.className = 'offline';
    });

const backendUrl = document.querySelector<HTMLInputElement>('#backend-url');
const backendToken = document.querySelector<HTMLInputElement>('#backend-token');
const saveBackend = document.querySelector<HTMLButtonElement>('#save-backend');
const backendSettingsStatus = document.getElementById('backend-settings-status');
void chrome.storage.local.get(['assistantBackendUrl', 'assistantBackendToken']).then(saved => {
    if (backendUrl) backendUrl.value = typeof saved.assistantBackendUrl === 'string' ? saved.assistantBackendUrl : '';
    if (backendToken) backendToken.value = typeof saved.assistantBackendToken === 'string' ? saved.assistantBackendToken : '';
});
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
    } catch (error) {
        backendSettingsStatus!.textContent = error.message;
        backendSettingsStatus!.hidden = false;
    }
});

const agenticEnabledInput = document.querySelector<HTMLInputElement>('#agentic-enabled');
const agenticTokenInput = document.querySelector<HTMLInputElement>('#agentic-token');
const saveAgenticBtn = document.querySelector<HTMLButtonElement>('#save-agentic');
const agenticSettingsStatus = document.getElementById('agentic-settings-status');
if (chrome.storage?.local) {
    void chrome.storage.local.get(['assistantAgenticEnabled', 'assistantAgenticToken']).then(saved => {
        if (agenticEnabledInput) agenticEnabledInput.checked = saved?.assistantAgenticEnabled === true;
        if (agenticTokenInput) agenticTokenInput.value = typeof saved?.assistantAgenticToken === 'string' ? saved.assistantAgenticToken : '';
    }).catch(() => {});
}
saveAgenticBtn?.addEventListener('click', async () => {
    try {
        const enabled = Boolean(agenticEnabledInput?.checked);
        const token = agenticTokenInput?.value.trim() || '';
        if (enabled && !token) {
            throw Error('An Agentic API token is required before enabling Agentic V3.');
        }
        await chrome.storage.local.set({assistantAgenticEnabled: enabled, assistantAgenticToken: token});
        if (agenticSettingsStatus) {
            agenticSettingsStatus.textContent = enabled ? 'Agentic V3 enabled (token saved).' : 'Agentic V3 disabled.';
            agenticSettingsStatus.hidden = false;
        }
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
