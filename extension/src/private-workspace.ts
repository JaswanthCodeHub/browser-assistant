// Private Workspace standalone extension window controller.
// Runs exclusively on chrome-extension://<id>/private-workspace.html.
// Event-driven via chrome.storage.onChanged and runtime messages (zero polling intervals).
(() => {
    const pwsApi = () => (globalThis as any).BrowserAssistantPrivateWorkspace;
    const privApi = () => (globalThis as any).BrowserAssistantPrivacy;

    const modeBadge = document.getElementById('pws-mode-badge');
    const refreshBtn = document.querySelector<HTMLButtonElement>('#pws-refresh-btn');
    const sharedTabEl = document.getElementById('pws-shared-tab');
    const sharedSessionEl = document.getElementById('pws-shared-session');
    const privateMetaEl = document.getElementById('pws-private-meta');
    const captureDisclosureEl = document.getElementById('pws-capture-disclosure');
    const statusBanner = document.getElementById('pws-status-banner');
    const aiStateEl = document.getElementById('pws-ai-state');
    const sessionDetailEl = document.getElementById('pws-session-detail');
    const privacyBtn = document.querySelector<HTMLButtonElement>('#pws-privacy-btn');
    const shareSafeBtn = document.querySelector<HTMLButtonElement>('#pws-share-safe-btn');
    const recordingBtn = document.querySelector<HTMLButtonElement>('#pws-recording-btn');
    const collabBtn = document.querySelector<HTMLButtonElement>('#pws-collab-btn');
    const collabConsentRow = document.getElementById('pws-collab-consent-row');
    const collabConsentBox = document.querySelector<HTMLInputElement>('#pws-collab-consent');
    const collabPanel = document.getElementById('pws-collab-panel');
    const colAiEl = document.getElementById('pws-col-ai');
    const colBackendEl = document.getElementById('pws-col-backend');
    const colShareEl = document.getElementById('pws-col-share');
    const colAutoEl = document.getElementById('pws-col-auto');
    const colPrivacyEl = document.getElementById('pws-col-privacy');
    const colAiBtn = document.querySelector<HTMLButtonElement>('#pws-col-ai-btn');
    const colAutoBtn = document.querySelector<HTMLButtonElement>('#pws-col-auto-btn');
    const colEndBtn = document.querySelector<HTMLButtonElement>('#pws-col-end-btn');
    const colSettingsBtn = document.querySelector<HTMLButtonElement>('#pws-col-settings-btn');
    const sessionsList = document.getElementById('pws-sessions-list');
    const activityList = document.getElementById('pws-activity-list');
    const shareStreamBtn = document.querySelector<HTMLButtonElement>('#pws-share-stream-btn');
    const endRestoreBtn = document.querySelector<HTMLButtonElement>('#pws-end-restore-btn');
    const isolationList = document.getElementById('pws-isolation-list');
    const isolationBadge = document.getElementById('pws-isolation-badge');
    const interruptedList = document.getElementById('pws-interrupted-list');
    const clearTasksBtn = document.querySelector<HTMLButtonElement>('#pws-clear-tasks-btn');

    // Notes controls
    const noteTitle = document.querySelector<HTMLInputElement>('#pws-note-title');
    const noteTags = document.querySelector<HTMLInputElement>('#pws-note-tags');
    const noteBody = document.querySelector<HTMLTextAreaElement>('#pws-note-body');
    const noteCounter = document.getElementById('pws-note-counter');
    const noteSaveBtn = document.querySelector<HTMLButtonElement>('#pws-note-save-btn');
    const noteCancelBtn = document.querySelector<HTMLButtonElement>('#pws-note-cancel-btn');
    const noteSearch = document.querySelector<HTMLInputElement>('#pws-note-search');
    const notesList = document.getElementById('pws-notes-list');
    const noteExportBtn = document.querySelector<HTMLButtonElement>('#pws-note-export-btn');
    const noteWipeBtn = document.querySelector<HTMLButtonElement>('#pws-note-wipe-btn');
    const noteWipeConfirm = document.getElementById('pws-note-wipe-confirm');
    const noteWipeYes = document.querySelector<HTMLButtonElement>('#pws-note-wipe-yes');
    const noteWipeNo = document.querySelector<HTMLButtonElement>('#pws-note-wipe-no');

    // Config controls
    const backendUrlInput = document.querySelector<HTMLInputElement>('#pws-backend-url');
    const backendTokenInput = document.querySelector<HTMLInputElement>('#pws-backend-token');
    const codingLangSelect = document.querySelector<HTMLSelectElement>('#pws-coding-lang');
    const saveConfigBtn = document.querySelector<HTMLButtonElement>('#pws-save-config-btn');
    const testConnBtn = document.querySelector<HTMLButtonElement>('#pws-test-conn-btn');
    const configStatusEl = document.getElementById('pws-config-status');
    const agenticEnabledBox = document.querySelector<HTMLInputElement>('#pws-agentic-enabled');
    const agenticTokenInput = document.querySelector<HTMLInputElement>('#pws-agentic-token');
    const saveAgenticBtn = document.querySelector<HTMLButtonElement>('#pws-save-agentic-btn');
    const agenticStatusEl = document.getElementById('pws-agentic-status');

    // Privacy controls
    const shortcutInput = document.querySelector<HTMLInputElement>('#pws-shortcut-input');
    const shortcutRecordBtn = document.querySelector<HTMLButtonElement>('#pws-shortcut-record');
    const shortcutResetBtn = document.querySelector<HTMLButtonElement>('#pws-shortcut-reset');
    const clearTempBtn = document.querySelector<HTMLButtonElement>('#pws-clear-temp-btn');
    const openHistoryBtn = document.querySelector<HTMLButtonElement>('#pws-open-history-btn');
    const capsList = document.getElementById('pws-caps-list');
    const limitationNote = document.getElementById('pws-limitation-note');

    const privacyCheckMap: Array<[string, string]> = [
        ['#pws-close-sidebar', 'closeSidebarOnPrivacy'],
        ['#pws-close-aux-recording', 'closeAuxiliaryWindowsOnRecording'],
        ['#pws-clear-temp', 'clearTempDataOnPrivacy'],
        ['#pws-auto-pw', 'autoPauseOnPresentationStart'],
        ['#pws-redact-keys', 'redactApiKeys'],
        ['#pws-redact-passwords', 'redactPasswords'],
        ['#pws-redact-emails', 'redactEmails'],
        ['#pws-redact-phones', 'redactPhones'],
        ['#pws-redact-screen', 'redactSensitiveScreenRegions'],
    ];

    let snapshot: any = null;
    let editingNoteId: string | null = null;
    let recordingShortcut = false;
    let backendStatus: 'checking' | 'connected' | 'offline' | 'paused' = 'checking';
    const activeShareStreams = new Map<string, MediaStream>();

    function updateCollabBackendUi() {
        if (!colBackendEl) return;
        if (backendStatus === 'connected') { colBackendEl.textContent = 'CONNECTED'; colBackendEl.className = 'col-val ok'; }
        else if (backendStatus === 'offline') { colBackendEl.textContent = 'OFFLINE'; colBackendEl.className = 'col-val off'; }
        else if (backendStatus === 'paused') { colBackendEl.textContent = 'PAUSED'; colBackendEl.className = 'col-val warn'; }
        else { colBackendEl.textContent = 'CHECKING'; colBackendEl.className = 'col-val'; }
    }

    async function probeBackendHealth() {
        const ps = snapshot?.privacyState;
        const isCollab = privApi()?.isCollaborative ? privApi().isCollaborative(ps) : ps?.phase === 'COLLABORATIVE_ACTIVE';
        const isFullLock = privApi()?.isFullPrivacyLocked
            ? privApi().isFullPrivacyLocked(ps)
            : Boolean(ps?.phase && ps.phase !== 'NORMAL' && ps.phase !== 'COLLABORATIVE_ACTIVE');
        if (isFullLock && !isCollab) {
            backendStatus = 'paused';
            updateCollabBackendUi();
            return;
        }
        backendStatus = 'checking';
        updateCollabBackendUi();
        try {
            const res = await chrome.runtime.sendMessage({ action: 'privateWorkspace:testConnection' });
            backendStatus = res?.ok ? 'connected' : 'offline';
        } catch {
            backendStatus = 'offline';
        }
        updateCollabBackendUi();
    }

    function setBanner(text: string, isError = false) {
        if (!statusBanner) return;
        statusBanner.textContent = text;
        statusBanner.hidden = !text;
        statusBanner.dataset.error = String(isError);
    }

    async function sendBg(msg: AssistantMessage): Promise<any> {
        try {
            const res = await chrome.runtime.sendMessage(msg);
            if (!res?.ok && res?.error) setBanner(res.error, true);
            return res;
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Extension message failed.';
            setBanner(message, true);
            return { ok: false, error: message };
        }
    }

    function switchTab(tabId: string) {
        const tabs = [...document.querySelectorAll<HTMLButtonElement>('.pws-tab')];
        for (const tab of tabs) {
            const active = tab.id === tabId;
            tab.classList.toggle('active', active);
            tab.setAttribute('aria-selected', String(active));
            const panelId = tab.getAttribute('aria-controls');
            const panel = panelId ? document.getElementById(panelId) : null;
            if (panel) panel.hidden = !active;
        }
    }

    for (const tab of document.querySelectorAll<HTMLButtonElement>('.pws-tab')) {
        tab.addEventListener('click', () => switchTab(tab.id));
    }

    function applyThemeFromSettings(theme?: string) {
        if (theme === 'dark') document.body.dataset.tone = 'dark';
        else if (theme === 'auto' && typeof window.matchMedia === 'function') {
            document.body.dataset.tone = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
        } else {
            document.body.dataset.tone = 'light';
        }
    }

    function renderIsolation(report: any, privacyState: any) {
        const isCollab = privApi()?.isCollaborative
            ? privApi().isCollaborative(privacyState)
            : privacyState?.phase === 'COLLABORATIVE_ACTIVE';
        const isFullLock = privApi()?.isFullPrivacyLocked
            ? privApi().isFullPrivacyLocked(privacyState)
            : Boolean(privacyState?.phase && privacyState.phase !== 'NORMAL' && privacyState.phase !== 'COLLABORATIVE_ACTIVE');
        const paused = privApi()?.isPaused ? privApi().isPaused(privacyState) : Boolean(privacyState?.aiPaused || isFullLock);
        if (captureDisclosureEl) {
            captureDisclosureEl.textContent = report?.captureDisclosure || pwsApi()?.CAPTURE_DISCLOSURE || '';
        }
        if (isolationBadge) {
            isolationBadge.textContent = isCollab
                ? 'Collaborative · Protected'
                : (isFullLock ? 'Share-Safe Locked' : 'Isolated');
        }
        if (!isolationList) return;
        isolationList.replaceChildren();
        const items: Array<[boolean, string]> = [
            [Boolean(report?.notesIsolatedFromWebpageDom), 'Private Notes blocked from webpage DOM & content-script messages'],
            [Boolean(report?.notesExcludedFromAiPayloads), 'Private Notes excluded from outbound AI requests'],
            [Boolean(report?.credentialsExcludedFromWebpageDom), 'API tokens excluded from webpage DOM & content-script messages'],
            [Boolean(report?.sessionStateTrustedContextsOnly), 'Window session state restricted to trusted extension contexts'],
            [isCollab ? !paused : !report?.aiRequestsBlocked, isCollab
                ? (paused ? 'AI processing paused manually inside Collaborative Mode' : 'AI requests allowed in Collaborative Mode (visible disclosure ON)')
                : (report?.aiRequestsBlocked ? 'AI requests actively blocked (paused)' : 'AI requests permitted (Normal Mode)')],
            [isCollab ? privacyState?.automationEnabled !== false : !report?.pendingScreenshotsBlocked, isCollab
                ? (privacyState?.automationEnabled === false ? 'Browser automation disabled in Collaborative Mode' : 'Permitted browser automation enabled in Collaborative Mode')
                : (report?.pendingScreenshotsBlocked ? 'Screenshot captures actively blocked (paused)' : 'Screenshot captures permitted on user scan')],
            [false, 'OS/browser screen-capture exclusion is NOT claimed (standard window)'],
        ];
        for (const [ok, text] of items) {
            const li = document.createElement('li');
            const dot = document.createElement('span');
            dot.className = `pws-check-tag ${ok ? 'ok' : 'info'}`;
            dot.textContent = ok ? 'ON' : 'NOTE';
            const span = document.createElement('span');
            span.textContent = text;
            li.append(dot, span);
            isolationList.appendChild(li);
        }
    }

    function renderActivityLog(log: any[]) {
        if (!activityList) return;
        activityList.replaceChildren();
        const entries = Array.isArray(log) ? [...log].reverse().slice(0, 20) : [];
        if (!entries.length) {
            const empty = document.createElement('li');
            empty.className = 'pws-muted';
            empty.textContent = 'No mode transitions recorded yet.';
            activityList.appendChild(empty);
            return;
        }
        for (const entry of entries) {
            const li = document.createElement('li');
            const msg = document.createElement('span');
            msg.textContent = `${entry.event}: ${entry.detail}`;
            const time = document.createElement('span');
            time.className = 'pws-muted';
            time.textContent = new Date(entry.at || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            li.append(msg, time);
            activityList.appendChild(li);
        }
    }

    function renderSessions(sessions: any[]) {
        if (!sessionsList) return;
        sessionsList.replaceChildren();
        const list = Array.isArray(sessions) ? sessions : [];
        if (!list.length) {
            const empty = document.createElement('li');
            empty.className = 'pws-muted';
            empty.textContent = 'No linked browser sharing session (manual Collaborative Mode active).';
            sessionsList.appendChild(empty);
            return;
        }
        for (const s of list) {
            const li = document.createElement('li');
            const label = document.createElement('span');
            label.textContent = `${s.label || s.source || 'Screen share'} · started ${new Date(s.startedAt || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
            const rmBtn = document.createElement('button');
            rmBtn.type = 'button';
            rmBtn.className = 'pws-btn-sm';
            rmBtn.textContent = 'Detach';
            rmBtn.addEventListener('click', async () => {
                const stream = activeShareStreams.get(s.id);
                if (stream) {
                    for (const track of stream.getTracks()) track.stop();
                    activeShareStreams.delete(s.id);
                }
                const res = await sendBg({ action: 'collaborative:removeSession', sessionId: s.id, shareSessionSource: s.source });
                if (res?.ok) await loadSnapshot();
            });
            li.append(label, rmBtn);
            sessionsList.appendChild(li);
        }
    }

    function renderInterruptedTasks(tasks: any[], paused: boolean) {
        if (!interruptedList) return;
        interruptedList.replaceChildren();
        const list = Array.isArray(tasks) ? tasks : [];
        if (!list.length) {
            const empty = document.createElement('li');
            empty.className = 'pws-muted';
            empty.textContent = 'No interrupted tasks recorded.';
            interruptedList.appendChild(empty);
            return;
        }
        for (const task of list) {
            const li = document.createElement('li');
            li.className = 'pws-task-row';
            const top = document.createElement('div');
            top.className = 'pws-task-top';
            const title = document.createElement('strong');
            title.textContent = task.label || `Interrupted ${task.kind}`;
            const status = document.createElement('span');
            status.className = `pws-state-chip ${task.status}`;
            status.textContent = task.status;
            top.append(title, status);
            const meta = document.createElement('small');
            meta.className = 'pws-muted';
            const when = task.createdAt ? new Date(task.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
            meta.textContent = [task.kind, task.path, task.origin, when].filter(Boolean).join(' · ');
            const actions = document.createElement('div');
            actions.className = 'pws-inline-actions';
            if (task.status === 'interrupted') {
                const recoverBtn = document.createElement('button');
                recoverBtn.type = 'button';
                recoverBtn.className = 'pws-btn-sm';
                recoverBtn.textContent = 'Recover tab';
                recoverBtn.disabled = paused;
                recoverBtn.title = paused ? 'Restore Normal Mode before recovering tasks.' : 'Focus the original tab and mark this task recovered (no duplicate auto-send).';
                recoverBtn.addEventListener('click', async () => {
                    recoverBtn.disabled = true;
                    const res = await sendBg({ action: 'privateWorkspace:recoverTask', taskId: task.id });
                    if (res?.ok) {
                        setBanner(res.message || 'Task marked recovered. No duplicate AI request was sent.');
                        await loadSnapshot();
                    }
                });
                const dismissBtn = document.createElement('button');
                dismissBtn.type = 'button';
                dismissBtn.className = 'pws-btn-sm';
                dismissBtn.textContent = 'Dismiss';
                dismissBtn.addEventListener('click', async () => {
                    const res = await sendBg({ action: 'privateWorkspace:dismissTask', taskId: task.id });
                    if (res?.ok) await loadSnapshot();
                });
                actions.append(recoverBtn, dismissBtn);
            }
            li.append(top, meta, actions);
            interruptedList.appendChild(li);
        }
    }

    function renderNotes(notes: any[]) {
        if (!notesList) return;
        const api = pwsApi();
        const query = noteSearch?.value || '';
        const filtered = api?.filterNotes ? api.filterNotes(notes, query) : (Array.isArray(notes) ? notes : []);
        notesList.replaceChildren();
        if (!filtered.length) {
            const empty = document.createElement('li');
            empty.className = 'pws-muted';
            empty.textContent = query ? 'No private notes match your search.' : 'No private notes saved yet.';
            notesList.appendChild(empty);
            return;
        }
        for (const note of filtered) {
            const li = document.createElement('li');
            li.className = 'pws-note-item';
            const head = document.createElement('div');
            head.className = 'pws-note-head';
            const title = document.createElement('strong');
            title.textContent = note.title || 'Untitled note';
            const when = document.createElement('small');
            when.className = 'pws-muted';
            when.textContent = new Date(note.updatedAt || note.createdAt || Date.now()).toLocaleString();
            head.append(title, when);
            const body = document.createElement('pre');
            body.className = 'pws-note-body-preview';
            body.textContent = note.body || '';
            const foot = document.createElement('div');
            foot.className = 'pws-note-foot';
            const tagsWrap = document.createElement('span');
            tagsWrap.className = 'pws-muted';
            tagsWrap.textContent = Array.isArray(note.tags) && note.tags.length ? note.tags.map((t: string) => `#${t}`).join(' ') : '';
            const actions = document.createElement('div');
            actions.className = 'pws-inline-actions';
            const editBtn = document.createElement('button');
            editBtn.type = 'button';
            editBtn.className = 'pws-btn-sm';
            editBtn.textContent = 'Edit';
            editBtn.addEventListener('click', () => {
                editingNoteId = note.id;
                if (noteTitle) noteTitle.value = note.title || '';
                if (noteTags) noteTags.value = Array.isArray(note.tags) ? note.tags.join(', ') : '';
                if (noteBody) {
                    noteBody.value = note.body || '';
                    if (noteCounter) noteCounter.textContent = `${noteBody.value.length} / 16000`;
                }
                if (noteCancelBtn) noteCancelBtn.hidden = false;
                if (noteSaveBtn) noteSaveBtn.textContent = 'Update note';
                noteTitle?.focus();
            });
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'pws-btn-sm';
            delBtn.textContent = 'Delete';
            delBtn.addEventListener('click', async () => {
                const res = await sendBg({ action: 'privateWorkspace:deleteNote', noteId: note.id });
                if (res?.ok) {
                    if (editingNoteId === note.id) resetNoteEditor();
                    setBanner('Private note deleted.');
                    await loadSnapshot();
                }
            });
            actions.append(editBtn, delBtn);
            foot.append(tagsWrap, actions);
            li.append(head, body, foot);
            notesList.appendChild(li);
        }
    }

    function resetNoteEditor() {
        editingNoteId = null;
        if (noteTitle) noteTitle.value = '';
        if (noteTags) noteTags.value = '';
        if (noteBody) noteBody.value = '';
        if (noteCounter) noteCounter.textContent = '0 / 16000';
        if (noteCancelBtn) noteCancelBtn.hidden = true;
        if (noteSaveBtn) noteSaveBtn.textContent = 'Save private note';
    }

    function renderSnapshot(data: any) {
        snapshot = data;
        const privacyState = data?.privacyState || privApi()?.defaultState?.();
        const privacySettings = data?.privacySettings || privApi()?.defaultSettings?.();
        const isCollab = privApi()?.isCollaborative ? privApi().isCollaborative(privacyState) : privacyState?.phase === 'COLLABORATIVE_ACTIVE';
        const isFullLock = privApi()?.isFullPrivacyLocked
            ? privApi().isFullPrivacyLocked(privacyState)
            : Boolean(privacyState?.phase && privacyState.phase !== 'NORMAL' && privacyState.phase !== 'COLLABORATIVE_ACTIVE');
        const isRecording = privApi()?.isRecordingPrivacy
            ? privApi().isRecordingPrivacy(privacyState)
            : (isFullLock && Boolean(privacyState?.recordingPrivacyActive || privacyState?.mode === 'recording'));
        const paused = privApi()?.isPaused ? privApi().isPaused(privacyState) : Boolean(privacyState?.aiPaused || isFullLock);
        const isShareSafe = isFullLock && !isRecording && (privacyState?.shareSafeActive || privacyState?.mode === 'share-safe');
        const modeClass = isCollab ? 'collaborative' : (isRecording ? 'recording' : (!isFullLock ? 'normal' : (isShareSafe ? 'share-safe' : 'privacy')));
        const sessions: any[] = Array.isArray(privacyState?.activeSessions) ? privacyState.activeSessions : [];
        const autoEnabled = privacyState?.automationEnabled !== false;
        applyThemeFromSettings(data?.theme);

        if (modeBadge) {
            modeBadge.className = `privacy-badge ${modeClass}`;
            modeBadge.textContent = privApi()?.formatPrivacyStatusLabel
                ? privApi().formatPrivacyStatusLabel(privacyState)
                : (isCollab ? 'Collaborative Mode' : (!isFullLock ? 'Normal Mode' : (isShareSafe ? 'Share-Safe Mode' : 'Privacy Mode')));
        }
        if (aiStateEl) {
            aiStateEl.textContent = isCollab
                ? (paused ? 'AI Paused (Collab)' : 'AI RUNNING')
                : (paused ? 'AI Paused' : 'AI Ready');
            aiStateEl.className = `pws-state-chip ${modeClass}`;
        }
        if (sharedTabEl) {
            const tab = data?.activeSharedTab;
            sharedTabEl.textContent = tab?.origin ? `${tab.title || tab.origin} (${tab.origin})` : 'No active shared web tab';
        }
        if (sharedSessionEl) {
            sharedSessionEl.textContent = isCollab
                ? (sessions.length > 0
                    ? `${sessions.length} collaborative share session(s) · Disclosure visible`
                    : 'Manual Collaborative Mode · Disclosure visible')
                : privacyState?.shareSessionActive
                    ? `Active session: ${privacyState.shareSessionSource === 'presentation-workspace' ? 'Presentation Workspace' : 'Browser screen share'}`
                    : privacyState?.awaitingRestoreAfterShare
                        ? 'Sharing ended · Waiting for restore'
                        : 'No active browser sharing session';
        }
        if (privateMetaEl) {
            const count = Array.isArray(data?.notes) ? data.notes.length : 0;
            privateMetaEl.textContent = `${count} private note${count === 1 ? '' : 's'} · API config isolated locally`;
        }
        if (sessionDetailEl) {
            sessionDetailEl.textContent = isCollab
                ? 'Collaborative Mode keeps AI processing and permitted automation available while displaying an active disclosure banner and redacting credentials.'
                : (paused
                    ? (privacyState?.interruptedTaskSummary || 'AI requests, screenshots, and automation are paused.')
                    : 'No supported screen-sharing session is active. External apps (Teams, Zoom, Meet, OBS, OS recorders) require manual Privacy or Collaborative Mode activation.');
        }
        if (privacyBtn) privacyBtn.classList.toggle('active', isFullLock && !isShareSafe);
        if (shareSafeBtn) shareSafeBtn.classList.toggle('active', isShareSafe);
        if (collabBtn) {
            collabBtn.classList.toggle('active', isCollab);
            collabBtn.textContent = isCollab ? 'Collaborative Active' : 'Collaborative Mode';
        }
        if (collabConsentRow) collabConsentRow.hidden = isCollab;
        if (collabConsentBox && privacyState?.userConsentAccepted && !isCollab) collabConsentBox.checked = true;
        if (collabPanel) collabPanel.hidden = !isCollab;
        if (isCollab) {
            if (colAiEl) { colAiEl.textContent = paused ? 'PAUSED' : 'RUNNING'; colAiEl.className = `col-val ${paused ? 'warn' : 'ok'}`; }
            if (colShareEl) {
                colShareEl.textContent = sessions.length > 0 ? `ACTIVE (${sessions.length})` : (privacyState?.shareSessionActive ? 'ACTIVE' : 'MANUAL');
                colShareEl.className = `col-val ${(sessions.length > 0 || privacyState?.shareSessionActive) ? 'ok' : ''}`;
            }
            if (colAutoEl) { colAutoEl.textContent = autoEnabled ? 'ENABLED' : 'DISABLED'; colAutoEl.className = `col-val ${autoEnabled ? 'ok' : 'warn'}`; }
            if (colPrivacyEl) { colPrivacyEl.textContent = privacyState?.privacyProtectionActive !== false ? 'ACTIVE' : 'OFF'; colPrivacyEl.className = 'col-val ok'; }
            if (colAiBtn) colAiBtn.textContent = paused ? 'Resume AI Processing' : 'Pause AI Processing';
            if (colAutoBtn) colAutoBtn.textContent = autoEnabled ? 'Stop Automation' : 'Enable Automation';
            updateCollabBackendUi();
            renderSessions(sessions);
        }
        if (endRestoreBtn) {
            endRestoreBtn.hidden = isCollab || (!isFullLock && activeShareStreams.size === 0);
            endRestoreBtn.textContent = activeShareStreams.size > 0 ? 'End Sharing & Restore' : 'Restore Assistant & Resume';
        }
        if (shareStreamBtn) {
            shareStreamBtn.textContent = activeShareStreams.size > 0
                ? `Stop Browser Share (${activeShareStreams.size})`
                : (isCollab ? 'Add Browser Share' : 'Share Window / Tab');
        }

        renderIsolation(data?.isolation, privacyState);
        renderActivityLog(privacyState?.activityLog || []);
        renderInterruptedTasks(data?.interruptedTasks || [], isFullLock);
        renderNotes(data?.notes || []);

        const cfg = data?.config || {};
        if (backendUrlInput && document.activeElement !== backendUrlInput) backendUrlInput.value = cfg.backendUrl || '';
        if (backendTokenInput && document.activeElement !== backendTokenInput) backendTokenInput.value = cfg.backendToken || '';
        if (codingLangSelect && document.activeElement !== codingLangSelect) codingLangSelect.value = cfg.preferredCodingLanguage || 'cpp';
        if (agenticEnabledBox) agenticEnabledBox.checked = Boolean(cfg.agenticEnabled);
        if (agenticTokenInput && document.activeElement !== agenticTokenInput) agenticTokenInput.value = cfg.agenticToken || '';

        if (shortcutInput && !recordingShortcut && document.activeElement !== shortcutInput) {
            shortcutInput.value = privacySettings?.shortcut || 'Alt+Shift+P';
        }
        for (const [selector, field] of privacyCheckMap) {
            const box = document.querySelector<HTMLInputElement>(selector);
            if (box) box.checked = Boolean(privacySettings?.[field]);
        }

        const caps = data?.capabilities || privApi()?.getShareCapabilities?.();
        if (capsList && caps?.items) {
            capsList.replaceChildren();
            for (const item of caps.items) {
                const li = document.createElement('li');
                const tag = document.createElement('span');
                tag.className = `pws-check-tag ${item.supported ? 'ok' : 'info'}`;
                tag.textContent = item.supported ? 'AUTO' : 'MANUAL';
                const txt = document.createElement('span');
                txt.textContent = `${item.label} — ${item.detail}`;
                li.append(tag, txt);
                capsList.appendChild(li);
            }
        }
        if (limitationNote && caps?.limitationNotice) limitationNote.textContent = caps.limitationNotice;
    }

    async function loadSnapshot() {
        const res = await sendBg({ action: 'privateWorkspace:getState' });
        if (res?.ok) {
            renderSnapshot(res);
            if (privApi()?.isCollaborative?.(res.privacyState)) void probeBackendHealth();
        }
    }

    async function stopActiveStreamsIfAny(isCollab: boolean) {
        for (const [id, stream] of activeShareStreams.entries()) {
            for (const track of stream.getTracks()) track.stop();
            activeShareStreams.delete(id);
            await sendBg({
                action: isCollab ? 'collaborative:removeSession' : 'privacy:shareSessionEnded',
                shareSessionSource: 'media-stream',
                sessionId: id,
            });
        }
    }

    refreshBtn?.addEventListener('click', () => { void loadSnapshot(); });
    privacyBtn?.addEventListener('click', async () => {
        const res = await sendBg({ action: 'privacy:activate', mode: 'privacy', reason: 'Activated from Private Workspace' });
        if (res?.ok) {
            setBanner('Privacy Mode active. AI paused, floating panel closed, temporary data cleared.');
            await loadSnapshot();
        }
    });
    shareSafeBtn?.addEventListener('click', async () => {
        const res = await sendBg({ action: 'privacy:activate', mode: 'share-safe', reason: 'Activated Share-Safe from Private Workspace' });
        if (res?.ok) {
            setBanner('Share-Safe Mode active. Ready for sharing.');
            await loadSnapshot();
        }
    });
    recordingBtn?.addEventListener('click', async () => {
        const res = await sendBg({ action: 'recording:start', reason: 'Started Recording Privacy Mode from Private Workspace', shareSessionSource: 'manual' });
        if (res?.ok) {
            setBanner('Recording Privacy Mode active. AI paused, floating panel closed, temporary data cleared.');
            await loadSnapshot();
        }
    });
    collabBtn?.addEventListener('click', async () => {
        if (privApi()?.isCollaborative?.(snapshot?.privacyState)) {
            setBanner('Collaborative Mode is already active. Use End Collaborative Session to return to Normal Mode.');
            return;
        }
        if (!collabConsentBox?.checked) {
            collabConsentBox?.focus();
            setBanner('Check the consent box first to activate Collaborative Mode with visible AI disclosure.', true);
            return;
        }
        const res = await sendBg({
            action: 'collaborative:activate',
            consentAccepted: true,
            reason: 'Activated Collaborative Mode from Private Workspace',
        });
        if (res?.ok) {
            setBanner('Collaborative Mode active. AI processing continues with visible disclosure and credential protection.');
            await loadSnapshot();
        }
    });
    colAiBtn?.addEventListener('click', async () => {
        const paused = privApi()?.isPaused ? privApi().isPaused(snapshot?.privacyState) : Boolean(snapshot?.privacyState?.aiPaused);
        const res = await sendBg({ action: paused ? 'collaborative:resumeAi' : 'collaborative:pauseAi' });
        if (res?.ok) {
            setBanner(paused ? 'AI processing resumed in Collaborative Mode.' : 'AI processing paused while backend remains connected.');
            await loadSnapshot();
        }
    });
    colAutoBtn?.addEventListener('click', async () => {
        const nextEnabled = snapshot?.privacyState?.automationEnabled === false;
        const res = await sendBg({ action: 'collaborative:setAutomation', enabled: nextEnabled });
        if (res?.ok) {
            setBanner(nextEnabled ? 'Automation enabled in Collaborative Mode.' : 'Automation disabled. AI text analysis remains available.');
            await loadSnapshot();
        }
    });
    colEndBtn?.addEventListener('click', async () => {
        await stopActiveStreamsIfAny(true);
        const res = await sendBg({ action: 'collaborative:end', authorized: true });
        if (res?.ok) {
            setBanner('Collaborative session ended cleanly. Returned to Normal Mode.');
            await loadSnapshot();
        }
    });
    colSettingsBtn?.addEventListener('click', () => {
        switchTab('pws-tab-privacy');
    });
    shareStreamBtn?.addEventListener('click', async () => {
        const isCollab = Boolean(privApi()?.isCollaborative?.(snapshot?.privacyState));
        if (activeShareStreams.size > 0) {
            await stopActiveStreamsIfAny(isCollab);
            setBanner(isCollab
                ? 'Browser sharing stopped. Collaborative Mode stays active.'
                : 'Browser sharing ended. Assistant remains locked until you click Restore.');
            await loadSnapshot();
            return;
        }
        if (!navigator.mediaDevices?.getDisplayMedia) {
            setBanner('getDisplayMedia is unavailable here. Use manual mode controls instead.', true);
            return;
        }
        try {
            const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
            const sessionId = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `share_${Date.now()}`;
            activeShareStreams.set(sessionId, stream);
            stream.getVideoTracks()[0]?.addEventListener('ended', async () => {
                activeShareStreams.delete(sessionId);
                const stillCollab = Boolean(privApi()?.isCollaborative?.(snapshot?.privacyState));
                await sendBg({
                    action: stillCollab ? 'collaborative:removeSession' : 'privacy:shareSessionEnded',
                    shareSessionSource: 'media-stream',
                    sessionId,
                });
                setBanner(stillCollab
                    ? 'Screen sharing ended. Collaborative Mode remains active.'
                    : 'Screen sharing ended. Click Restore Assistant & Resume when ready.');
                await loadSnapshot();
            }, { once: true });
            await sendBg({
                action: 'privacy:shareSessionStarted',
                mode: isCollab ? 'collaborative' : 'share-safe',
                consentAccepted: isCollab ? true : undefined,
                shareSessionSource: 'media-stream',
                sessionId,
                label: 'Browser screen share',
                reason: isCollab
                    ? 'Collaborative screen-sharing session started from Private Workspace'
                    : 'Browser screen-sharing session started from Private Workspace',
            });
            setBanner(isCollab
                ? 'Screen sharing linked to Collaborative Mode. AI stays active with visible disclosure.'
                : 'Screen sharing linked. Share-Safe Mode stays locked until you restore.');
            await loadSnapshot();
        } catch (err) {
            const msg = err instanceof Error ? err.message : 'Screen share cancelled.';
            setBanner(/cancel|denied|dismiss/i.test(msg) ? 'Screen share cancelled. No changes made.' : msg, false);
        }
    });
    endRestoreBtn?.addEventListener('click', async () => {
        await stopActiveStreamsIfAny(false);
        const res = await sendBg({ action: 'privacy:restore', authorized: true });
        if (res?.ok) {
            setBanner('Assistant restored and settings intact. Review interrupted tasks below — nothing restarts automatically.');
            await loadSnapshot();
        }
    });
    clearTasksBtn?.addEventListener('click', async () => {
        const res = await sendBg({ action: 'privateWorkspace:clearInterruptedTasks' });
        if (res?.ok) {
            setBanner('Interrupted task ledger cleared.');
            await loadSnapshot();
        }
    });

    // Notes handlers
    noteBody?.addEventListener('input', () => {
        if (noteCounter) noteCounter.textContent = `${noteBody.value.length} / 16000`;
    });
    noteCancelBtn?.addEventListener('click', resetNoteEditor);
    noteSaveBtn?.addEventListener('click', async () => {
        const tags = (noteTags?.value || '').split(',').map(t => t.trim()).filter(Boolean);
        const res = await sendBg({
            action: 'privateWorkspace:saveNote',
            note: {
                id: editingNoteId || undefined,
                title: noteTitle?.value || '',
                body: noteBody?.value || '',
                tags,
            },
        });
        if (res?.ok) {
            const wasEdit = Boolean(editingNoteId);
            resetNoteEditor();
            setBanner(wasEdit ? 'Private note updated.' : 'Private note saved locally.');
            await loadSnapshot();
        }
    });
    noteSearch?.addEventListener('input', () => {
        renderNotes(snapshot?.notes || []);
    });
    noteExportBtn?.addEventListener('click', async () => {
        const res = await sendBg({ action: 'privateWorkspace:exportNotes' });
        if (res?.ok && typeof res.exportJson === 'string') {
            const blob = new Blob([res.exportJson], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'browser-assistant-private-notes.json';
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            setBanner('Exported Private Notes JSON.');
        }
    });
    noteWipeBtn?.addEventListener('click', () => { if (noteWipeConfirm) noteWipeConfirm.hidden = false; });
    noteWipeNo?.addEventListener('click', () => { if (noteWipeConfirm) noteWipeConfirm.hidden = true; });
    noteWipeYes?.addEventListener('click', async () => {
        if (noteWipeConfirm) noteWipeConfirm.hidden = true;
        const res = await sendBg({ action: 'privateWorkspace:clearNotes' });
        if (res?.ok) {
            resetNoteEditor();
            setBanner('All Private Workspace notes deleted.');
            await loadSnapshot();
        }
    });

    // Config handlers
    saveConfigBtn?.addEventListener('click', async () => {
        const res = await sendBg({
            action: 'privateWorkspace:saveConfig',
            config: {
                backendUrl: backendUrlInput?.value.trim() || '',
                backendToken: backendTokenInput?.value.trim() || '',
                preferredCodingLanguage: codingLangSelect?.value || 'cpp',
            },
        });
        if (configStatusEl) configStatusEl.textContent = res?.ok ? 'Configuration saved in Private Workspace.' : (res?.error || 'Failed to save configuration.');
        if (res?.ok) await loadSnapshot();
    });
    testConnBtn?.addEventListener('click', async () => {
        if (configStatusEl) configStatusEl.textContent = 'Testing backend connection…';
        const res = await sendBg({ action: 'privateWorkspace:testConnection' });
        if (configStatusEl) {
            configStatusEl.textContent = res?.ok
                ? `Online · v${res.version || 'unknown'} (Groq ${res.groqConfigured ? '✓' : '—'} · Gemini ${res.geminiConfigured ? '✓' : '—'})`
                : (res?.error || 'Connection unavailable.');
        }
    });
    saveAgenticBtn?.addEventListener('click', async () => {
        const res = await sendBg({
            action: 'privateWorkspace:saveConfig',
            config: {
                agenticEnabled: Boolean(agenticEnabledBox?.checked),
                agenticToken: agenticTokenInput?.value.trim() || '',
            },
        });
        if (agenticStatusEl) agenticStatusEl.textContent = res?.ok ? 'Agentic settings saved.' : (res?.error || 'Failed to save Agentic settings.');
        if (res?.ok) await loadSnapshot();
    });

    // Privacy settings handlers
    async function saveShortcut(raw: string) {
        const parsed = privApi()?.parseShortcut?.(raw);
        if (!parsed) {
            setBanner('Use a non-reserved modifier + key combination (e.g. Alt+Shift+P).', true);
            return;
        }
        const res = await sendBg({ action: 'privacy:updateSettings', settings: { shortcut: parsed.canonical } });
        if (res?.ok) {
            setBanner(`Shortcut saved: ${parsed.canonical}`);
            await loadSnapshot();
        }
    }
    shortcutRecordBtn?.addEventListener('click', () => {
        recordingShortcut = !recordingShortcut;
        shortcutRecordBtn.textContent = recordingShortcut ? 'Press keys…' : 'Record';
        if (recordingShortcut && shortcutInput) { shortcutInput.value = ''; shortcutInput.focus(); }
    });
    shortcutInput?.addEventListener('keydown', event => {
        if (!recordingShortcut) {
            if (event.key === 'Enter') { event.preventDefault(); void saveShortcut(shortcutInput.value); }
            return;
        }
        if (event.key === 'Escape') {
            recordingShortcut = false;
            if (shortcutRecordBtn) shortcutRecordBtn.textContent = 'Record';
            shortcutInput.value = snapshot?.privacySettings?.shortcut || 'Alt+Shift+P';
            return;
        }
        event.preventDefault();
        const formatted = privApi()?.formatShortcutFromEvent?.(event);
        if (!formatted) return;
        recordingShortcut = false;
        if (shortcutRecordBtn) shortcutRecordBtn.textContent = 'Record';
        shortcutInput.value = formatted;
        void saveShortcut(formatted);
    });
    shortcutInput?.addEventListener('change', () => { if (!recordingShortcut) void saveShortcut(shortcutInput.value); });
    shortcutResetBtn?.addEventListener('click', () => {
        recordingShortcut = false;
        if (shortcutRecordBtn) shortcutRecordBtn.textContent = 'Record';
        void saveShortcut('Alt+Shift+P');
    });
    for (const [selector, field] of privacyCheckMap) {
        document.querySelector<HTMLInputElement>(selector)?.addEventListener('change', event => {
            const target = event.currentTarget as HTMLInputElement;
            void sendBg({ action: 'privacy:updateSettings', settings: { [field]: target.checked } }).then(() => loadSnapshot());
        });
    }
    clearTempBtn?.addEventListener('click', async () => {
        const res = await sendBg({ action: 'privacy:clearSensitiveData', scope: 'temp' });
        if (res?.ok) {
            setBanner('Temporary sensitive screenshots and cache cleared. Notes & preferences preserved.');
            await loadSnapshot();
        }
    });
    openHistoryBtn?.addEventListener('click', () => { void sendBg({ action: 'history:open' }); });

    chrome.storage?.local?.onChanged?.addListener?.(changes => {
        const pws = pwsApi();
        const priv = privApi();
        const watched = [
            priv?.STATE_KEY || 'assistantPrivacyState',
            priv?.SETTINGS_KEY || 'assistantPrivacySettings',
            pws?.PRIVATE_NOTES_KEY || 'assistantPrivateNotes',
            pws?.INTERRUPTED_TASKS_KEY || 'assistantInterruptedTasks',
            'assistantBackendUrl',
            'assistantPreferredCodingLanguage',
            'assistantAgenticEnabled',
            'assistantPresentationWorkspaceSettings',
        ];
        if (watched.some(k => Object.hasOwn(changes, k))) {
            void loadSnapshot();
        }
    });
    chrome.runtime?.onMessage?.addListener?.(msg => {
        if (msg?.action === 'privacy:stateChanged') void loadSnapshot();
    });

    void loadSnapshot();
})();
