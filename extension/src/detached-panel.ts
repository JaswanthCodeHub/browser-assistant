/* Render only the assistant's supported controls from the selected tab. */
(() => {
    const shell = document.getElementById('assistant-root');
    const status = document.getElementById('detached-status');
    const countdown = document.getElementById('detached-countdown');
    const returnButton = document.getElementById('detached-return');
    const pwBar = document.getElementById('pw-detached-bar');
    const pwBadge = document.getElementById('pw-detached-badge');
    const pwNotice = document.getElementById('pw-detached-notice');
    const pwThemeBtn = document.querySelector<HTMLButtonElement>('#pw-detached-theme');
    const pwFitBtn = document.querySelector<HTMLButtonElement>('#pw-detached-fit');
    const pwStopBtn = document.querySelector<HTMLButtonElement>('#pw-detached-stop');
    const tags = new Set(['DIV','SPAN','P','SMALL','STRONG','DL','DT','DD','H3','H4','SECTION','BUTTON','SVG','PATH',
        'PRE','CODE','DETAILS','SUMMARY','KBD','INPUT','TEXTAREA','LABEL','SELECT','OPTION','BR','UL','LI']);
    const attributes = new Set(['id','class','type','role','title','tabindex','disabled','hidden','open','selected',
        'placeholder','rows','maxlength','spellcheck','for','value','viewBox','d','data-panel-control','data-state','data-info','data-countdown']);
    let token = '';
    let lastHtml: string;
    let requesting = false;
    let privacyPaused = false;
    let currentPrivacyState: any = null;
    let currentPrivacyShortcut = 'Alt+Shift+P';
    const dirtyControls = new Map<string, number>();
    const copiedControls = new Map<string, number>();

    function safePanelNode(node: Node): Node | null {
        if (node.nodeType === Node.TEXT_NODE) return document.createTextNode(node.textContent || '');
        if (!(node instanceof Element) || !tags.has(node.tagName.toUpperCase())) return null;
        const tag = node.tagName.toLowerCase();
        const element = tag === 'svg' || tag === 'path'
            ? document.createElementNS('http://www.w3.org/2000/svg', tag)
            : document.createElement(tag);
        for (const attr of node.attributes) {
            if (attributes.has(attr.name) || /^aria-[a-z-]+$/.test(attr.name)) element.setAttribute(attr.name, attr.value);
        }
        for (const child of node.childNodes) {
            const copy = safePanelNode(child);
            if (copy) element.appendChild(copy);
        }
        return element;
    }

    function controlKey(node: Element): string {
        return node.getAttribute('data-panel-control') || node.id || '';
    }

    function sameNodeIdentity(a: Node, b: Node): boolean {
        if (a.nodeType !== b.nodeType) return false;
        if (a.nodeType === Node.TEXT_NODE) return true;
        if (!(a instanceof Element) || !(b instanceof Element)) return false;
        return a.tagName === b.tagName && (a.id || '') === (b.id || '') && controlKey(a) === controlKey(b);
    }

    function syncAttributes(existing: Element, next: Element, preserveCopyFeedback: boolean, preserveValueAttr: boolean) {
        for (const attr of [...existing.attributes]) {
            if (preserveCopyFeedback && (attr.name === 'class' || attr.name === 'title')) continue;
            if (preserveValueAttr && attr.name === 'value') continue;
            if (!next.hasAttribute(attr.name)) existing.removeAttribute(attr.name);
        }
        for (const attr of next.attributes) {
            if (preserveCopyFeedback && (attr.name === 'class' || attr.name === 'title')) continue;
            if (preserveValueAttr && attr.name === 'value') continue;
            if (existing.getAttribute(attr.name) !== attr.value) existing.setAttribute(attr.name, attr.value);
        }
    }

    function selectOptionsSignature(select: HTMLSelectElement): string {
        return [...select.options].map(option => `${option.value}\0${option.textContent || ''}`).join('\n');
    }

    function reconcileElement(existing: Element, next: Element) {
        const key = controlKey(existing);
        const now = Date.now();
        const isFocused = document.activeElement === existing;
        const isDirty = Boolean(key && (dirtyControls.get(key) ?? 0) > now);
        const preserveCopyFeedback = (existing.classList.contains('assistant-copy-btn') || existing.classList.contains('assistant-commands-copy-btn')) && Boolean(key && (copiedControls.get(key) ?? 0) > now);
        const isTextControl = existing instanceof HTMLInputElement || existing instanceof HTMLTextAreaElement;
        const preserveFormState = (isTextControl || existing instanceof HTMLSelectElement) && (isFocused || isDirty);

        syncAttributes(existing, next, preserveCopyFeedback, isTextControl && preserveFormState);

        if (existing instanceof HTMLInputElement && next instanceof HTMLInputElement) {
            if (!preserveFormState) {
                const nextValue = next.getAttribute('value') || '';
                if (existing.value !== nextValue) existing.value = nextValue;
            }
            return;
        }
        if (existing instanceof HTMLTextAreaElement && next instanceof HTMLTextAreaElement) {
            if (!preserveFormState) {
                const nextValue = next.textContent || '';
                if (existing.value !== nextValue) existing.value = nextValue;
            }
            return;
        }
        if (existing instanceof HTMLSelectElement && next instanceof HTMLSelectElement) {
            if (selectOptionsSignature(existing) !== selectOptionsSignature(next)) {
                reconcileChildren(existing, next);
            }
            if (!preserveFormState) {
                const selectedOption = [...next.options].find(option => option.hasAttribute('selected')) || next.options[0];
                const nextValue = selectedOption ? selectedOption.value : '';
                if (existing.value !== nextValue) existing.value = nextValue;
            }
            return;
        }
        if (existing instanceof HTMLDetailsElement && next instanceof HTMLDetailsElement) {
            existing.open = next.hasAttribute('open');
        }
        if (preserveCopyFeedback) return;
        reconcileChildren(existing, next);
    }

    function reconcileChildren(target: Element | DocumentFragment, source: Element | DocumentFragment) {
        const oldNodes = [...target.childNodes];
        const newNodes = [...source.childNodes];
        const shared = Math.min(oldNodes.length, newNodes.length);
        for (let i = 0; i < shared; i++) {
            const existing = oldNodes[i];
            const next = newNodes[i];
            if (!sameNodeIdentity(existing, next)) {
                target.replaceChild(next, existing);
            } else if (existing.nodeType === Node.TEXT_NODE) {
                if (existing.textContent !== next.textContent) existing.textContent = next.textContent;
            } else if (existing instanceof Element && next instanceof Element) {
                reconcileElement(existing, next);
            }
        }
        for (let i = shared; i < newNodes.length; i++) {
            target.appendChild(newNodes[i]);
        }
        for (let i = oldNodes.length - 1; i >= shared; i--) {
            target.removeChild(oldNodes[i]);
        }
    }

    function updatePanel(html: string) {
        if (html === lastHtml) return;
        const active = document.activeElement;
        const activeId = active && shell.contains(active) ? controlKey(active) : '';
        const activeMode = active?.matches('[role="tab"]') ? active.id : '';
        const caret = active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement
            ? [active.selectionStart, active.selectionEnd] as const : null;
        const scrolls = ['.assistant-body', '.assistant-qa-panel'].map(selector =>
            [selector, shell.querySelector(selector)?.scrollTop ?? 0] as const);
        const source = document.createElement('template');
        source.innerHTML = html;
        const content = document.createDocumentFragment();
        for (const child of source.content.childNodes) {
            const copy = safePanelNode(child);
            if (copy) content.appendChild(copy);
        }
        reconcileChildren(shell, content);
        for (const [selector, scrollTop] of scrolls) {
            const region = shell.querySelector(selector);
            if (region && region.scrollTop !== scrollTop) region.scrollTop = scrollTop;
        }
        if (activeId && (!document.activeElement || !shell.contains(document.activeElement))) {
            const replacement = shell.querySelector<HTMLElement>('[data-panel-control="' + CSS.escape(activeId) + '"]')
                ?? (activeMode ? shell.querySelector<HTMLElement>('#' + CSS.escape(activeMode)) : null);
            replacement?.focus({preventScroll: true});
            if (caret && (replacement instanceof HTMLTextAreaElement || replacement instanceof HTMLInputElement)) {
                replacement.value = (active as HTMLTextAreaElement | HTMLInputElement).value;
                replacement.setSelectionRange(...caret);
            }
        }
        lastHtml = html;
    }

    function renderDetachedPrivacyLocked() {
        const api = (globalThis as any).BrowserAssistantPrivacy;
        const label = api?.formatPrivacyStatusLabel ? api.formatPrivacyStatusLabel(currentPrivacyState) : 'Privacy Mode';
        const isCollab = api?.isCollaborative
            ? api.isCollaborative(currentPrivacyState)
            : currentPrivacyState?.phase === 'COLLABORATIVE_ACTIVE';
        const isRecording = !isCollab && Boolean(currentPrivacyState?.recordingPrivacyActive || currentPrivacyState?.mode === 'recording');
        const isShareSafe = !isCollab && !isRecording && Boolean(currentPrivacyState?.shareSafeActive || currentPrivacyState?.mode === 'share-safe');
        status.textContent = `${label} · AI Processing Paused`;
        countdown.hidden = true;
        shell.replaceChildren();
        const card = document.createElement('section');
        card.className = 'assistant-tab assistant-privacy-locked';
        card.setAttribute('role', 'status');
        const body = document.createElement('div');
        body.className = 'assistant-privacy-body';
        const pill = document.createElement('div');
        pill.className = `assistant-privacy-pill ${isCollab ? 'collaborative' : (isRecording ? 'recording' : (isShareSafe ? 'share-safe' : 'privacy'))}`;
        const dot = document.createElement('span');
        dot.className = 'assistant-privacy-dot';
        const strong = document.createElement('strong');
        strong.textContent = isCollab ? 'AI Processing Paused (Collaborative Mode)' : 'AI Processing Paused';
        pill.append(dot, strong);
        const msg = document.createElement('p');
        msg.className = 'assistant-privacy-desc';
        msg.textContent = isCollab
            ? 'You paused AI processing while keeping Collaborative Mode active. Resume when ready.'
            : (currentPrivacyState?.interruptedTaskSummary || 'All AI requests, captures, and automation are paused.');
        const restoreBtn = document.createElement('button');
        restoreBtn.type = 'button';
        restoreBtn.className = 'assistant-btn assistant-privacy-restore-btn';
        restoreBtn.textContent = isCollab ? 'Resume AI Processing' : 'Restore Assistant';
        restoreBtn.addEventListener('click', () => {
            void chrome.runtime.sendMessage(isCollab
                ? { action: 'collaborative:resumeAi' }
                : { action: 'privacy:restore', authorized: true }).catch(() => {});
        });
        body.append(pill, msg, restoreBtn);
        card.appendChild(body);
        shell.appendChild(card);
    }

    async function refresh() {
        if (requesting || privacyPaused) return;
        requesting = true;
        try {
            const result = await chrome.runtime.sendMessage({action: 'panel:snapshot'});
            if (!result?.ok) throw Error(result?.error || 'The selected tab did not respond.');
            token = result.token;
            const label = result.title + (result.active ? '' : ' · Select this tab in Chrome for Vision Scan.');
            if (status.textContent !== label) status.textContent = label;
            if (countdown.textContent !== result.countdown) countdown.textContent = result.countdown;
            countdown.hidden = !result.countdown;
            updatePanel(result.html);
        } catch (error) {
            token = '';
            lastHtml = undefined;
            shell.replaceChildren();
            countdown.hidden = true;
            status.textContent = error.message;
        } finally {
            requesting = false;
        }
    }

    async function send(operation: string, control?: HTMLElement, value?: string) {
        if (!token) return;
        const key = control ? controlKey(control) : '';
        const dirtyDeadline = operation === 'value' && key ? Date.now() + 1500 : 0;
        if (dirtyDeadline) dirtyControls.set(key, dirtyDeadline);
        try {
            const response = await chrome.runtime.sendMessage({
                action: 'panel:action', token, operation, panelControl: control?.dataset.panelControl, value,
            });
            if (!response?.ok) throw Error(response?.error || 'The selected tab did not respond.');
            if (dirtyDeadline && dirtyControls.get(key) === dirtyDeadline) dirtyControls.delete(key);
            if (response.download?.content) {
                const url = URL.createObjectURL(new Blob([response.download.content], {type: 'text/plain'}));
                const link = document.createElement('a');
                link.href = url;
                link.download = response.download.filename || 'question-controls.txt';
                link.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
            }
        } catch (error) {status.textContent = error.message;}
        void refresh();
    }

    async function returnToFloating() {
        try {
            const response = await chrome.runtime.sendMessage({action: 'panel:return'});
            if (response?.error) status.textContent = response.error;
        } catch (error) {status.textContent = error.message;}
    }

    let lastCommandGesture = {command: '', source: '', at: -Infinity};
    function applyDetachedCommand(command: string, source: 'keyboard' | 'command' = 'keyboard') {
        const now = performance.now();
        if (command === lastCommandGesture.command && source !== lastCommandGesture.source && now - lastCommandGesture.at < 300) {
            lastCommandGesture = {command, source, at: now};
            return;
        }
        lastCommandGesture = {command, source, at: now};
        if (command === 'open') {
            shell.hidden = false;
            document.body.classList.remove('detached-minimal');
        } else if (command === 'close') {
            void returnToFloating();
        } else if (command === 'vision') {
            shell.hidden = false;
            document.body.classList.remove('detached-minimal');
            void send('vision');
        } else if (command === 'minimal') {
            shell.hidden = false;
            document.body.classList.toggle('detached-minimal');
        }
    }

    chrome.runtime?.onMessage?.addListener((request, sender, sendResponse) => {
        if (sender.id !== chrome.runtime.id) return false;
        if (request?.action === 'privacy:stateChanged' || request?.action === 'privacy:enforceStop') {
            applyDetachedPrivacyState(request.state);
            sendResponse({ok: true});
            return false;
        }
        if (request?.action !== 'detached:command') return false;
        applyDetachedCommand(request.command, 'command');
        sendResponse({ok: true});
        return false;
    });

    function applyDetachedPrivacyState(state: any) {
        const api = (globalThis as any).BrowserAssistantPrivacy;
        currentPrivacyState = state;
        const nextPaused = api?.isPaused
            ? api.isPaused(state)
            : (state?.phase === 'COLLABORATIVE_ACTIVE'
                ? state?.aiPaused === true
                : Boolean(state?.aiPaused || (state?.phase && state.phase !== 'NORMAL')));
        const wasPaused = privacyPaused;
        privacyPaused = nextPaused;
        if (privacyPaused) {
            token = '';
            lastHtml = undefined;
            renderDetachedPrivacyLocked();
        } else if (wasPaused) {
            lastHtml = undefined;
            shell.replaceChildren();
            void refresh();
        }
    }

    returnButton.addEventListener('click', returnToFloating);
    shell.addEventListener('click', event => {
        const control = (event.target as Element).closest<HTMLElement>('[data-panel-control]');
        if (!control?.matches('button,summary') || control.matches(':disabled')) return;
        event.preventDefault();
        if (control.id === 'assistant-close-btn') {void returnToFloating(); return;}
        if (control.id === 'assistant-ask-btn') {
            const input = shell.querySelector<HTMLInputElement>('#assistant-question-input');
            void send('ask', control, input?.value);
            return;
        }
        if (control.classList.contains('assistant-copy-btn') || control.classList.contains('assistant-commands-copy-btn')) {
            const code = (control.closest('.assistant-paste-hint') || control.closest('.assistant-code-container'))?.querySelector('code')?.textContent;
            if (code === undefined) return;
            const prevLabel = control.textContent || 'Copy';
            const key = controlKey(control);
            void navigator.clipboard.writeText(code).then(() => {
                if (key) copiedControls.set(key, Date.now() + 2000);
                control.textContent = 'Copied!';
                control.classList.add('copied');
                control.classList.remove('copy-error');
                control.removeAttribute('title');
                setTimeout(() => {
                    if (key) copiedControls.delete(key);
                    control.textContent = prevLabel;
                    control.classList.remove('copied');
                }, 2000);
            }).catch(error => {
                if (key) copiedControls.set(key, Date.now() + 2500);
                control.textContent = 'Copy failed';
                control.classList.add('copy-error');
                control.setAttribute('title', error?.message || 'Clipboard permission was denied.');
                status.textContent = error.message;
            });
            return;
        }
        void send('click', control);
    });
    shell.addEventListener('input', event => {
        if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) void send('value', event.target, event.target.value);
    });
    shell.addEventListener('change', event => {
        if (event.target instanceof HTMLSelectElement) void send('value', event.target, event.target.value);
    });
    document.addEventListener('keydown', event => {
        if (event.repeat || event.isComposing || event.defaultPrevented) return;
        const pApi = (globalThis as any).BrowserAssistantPrivacy;
        if (pApi?.matchesShortcut && pApi.matchesShortcut(event, currentPrivacyShortcut)) {
            event.preventDefault();
            void chrome.runtime.sendMessage({ action: 'privacy:toggle', source: 'shortcut', authorized: true }).catch(() => {});
            return;
        }
        if (privacyPaused) return;
        if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey) {
            const chord = (['O', 'X', 'S', 'M'] as const).find(letter =>
                event.code === `Key${letter}` || String(event.key).toUpperCase() === letter);
            if (chord) {
                event.preventDefault();
                applyDetachedCommand({O: 'open', X: 'close', S: 'vision', M: 'minimal'}[chord], 'keyboard');
                return;
            }
        }
        if (event.ctrlKey || event.metaKey) return;
        const key = event.key.toLowerCase();
        if (event.altKey) {
            if (key === 'a' || event.code === 'KeyA') {event.preventDefault(); void send('automation');}
            else if (key === 'j' || event.code === 'KeyJ') {event.preventDefault(); void send('journal');}
            return;
        }
        const focused = event.target as Element;
        if (focused instanceof HTMLInputElement && focused.id === 'assistant-question-input'
            && event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            void send('ask', focused, focused.value);
            return;
        }
        const nonTyping = focused instanceof HTMLInputElement
            && ['radio','checkbox','button','submit','reset','image','file'].includes((focused.type || 'text').toLowerCase());
        if (!nonTyping && focused.closest('input,textarea,select,[contenteditable="true"]')) return;
        if (event.shiftKey) {
            if (event.code === 'Digit4' || event.key === '$' || event.key === '4') {event.preventDefault(); void send('answer-submit'); return;}
            if (event.code === 'Digit3' || event.key === '#' || event.key === '3') {event.preventDefault(); void send('select-only'); return;}
        }
        if (focused.matches('[role="tab"]')) {
            const tabs = [...shell.querySelectorAll<HTMLElement>('[role="tab"]')];
            const index = tabs.indexOf(focused as HTMLElement);
            const next = {arrowright: (index + 1) % tabs.length, arrowleft: (index + tabs.length - 1) % tabs.length,
                home: 0, end: tabs.length - 1}[key];
            if (next !== undefined && tabs[next]) {
                event.preventDefault();
                tabs[next].focus();
                void send('click', tabs[next]);
                return;
            }
        }
        if (key === ']') {event.preventDefault(); applyDetachedCommand('close');}
        else if (key === '\\') {event.preventDefault(); applyDetachedCommand('vision');}
        else if (key === '[') {event.preventDefault(); applyDetachedCommand('minimal');}
        else if (key === '`') {event.preventDefault(); applyDetachedCommand('open');}
    });

    void chrome.runtime.sendMessage({ action: 'privacy:getState' }).then(res => {
        if (res?.ok) {
            if (res.settings?.shortcut) currentPrivacyShortcut = res.settings.shortcut;
            applyDetachedPrivacyState(res.state);
        }
        if (!privacyPaused) void refresh();
    }).catch(() => { void refresh(); });
    setInterval(() => { if (!privacyPaused) void refresh(); }, 650);

    // ── Presentation Workspace bar sync & theme support ───────────────────────────
    let activeTheme: PresentationTheme = 'light';
    function resolveDetachedTheme(theme: PresentationTheme): 'light' | 'dark' {
        if (theme === 'dark') return 'dark';
        if (theme === 'auto' && typeof window.matchMedia === 'function') {
            return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
        }
        return 'light';
    }

    function applyDetachedPresentation(payload: any) {
        const settings = payload?.settings;
        const state = payload?.state;
        const plan = payload?.plan;
        if (!settings) return;
        activeTheme = settings.theme || 'light';
        const resolvedTone = resolveDetachedTheme(activeTheme);
        document.body.dataset.tone = resolvedTone;
        if (shell) shell.dataset.tone = resolvedTone;
        if (pwThemeBtn) pwThemeBtn.textContent = resolvedTone === 'dark' ? 'Theme: Dark' : 'Theme: Light';
        if (!pwBar) return;
        const showBar = Boolean(settings.enabled || (state && state.status !== 'inactive'));
        pwBar.hidden = !showBar;
        if (!showBar) return;
        if (pwBadge) {
            const disp = plan?.workspaceDisplay;
            pwBadge.textContent = plan?.singleDisplayMode
                ? `Single Display (${disp?.bounds?.width || window.screen.width}×${disp?.bounds?.height || window.screen.height})`
                : `Workspace · ${disp?.name || 'Secondary Display'}`;
        }
        if (pwNotice) {
            const note = state?.recoveryNotice || plan?.recoveryNotice || '';
            pwNotice.textContent = note;
            pwNotice.hidden = !note;
        }
    }

    async function syncDetachedPresentationState() {
        if (typeof PresentationWorkspace === 'undefined') return;
        try {
            const res = await chrome.runtime.sendMessage({ action: 'presentation:getState' });
            if (res?.ok) applyDetachedPresentation(res);
        } catch {
            // Optional bar stays hidden when worker is temporarily resetting.
        }
    }

    pwThemeBtn?.addEventListener('click', async () => {
        const nextTheme: PresentationTheme = resolveDetachedTheme(activeTheme) === 'dark' ? 'light' : 'dark';
        try {
            const res = await chrome.runtime.sendMessage({
                action: 'presentation:updateSettings',
                settings: { theme: nextTheme },
            });
            if (res?.ok) applyDetachedPresentation(res);
        } catch { /* Handled on next sync. */ }
    });

    pwFitBtn?.addEventListener('click', async () => {
        try {
            const res = await chrome.runtime.sendMessage({ action: 'presentation:syncDisplays' });
            if (res?.ok) applyDetachedPresentation(res);
        } catch { /* Handled cleanly. */ }
    });

    pwStopBtn?.addEventListener('click', async () => {
        try {
            await chrome.runtime.sendMessage({ action: 'presentation:stop' });
        } catch { /* Window closing handled cleanly. */ }
    });

    chrome.storage?.onChanged?.addListener(changes => {
        const api = (globalThis as any).BrowserAssistantPrivacy;
        const pStateKey = api?.STATE_KEY || 'assistantPrivacyState';
        const pSettingsKey = api?.SETTINGS_KEY || 'assistantPrivacySettings';
        const nextSettings = changes?.[pSettingsKey]?.newValue as { shortcut?: string } | undefined;
        if (nextSettings?.shortcut) {
            currentPrivacyShortcut = nextSettings.shortcut;
        }
        if (changes?.[pStateKey]?.newValue) {
            applyDetachedPrivacyState(changes[pStateKey].newValue);
        }
        if (
            changes?.assistantPresentationWorkspaceSettings
            || changes?.assistantPresentationWorkspaceState
        ) {
            void syncDetachedPresentationState();
        }
    });
    void syncDetachedPresentationState();
})();
