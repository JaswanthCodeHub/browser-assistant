// Global history is rendered only inside this extension-owned page.
(() => {
    interface ScanRecord {
        id?: number;
        created_at?: string;
        scan_type?: string;
        url?: string;
        provider?: string;
        results?: string;
    }
    interface RunRecord {
        type?: string;
        status?: string;
        started_at?: string;
        completed?: number;
        failed?: number;
        total?: number;
        url?: string;
    }
    const list = document.getElementById('history-list');
    const runs = document.getElementById('automation-history-list');
    const status = document.getElementById('history-status');
    const details = document.getElementById('history-details');
    const result = document.getElementById('history-result');
    const metadata = document.getElementById('history-result-meta');
    const refresh = document.getElementById('history-refresh') as HTMLButtonElement;
    const clear = document.getElementById('history-clear') as HTMLButtonElement;
    const clearTemp = document.getElementById('history-clear-temp') as HTMLButtonElement | null;
    const privacyBanner = document.getElementById('history-privacy-banner');
    const confirmation = document.getElementById('history-confirmation');
    const confirmClear = document.getElementById('history-confirm-clear') as HTMLButtonElement;
    const cancelClear = document.getElementById('history-cancel-clear') as HTMLButtonElement;
    let records: ScanRecord[] = [];
    let busy = false;
    let privacyPaused = false;

    function applyHistoryPrivacyState(state: any) {
        const api = window.BrowserAssistantPrivacy;
        privacyPaused = api?.isPaused ? api.isPaused(state) : Boolean(state?.aiPaused);
        if (privacyBanner) {
            const label = api?.formatPrivacyStatusLabel ? api.formatPrivacyStatusLabel(state) : 'Privacy Mode';
            privacyBanner.hidden = !privacyPaused;
            privacyBanner.textContent = privacyPaused
                ? `${label} is active — AI processing is paused. You can still delete saved scans or temporary cache here.`
                : '';
        }
        clear.disabled = busy || (!privacyPaused && records.length === 0);
    }

    function setStatus(message: string, error = false) {
        status.textContent = message;
        status.dataset.error = String(error);
    }
    function setBusy(value: boolean) {
        busy = value;
        refresh.disabled = value;
        clear.disabled = value || (!privacyPaused && records.length === 0);
        if (clearTemp) clearTemp.disabled = value;
        confirmClear.disabled = value;
        cancelClear.disabled = value;
    }
    async function request(path: string, method: string) {
        const response = await chrome.runtime.sendMessage<AssistantMessage, AssistantMessageResponse>({action: 'apiRequest', path, method});
        if (!response?.ok) {
            const detail = response?.data?.detail;
            throw Error(response?.error || (typeof detail === 'string' ? detail : 'Could not access saved history. Check the local server.'));
        }
        return response.data;
    }
    function clearDetails() {
        details.hidden = true;
        metadata.textContent = '';
        result.textContent = '';
    }
    function showRecord(record: ScanRecord) {
        metadata.textContent = [record.created_at, record.scan_type, record.provider, record.url].filter(Boolean).join('\n');
        const raw = typeof record.results === 'string' ? record.results : '';
        try { result.textContent = JSON.stringify(JSON.parse(raw), null, 2); }
        catch { result.textContent = raw || 'No saved result text.'; }
        details.hidden = false;
    }
    function renderScans() {
        list.replaceChildren();
        if (!records.length) {
            const empty = document.createElement('li');
            empty.textContent = 'No saved scans.';
            list.appendChild(empty);
        }
        for (const record of records) {
            const item = document.createElement('li');
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = [record.created_at || 'Unknown time', record.scan_type || 'Scan', record.url || 'No saved URL'].join('\n');
            button.addEventListener('click', () => showRecord(record));
            item.appendChild(button);
            list.appendChild(item);
        }
    }
    function renderRuns(items: RunRecord[]) {
        runs.replaceChildren();
        const summaries = items.length ? items : [null];
        for (const run of summaries) {
            const item = document.createElement('li');
            item.textContent = run ? [run.started_at || 'Unknown time', run.type || 'Run', run.status || 'Unknown status',
                `${Number.isFinite(run.completed) ? run.completed : 0} completed`,
                `${Number.isFinite(run.failed) ? run.failed : 0} failed`, run.url || ''].filter(Boolean).join(' · ') : 'No saved automation runs.';
            runs.appendChild(item);
        }
    }
    async function loadHistory() {
        if (busy) return;
        confirmation.hidden = true;
        setBusy(true);
        setStatus('Loading saved history…');
        const responses = await Promise.allSettled(['/history', '/automation-history'].map(async path => {
            const data = await request(path, 'GET');
            if (!Array.isArray(data?.items)) throw Error('The server returned invalid history data.');
            return data.items.filter(item => item && typeof item === 'object');
        }));
        if (responses[0].status === 'fulfilled') {
            records = responses[0].value as ScanRecord[];
            clearDetails();
            renderScans();
        } else if (!records.length) {
            clearDetails();
            renderScans();
        }
        if (responses[1].status === 'fulfilled') renderRuns(responses[1].value as RunRecord[]);
        else runs.replaceChildren();
        const failure = responses.find(item => item.status === 'rejected') as PromiseRejectedResult | undefined;
        setStatus(failure ? failure.reason?.message || 'Could not load saved history.' : 'Saved history loaded.', Boolean(failure));
        setBusy(false);
    }
    async function deleteHistory() {
        if (busy || confirmation.hidden) return;
        setBusy(true);
        setStatus('Clearing saved scans…');
        try {
            await request('/history', 'DELETE');
            records = [];
            clearDetails();
            renderScans();
            confirmation.hidden = true;
            setStatus('Saved scans cleared. Automation run history is kept.');
        } catch (error) {
            setStatus(error.message || 'Could not clear saved scans.', true);
        } finally { setBusy(false); }
    }
    refresh.addEventListener('click', () => { void loadHistory(); });
    clear.addEventListener('click', () => { if (!busy) confirmation.hidden = false; });
    clearTemp?.addEventListener('click', () => {
        if (busy) return;
        setBusy(true);
        void chrome.runtime.sendMessage({ action: 'privacy:clearSensitiveData', scope: 'temp' })
            .then(res => setStatus(res?.ok ? 'Temporary sensitive screenshots and cache cleared. Preferences preserved.' : (res?.error || 'Could not clear temporary cache.'), !res?.ok))
            .catch(() => setStatus('Could not clear temporary cache.', true))
            .finally(() => setBusy(false));
    });
    cancelClear.addEventListener('click', () => { if (!busy) confirmation.hidden = true; });
    confirmClear.addEventListener('click', () => { void deleteHistory(); });
    chrome.storage?.local?.onChanged?.addListener?.(changes => {
        const key = window.BrowserAssistantPrivacy?.STATE_KEY || 'assistantPrivacyState';
        if (changes[key]) applyHistoryPrivacyState(changes[key].newValue);
    });
    void chrome.runtime.sendMessage({ action: 'privacy:getState' }).then(res => {
        if (res?.ok && res.state) applyHistoryPrivacyState(res.state);
        if (!privacyPaused) void loadHistory();
        else setStatus('Privacy Mode is active — automatic history fetch paused. Click Refresh after restoring, or delete saved scans now.');
    }).catch(() => { void loadHistory(); });
})();
