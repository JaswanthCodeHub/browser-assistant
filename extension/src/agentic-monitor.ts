// Closed Shadow DOM Task Monitor and Approval Surface for Phase 2 Agentic V3.
// Mounts only when assistantAgenticEnabled === true; never mutates #assistant-root.
(function () {
    const ROOT_ID = 'assistant-agentic-root';
    let host: HTMLElement | null = null;
    let shadow: ShadowRoot | null = null;
    let activeAbort: AbortController | null = null;
    let currentTask: any = null;
    let statusMessage = '';
    let isOpen = true;
    let originAllowed = false;
    let backendVerified: boolean | null = null;
    let mountGeneration = 0;
    let planningGeneration = 0;
    let recoveryGeneration = 0;
    let sessionRegistered = false;
    let storageChangeListener: ((changes: Record<string, chrome.storage.StorageChange>, area: string) => void) | null = null;
    let shortcutListener: ((e: KeyboardEvent) => void) | null = null;
    let shortcutTarget: {addEventListener: typeof document.addEventListener; removeEventListener?: typeof document.removeEventListener} | null = null;
    let commandListener: ((request: AssistantMessage, sender: chrome.runtime.MessageSender, sendResponse: (res?: unknown) => void) => boolean) | null = null;
    const browserSessionId = newClientTaskId().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
    const cancelledTaskIds = new Set<string>();

    function newClientTaskId(): string {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return crypto.randomUUID();
        }
        return `agent_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
    }

    function formatAgentError(res: AssistantMessageResponse, fallback: string): string {
        if (res?.status === 422 && window.BrowserAssistantAnswerRequests) {
            return window.BrowserAssistantAnswerRequests.failure(res, fallback).message;
        }
        const detailMsg = (res?.data as {detail?: {message?: string} | string})?.detail;
        if (typeof detailMsg === 'string' && detailMsg.trim()) return detailMsg;
        if (detailMsg && typeof detailMsg === 'object' && typeof detailMsg.message === 'string' && detailMsg.message.trim()) {
            return detailMsg.message;
        }
        return res?.error || fallback;
    }

    function isTrustedEvent(event?: Event): boolean {
        return !event || event.isTrusted !== false;
    }

    function sendAgentMessage(msg: AssistantMessage): Promise<AssistantMessageResponse> {
        return new Promise((resolve, reject) => {
            try {
                chrome.runtime.sendMessage(msg, response => {
                    if (chrome.runtime.lastError) {
                        reject(new Error(chrome.runtime.lastError.message || 'Agentic message failed'));
                        return;
                    }
                    resolve(response || {});
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    function safeCurrentPageUrl(): string {
        const origin = window.location?.origin || '';
        const pathname = window.location?.pathname || '/';
        return origin && origin !== 'null' ? `${origin}${pathname}` : String(window.location?.href || '').split(/[?#]/)[0];
    }

    function sendAgentMessageBestEffort(msg: AssistantMessage): void {
        try {
            chrome.runtime?.sendMessage?.(msg, () => {
                void chrome.runtime?.lastError;
            });
        } catch {
            // Best-effort non-blocking notification (never breaks UI or unit mocks).
        }
    }

    function syncBrowserSessionHeartbeat(active: boolean) {
        if (!active) {
            if (!sessionRegistered) return;
            sessionRegistered = false;
            sendAgentMessageBestEffort({
                action: 'agent:api',
                path: `/agent/sessions/${browserSessionId}`,
                method: 'DELETE',
            });
            return;
        }
        if (!originAllowed) return;
        const extractor = window.BrowserAssistantAgenticExtractor;
        const policy = window.BrowserAssistantAgenticPolicy;
        if (!extractor || !policy) return;
        if (policy.detectRestrictedContext(window.location, document).restricted) return;
        const snap = extractor.extractSanitizedDomSnapshot(document, window.location);
        const elementCount = Array.isArray(snap.elements) ? snap.elements.length : 0;
        const summaryLen = typeof snap.textSummary === 'string' ? snap.textSummary.length : 0;
        sessionRegistered = true;
        sendAgentMessageBestEffort({
            action: 'agent:api',
            path: '/agent/sessions/heartbeat',
            method: 'POST',
            body: {
                browser_session_id: browserSessionId,
                page_url: safeCurrentPageUrl(),
                dom_digest: `dom:${elementCount}:${summaryLen}`,
                summary: {
                    title: String(document.title || '').slice(0, 80),
                    element_count: elementCount,
                },
                ttl_seconds: 120,
            },
        });
    }

    async function refreshOriginState() {
        const policy = window.BrowserAssistantAgenticPolicy;
        const href = window.location?.href || '';
        originAllowed = policy && href ? await policy.isOriginAllowed(href) : false;
        if (!originAllowed) backendVerified = false;
    }

    async function checkBackendOriginVerification() {
        const currentOrigin = window.location?.origin || '';
        if (!currentOrigin || currentOrigin === 'null') {
            backendVerified = false;
            return;
        }
        try {
            const res = await sendAgentMessage({
                action: 'agent:api',
                path: '/agent/origins',
                method: 'GET',
            });
            if (!res.ok || !Array.isArray(res.data?.items)) {
                backendVerified = null;
                return;
            }
            backendVerified = res.data.items.some((item: unknown) => {
                return Boolean(item && typeof item === 'object' && (item as {origin?: unknown}).origin === currentOrigin);
            });
        } catch {
            backendVerified = null;
        }
    }

    async function authorizeCurrentOrigin(): Promise<void> {
        const policy = window.BrowserAssistantAgenticPolicy;
        if (!policy) return;
        const currentOrigin = window.location?.origin || '';
        const res = await sendAgentMessage({
            action: 'agent:api',
            path: '/agent/origins',
            method: 'POST',
            body: {origin: currentOrigin, trusted_user_gesture: true},
        });
        if (!res.ok || (res.data as {verified?: unknown})?.verified !== true) {
            backendVerified = false;
            statusMessage = formatAgentError(res, 'Backend origin verification failed.');
            renderMonitor();
            return;
        }
        await policy.grantOrigin(window.location.href);
        await refreshOriginState();
        backendVerified = true;
        statusMessage = 'Website authorized and verified on backend.';
        if (originAllowed) syncBrowserSessionHeartbeat(true);
        renderMonitor();
    }

    async function revokeCurrentOrigin(): Promise<void> {
        const policy = window.BrowserAssistantAgenticPolicy;
        if (!policy) return;
        syncBrowserSessionHeartbeat(false);
        const currentOrigin = window.location?.origin || '';
        const res = await sendAgentMessage({
            action: 'agent:api',
            path: '/agent/origins/revoke',
            method: 'POST',
            body: {origin: currentOrigin, trusted_user_gesture: true},
        });
        await policy.revokeOrigin(window.location.href);
        await refreshOriginState();
        backendVerified = false;
        statusMessage = res.ok
            ? 'Authorization revoked locally and on backend.'
            : `Removed locally; backend revoke failed: ${formatAgentError(res, 'server error')}`;
        renderMonitor();
    }

    function renderMonitor() {
        if (!shadow) return;
        const origin = window.location?.origin || '';
        const state = currentTask?.state || 'IDLE';
        const steps = Array.isArray(currentTask?.plan?.steps) ? currentTask.plan.steps : [];
        const currentIdx = Number(currentTask?.current_step_index || 0);
        const approved = new Set<string>(currentTask?.approved_steps || []);
        const pendingStep = steps[currentIdx];

        shadow.innerHTML = '';
        const style = document.createElement('style');
        style.textContent = `
            :host { all: initial; position: fixed; bottom: 16px; right: 16px; z-index: 2147483646; font: 12px/1.45 system-ui, sans-serif; color: #111315; }
            .shell { width: 340px; max-width: calc(100vw - 32px); background: #fff; border: 1px solid #111315; border-radius: 12px; padding: 10px; box-sizing: border-box; }
            .row { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 6px; }
            .badge { font-weight: 700; font-size: 11px; padding: 2px 6px; border: 1px solid #111315; border-radius: 999px; }
            .tier { font-size: 10px; font-weight: 700; padding: 1px 5px; border: 1px solid #5b6167; border-radius: 4px; }
            .tier.EXTERNAL_OR_SUBMIT { border-color: #b91c1c; color: #b91c1c; }
            textarea, select, button { font: inherit; box-sizing: border-box; }
            textarea { width: 100%; min-height: 48px; padding: 6px; border: 1px solid #9ca3af; border-radius: 6px; resize: vertical; }
            button { cursor: pointer; padding: 5px 8px; border: 1px solid #111315; border-radius: 6px; background: #fff; color: #111315; white-space: nowrap; flex-shrink: 0; }
            button:disabled { opacity: 0.45; cursor: not-allowed; }
            .origin-text { min-width: 0; overflow-wrap: anywhere; }
            .steps { max-height: 150px; overflow-y: auto; margin: 6px 0; padding: 0; list-style: none; }
            .steps li { padding: 4px 0; border-top: 1px solid #e5e7eb; display: flex; justify-content: space-between; gap: 6px; }
            .msg { margin-top: 6px; font-size: 11px; color: #374151; overflow-wrap: anywhere; }
        `;
        shadow.appendChild(style);

        const shell = document.createElement('section');
        shell.className = 'shell';
        shell.setAttribute('aria-label', 'Agentic V3 Task Monitor');

        const header = document.createElement('div');
        header.className = 'row';
        const title = document.createElement('strong');
        title.textContent = 'Agentic V3 (Closed Shadow)';
        const stateBadge = document.createElement('span');
        stateBadge.className = 'badge';
        stateBadge.id = 'agentic-state-badge';
        const ver = currentTask?.plan?.plan_version ? ` v${currentTask.plan.plan_version}` : '';
        stateBadge.textContent = `${state}${ver}`;
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.id = 'agentic-toggle-btn';
        toggle.setAttribute('aria-keyshortcuts', 'Alt+Q');
        toggle.title = 'Hide / Show Agentic V3 (Alt + Q)';
        toggle.textContent = isOpen ? 'Hide' : 'Show';
        toggle.onclick = e => {
            if (!isTrustedEvent(e)) return;
            isOpen = !isOpen;
            renderMonitor();
        };
        header.append(title, stateBadge, toggle);
        shell.appendChild(header);

        if (!isOpen) {
            shadow.appendChild(shell);
            return;
        }

        const originRow = document.createElement('div');
        originRow.className = 'row';
        const originLabel = document.createElement('span');
        originLabel.className = 'origin-text';
        const stateText = !originAllowed
            ? 'Not authorized'
            : backendVerified === true
                ? 'Authorized (Verified ✓)'
                : backendVerified === false
                    ? 'Local only (unverified)'
                    : 'Authorized (backend unchecked)';
        originLabel.textContent = `${origin} · ${stateText}`;
        const originActions = document.createElement('div');
        originActions.style.display = 'flex';
        originActions.style.gap = '4px';
        if (originAllowed && backendVerified === false) {
            const verifyBtn = document.createElement('button');
            verifyBtn.type = 'button';
            verifyBtn.id = 'agentic-verify-btn';
            verifyBtn.textContent = 'Verify';
            verifyBtn.onclick = async e => {
                if (!isTrustedEvent(e)) return;
                await authorizeCurrentOrigin();
            };
            originActions.append(verifyBtn);
        }
        const originBtn = document.createElement('button');
        originBtn.type = 'button';
        originBtn.id = 'agentic-origin-btn';
        originBtn.textContent = originAllowed ? 'Revoke' : 'Authorize origin';
        originBtn.onclick = async e => {
            if (!isTrustedEvent(e)) return;
            if (originAllowed) {
                await revokeCurrentOrigin();
            } else {
                await authorizeCurrentOrigin();
            }
        };
        originActions.append(originBtn);
        originRow.append(originLabel, originActions);
        shell.appendChild(originRow);

        const goalInput = document.createElement('textarea');
        goalInput.id = 'agentic-goal-input';
        goalInput.placeholder = 'Enter authorized page goal...';
        goalInput.value = currentTask?.goal || '';
        shell.appendChild(goalInput);

        const controls = document.createElement('div');
        controls.className = 'row';
        controls.style.marginTop = '6px';
        const privacy = document.createElement('select');
        privacy.id = 'agentic-privacy-select';
        for (const mode of ['local_only', 'cloud_allowed']) {
            const opt = document.createElement('option');
            opt.value = mode;
            opt.textContent = mode === 'local_only' ? 'Local only' : 'Cloud allowed';
            if ((currentTask?.privacy_mode || 'cloud_allowed') === mode) opt.selected = true;
            privacy.appendChild(opt);
        }
        const planBtn = document.createElement('button');
        planBtn.type = 'button';
        planBtn.id = 'agentic-plan-btn';
        planBtn.textContent = 'Plan';
        planBtn.disabled = !originAllowed;
        planBtn.onclick = async e => {
            if (!isTrustedEvent(e)) return;
            await startPlanning(goalInput.value, privacy.value as 'local_only' | 'cloud_allowed');
        };
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.id = 'agentic-cancel-btn';
        cancelBtn.textContent = 'Abort';
        cancelBtn.disabled = !currentTask || ['COMPLETED', 'CANCELLED', 'FAILED'].includes(state);
        cancelBtn.onclick = async e => {
            if (!isTrustedEvent(e)) return;
            await cancelActiveTask();
        };
        controls.append(privacy, planBtn, cancelBtn);
        shell.appendChild(controls);

        if (steps.length) {
            const list = document.createElement('ul');
            list.className = 'steps';
            for (const [idx, step] of steps.entries()) {
                const li = document.createElement('li');
                const desc = document.createElement('span');
                desc.textContent = `${idx === currentIdx ? '▶ ' : idx < currentIdx ? '✓ ' : ''}${step.id}: ${step.description}`;
                const tier = document.createElement('span');
                tier.className = `tier ${step.risk_tier}`;
                tier.textContent = step.risk_tier;
                li.append(desc, tier);
                list.appendChild(li);
            }
            shell.appendChild(list);
        }

        if (state === 'AWAITING_APPROVAL' && pendingStep) {
            const approveRow = document.createElement('div');
            approveRow.className = 'row';
            const approveBtn = document.createElement('button');
            approveBtn.type = 'button';
            approveBtn.id = 'agentic-approve-btn';
            approveBtn.textContent = pendingStep.risk_tier === 'EXTERNAL_OR_SUBMIT'
                ? `Approve sensitive ${pendingStep.id}`
                : `Approve & execute ${pendingStep.id}`;
            approveBtn.disabled = !originAllowed;
            approveBtn.onclick = async e => {
                if (!isTrustedEvent(e)) return;
                await approveAndRunPendingStep(pendingStep.id);
            };
            approveRow.appendChild(approveBtn);
            shell.appendChild(approveRow);
        }

        const recoverPending = Boolean(state === 'PAUSED' && currentTask?.metadata?.recovery_pending);
        if (recoverPending) {
            const recoverRow = document.createElement('div');
            recoverRow.className = 'row';
            const recoverBtn = document.createElement('button');
            recoverBtn.type = 'button';
            recoverBtn.id = 'agentic-recover-btn';
            recoverBtn.textContent = 'Recover & Replan';
            recoverBtn.disabled = !originAllowed;
            recoverBtn.onclick = async e => {
                if (!isTrustedEvent(e)) return;
                await recoverActiveTask();
            };
            recoverRow.appendChild(recoverBtn);
            shell.appendChild(recoverRow);
        }

        if (currentTask && (steps.length || ['COMPLETED', 'FAILED', 'CANCELLED', 'PAUSED'].includes(state))) {
            const doneCount = Array.isArray(currentTask.steps)
                ? currentTask.steps.filter((s: any) => s?.status === 'COMPLETED').length
                : Math.min(currentIdx, steps.length);
            const failCount = Array.isArray(currentTask.steps)
                ? currentTask.steps.filter((s: any) => s?.status === 'FAILED' || s?.status === 'UNVERIFIED').length
                : 0;
            const replanCount = Array.isArray(currentTask?.metadata?.recovery_attempts)
                ? currentTask.metadata.recovery_attempts.length
                : 0;
            const summary = document.createElement('div');
            summary.className = 'msg';
            summary.id = 'agentic-report-summary';
            const provider = currentTask?.metadata?.route_provider || 'none';
            const expCount = Number(currentTask?.metadata?.memory_context_used?.count || 0);
            const cacheTag = currentTask?.metadata?.plan_cache_hit ? ' · Cached' : '';
            const expTag = expCount > 0 ? ` · Mem ${expCount}` : '';
            summary.textContent = `Plan v${currentTask?.plan?.plan_version || 1} · Verified ${doneCount}/${steps.length} · Failed checks ${failCount} · Recoveries ${replanCount} · Provider ${provider}${expTag}${cacheTag}`;
            shell.appendChild(summary);
        }

        if (statusMessage || currentTask?.error) {
            const msg = document.createElement('div');
            msg.className = 'msg';
            msg.id = 'agentic-status-msg';
            msg.textContent = currentTask?.error || statusMessage;
            shell.appendChild(msg);
        }
        shadow.appendChild(shell);
    }

    async function startPlanning(goal: string, privacyMode: 'local_only' | 'cloud_allowed') {
        const extractor = window.BrowserAssistantAgenticExtractor;
        const policy = window.BrowserAssistantAgenticPolicy;
        if (!extractor || !policy) return;
        await refreshOriginState();
        if (!originAllowed) {
            statusMessage = 'Authorize this origin before planning.';
            renderMonitor();
            return;
        }
        const restricted = policy.detectRestrictedContext(window.location, document);
        if (restricted.restricted) {
            statusMessage = restricted.reason;
            renderMonitor();
            return;
        }
        const myPlanningGen = ++planningGeneration;
        activeAbort?.abort();
        activeAbort = null;
        const clientTaskId = newClientTaskId();
        currentTask = {
            id: clientTaskId,
            goal,
            origin: window.location.origin,
            state: 'PLANNING',
            plan: {steps: []},
        };
        statusMessage = 'Planning…';
        renderMonitor();
        const snapshot = extractor.extractSanitizedDomSnapshot(document, window.location);
        const res = await sendAgentMessage({
            action: 'agent:api',
            path: '/agent/plan',
            method: 'POST',
            body: {
                goal,
                url: window.location.href,
                privacy_mode: privacyMode,
                requires_vision: false,
                dom_snapshot: snapshot,
                task_id: clientTaskId,
            },
        });
        if (myPlanningGen !== planningGeneration || cancelledTaskIds.has(clientTaskId)) {
            return;
        }
        if (!res.ok) {
            const detailObj = (res?.data as {detail?: {code?: string}})?.detail;
            if (detailObj && typeof detailObj === 'object' && detailObj.code === 'origin_not_authorized') {
                backendVerified = false;
            }
            currentTask = null;
            statusMessage = formatAgentError(res, 'Planning failed.');
            renderMonitor();
            return;
        }
        currentTask = res.data;
        const meta = currentTask?.metadata || {};
        if (currentTask?.state === 'AWAITING_CLARIFICATION') {
            statusMessage = currentTask.error || 'Goal needs clarification before planning.';
        } else if (currentTask?.state === 'FAILED') {
            statusMessage = currentTask.error || 'Planning failed.';
        } else if (meta.plan_source === 'ai_dynamic') {
            statusMessage = `AI plan ready (${meta.route_provider || 'provider'}/${meta.route_model || 'model'}).`;
        } else if (meta.fallback_used) {
            statusMessage = 'Safe read-only fallback plan ready for approval.';
        } else {
            statusMessage = 'Plan ready for trusted approval.';
        }
        renderMonitor();
    }

    let approvalInFlight = false;
    async function approveAndRunPendingStep(stepId: string) {
        if (!currentTask?.id || approvalInFlight) return;
        const taskId = currentTask.id;
        approvalInFlight = true;
        try {
            await refreshOriginState();
            if (!originAllowed) {
                statusMessage = 'Origin authorization was revoked.';
                renderMonitor();
                return;
            }
            if (!currentTask || currentTask.id !== taskId || cancelledTaskIds.has(taskId)) return;
            activeAbort?.abort();
            const runAbort = new AbortController();
            activeAbort = runAbort;
            const myMountGen = mountGeneration;
            const pageUrl = safeCurrentPageUrl();
            const contextDigest = currentTask?.metadata?.context_digest;
            const approveRes = await sendAgentMessage({
                action: 'agent:api',
                path: `/agent/tasks/${taskId}/approve`,
                method: 'POST',
                body: {
                    origin: window.location.origin,
                    page_url: pageUrl,
                    ...(typeof contextDigest === 'string' && contextDigest.length >= 16 ? {context_digest: contextDigest} : {}),
                    approved_step_ids: [stepId],
                    trusted_user_gesture: true,
                },
            });
            if (myMountGen !== mountGeneration || runAbort.signal.aborted || cancelledTaskIds.has(taskId)) return;
            if (!approveRes.ok) {
                statusMessage = formatAgentError(approveRes, 'Approval rejected.');
                renderMonitor();
                return;
            }
            currentTask = approveRes.data;
            renderMonitor();

            const steps = currentTask?.plan?.steps || [];
            const step = steps[currentTask.current_step_index || 0];
            if (!step || step.id !== stepId) return;

            const executor = window.BrowserAssistantAgenticExecutor;
            if (!executor) return;
            const stepGrantId = currentTask?.metadata?.approval_grants?.[step.id]?.grant_id;
            const maxRetries = step.risk_tier === 'EXTERNAL_OR_SUBMIT' ? 0 : Math.min(2, Number(step.max_retries ?? 1));
            for (let attempt = 1; attempt <= 1 + maxRetries; attempt++) {
                if (myMountGen !== mountGeneration || runAbort.signal.aborted || cancelledTaskIds.has(taskId) || !currentTask || currentTask.id !== taskId) break;
                const outcome = await executor.executeAuthorizedStep(step, {
                    doc: document,
                    loc: window.location,
                    expectedOrigin: currentTask.origin,
                    originAllowed,
                    approvedStepIds: currentTask.approved_steps || [],
                    signal: runAbort.signal,
                });
                if (myMountGen !== mountGeneration || runAbort.signal.aborted || cancelledTaskIds.has(taskId)) break;
                const report = await sendAgentMessage({
                    action: 'agent:api',
                    path: `/agent/tasks/${taskId}/step`,
                    method: 'POST',
                    body: {
                        step_id: step.id,
                        origin: window.location.origin,
                        page_url: safeCurrentPageUrl(),
                        ...(typeof stepGrantId === 'string' && stepGrantId.length >= 8 ? {grant_id: stepGrantId} : {}),
                        attempt,
                        before_snapshot: outcome.before_snapshot,
                        after_snapshot: outcome.after_snapshot,
                        ...(typeof outcome.before_snapshot?.digest === 'string' && outcome.before_snapshot.digest
                            ? {expected_dom_digest: String(outcome.before_snapshot.digest)}
                            : {}),
                        failure_class: outcome.failure_class || null,
                        error_message: outcome.error_message || '',
                    },
                });
                if (myMountGen !== mountGeneration || runAbort.signal.aborted || cancelledTaskIds.has(taskId)) break;
                if (!report.ok) {
                    statusMessage = formatAgentError(report, 'Failed to record step result.');
                    break;
                }
                const reportData = report.data as {task?: any; decision?: string};
                if (reportData?.task) currentTask = reportData.task;
                statusMessage = `Step ${step.id}: ${reportData?.decision || currentTask?.state}`;
                if (reportData?.decision !== 'RETRY') break;
            }
            if (myMountGen === mountGeneration && host?.isConnected) renderMonitor();
        } finally {
            approvalInFlight = false;
        }
    }

    async function recoverActiveTask() {
        if (!currentTask?.id) return;
        const extractor = window.BrowserAssistantAgenticExtractor;
        const policy = window.BrowserAssistantAgenticPolicy;
        if (!extractor || !policy) return;
        await refreshOriginState();
        if (!originAllowed) {
            statusMessage = 'Origin authorization is required before recovery.';
            renderMonitor();
            return;
        }
        const restricted = policy.detectRestrictedContext(window.location, document);
        if (restricted.restricted) {
            statusMessage = restricted.reason;
            renderMonitor();
            return;
        }
        const targetId = String(currentTask.id);
        const myRecGen = ++recoveryGeneration;
        statusMessage = 'Recovering plan…';
        renderMonitor();
        const fresh = extractor.extractSanitizedDomSnapshot(document, window.location);
        const res = await sendAgentMessage({
            action: 'agent:api',
            path: `/agent/tasks/${targetId}/recover`,
            method: 'POST',
            body: {
                origin: window.location.origin,
                page_url: safeCurrentPageUrl(),
                fresh_dom_snapshot: fresh,
                reason: currentTask?.error || 'Recover after step failure or stale context.',
                allow_ai_replan: true,
            },
        });
        if (myRecGen !== recoveryGeneration || cancelledTaskIds.has(targetId)) {
            return;
        }
        if (!res.ok || !res.data) {
            statusMessage = formatAgentError(res, 'Recovery replanning failed.');
            renderMonitor();
            return;
        }
        currentTask = res.data;
        statusMessage = currentTask.state === 'AWAITING_APPROVAL'
            ? `Recovered plan v${currentTask?.plan?.plan_version || 2} ready for explicit approval.`
            : (currentTask.error || `Task ${currentTask.state}`);
        renderMonitor();
    }

    async function cancelActiveTask() {
        planningGeneration += 1;
        recoveryGeneration += 1;
        activeAbort?.abort();
        if (!currentTask?.id) return;
        const targetId = String(currentTask.id);
        cancelledTaskIds.add(targetId);
        const res = await sendAgentMessage({
            action: 'agent:api',
            path: `/agent/tasks/${targetId}/cancel`,
            method: 'POST',
            body: {},
        });
        if (res.ok && res.data) {
            currentTask = res.data;
            statusMessage = 'Task aborted.';
        } else {
            currentTask = {...currentTask, state: 'CANCELLED'};
            statusMessage = formatAgentError(res, 'Task aborted locally.');
        }
        renderMonitor();
    }

    async function mount() {
        if (!document.body || document.getElementById(ROOT_ID)) return;
        const myGeneration = ++mountGeneration;
        if (chrome.storage?.local) {
            const saved = await chrome.storage.local.get(['assistantAgenticEnabled']).catch(() => null);
            if (myGeneration !== mountGeneration) return;
            if (saved && 'assistantAgenticEnabled' in saved && saved.assistantAgenticEnabled !== true) return;
        }
        if (myGeneration !== mountGeneration || document.getElementById(ROOT_ID)) return;
        host = document.createElement('div');
        host.id = ROOT_ID;
        shadow = host.attachShadow({mode: 'closed'});
        document.body.appendChild(host);
        await refreshOriginState();
        if (myGeneration !== mountGeneration || !host?.isConnected) return;
        renderMonitor();
        if (chrome.storage?.onChanged?.addListener && !storageChangeListener) {
            storageChangeListener = (changes, area) => {
                if (area !== 'local' || !('assistantAgenticOrigins' in changes)) return;
                void (async () => {
                    const prevAllowed = originAllowed;
                    await refreshOriginState();
                    if (prevAllowed && !originAllowed) {
                        syncBrowserSessionHeartbeat(false);
                    }
                    if (host?.isConnected) renderMonitor();
                })();
            };
            chrome.storage.onChanged.addListener(storageChangeListener);
        }
        const listenHost = typeof window.addEventListener === 'function' ? window : (typeof document.addEventListener === 'function' ? document : null);
        if (listenHost && !shortcutListener) {
            const nonTypingTypes = new Set(['radio', 'checkbox', 'button', 'submit', 'reset', 'image', 'file']);
            shortcutListener = (e: KeyboardEvent) => {
                if (!host?.isConnected || !isTrustedEvent(e) || e.repeat || e.isComposing) return;
                if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
                if (e.code !== 'KeyQ' && String(e.key || '').toLowerCase() !== 'q') return;
                const target = e.target as HTMLElement | null;
                const tag = String(target?.tagName || '').toUpperCase();
                const isTextInput = tag === 'INPUT' && !nonTypingTypes.has(String((target as HTMLInputElement).type || 'text').toLowerCase());
                if (isTextInput || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
                e.preventDefault();
                e.stopPropagation();
                isOpen = !isOpen;
                renderMonitor();
            };
            shortcutTarget = listenHost;
            listenHost.addEventListener('keydown', shortcutListener, true);
        }
        if (chrome.runtime?.onMessage?.addListener && !commandListener) {
            commandListener = (request, sender, sendResponse) => {
                if (request?.action !== 'agent:toggle' || !host?.isConnected) return false;
                if (chrome.runtime.id && sender?.id !== chrome.runtime.id) return false;
                isOpen = !isOpen;
                renderMonitor();
                sendResponse({ok: true, open: isOpen});
                return false;
            };
            chrome.runtime.onMessage.addListener(commandListener);
        }
        if (originAllowed) {
            await checkBackendOriginVerification();
            if (myGeneration === mountGeneration && host?.isConnected) renderMonitor();
        }
    }

    function unmount() {
        mountGeneration += 1;
        planningGeneration += 1;
        recoveryGeneration += 1;
        activeAbort?.abort();
        activeAbort = null;
        if (storageChangeListener && chrome.storage?.onChanged?.removeListener) {
            chrome.storage.onChanged.removeListener(storageChangeListener);
            storageChangeListener = null;
        }
        if (shortcutListener && shortcutTarget && typeof shortcutTarget.removeEventListener === 'function') {
            shortcutTarget.removeEventListener('keydown', shortcutListener, true);
            shortcutListener = null;
            shortcutTarget = null;
        }
        if (commandListener && chrome.runtime?.onMessage?.removeListener) {
            chrome.runtime.onMessage.removeListener(commandListener);
            commandListener = null;
        }
        syncBrowserSessionHeartbeat(false);
        host?.remove();
        host = null;
        shadow = null;
        currentTask = null;
    }

    window.BrowserAssistantAgenticMonitor = Object.freeze({
        mount,
        unmount,
        getSnapshot: () => ({mounted: Boolean(host?.isConnected), open: isOpen, state: currentTask?.state || 'IDLE', originAllowed, backendVerified}),
    });

    void mount();
})();
