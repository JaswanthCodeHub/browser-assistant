// Core Privacy Mode, Share-Safe Mode, state machine, sensitive-data redaction,
// configurable shortcut parser, and sharing-lifecycle capabilities for Browser Assistant.
// Shared cleanly by background.ts, content.ts, popup.ts, detached-panel.ts, history.ts, and unit tests.

type PrivacyPhase =
    | 'NORMAL'
    | 'PRIVACY_ACTIVATED'
    | 'STOPPING_AI'
    | 'CANCELLING_AUTOMATION'
    | 'CLEARING_DATA'
    | 'WAITING_FOR_USER_AUTH'
    | 'RESTORING_NORMAL'
    | 'COLLABORATIVE_ACTIVE';

type PrivacyModeKind = 'normal' | 'privacy' | 'share-safe' | 'collaborative' | 'recording';

interface BackendHealthSnapshot {
    ok: boolean;
    status: 'connected' | 'auth_required' | 'offline' | 'unknown';
    version: string;
    checkedAt: number;
}

interface ShareSessionRecord {
    id: string;
    source: string;
    label: string;
    startedAt: number;
}

interface PrivacyActivityRecord {
    at: number;
    event: string;
    mode: PrivacyModeKind;
    detail: string;
}

interface PrivacyTransitionRecord {
    from: PrivacyPhase;
    to: PrivacyPhase;
    reason: string;
    at: number;
}

interface PrivacyRuntimeState {
    phase: PrivacyPhase;
    mode: PrivacyModeKind;
    aiPaused: boolean;
    collaborativeActive: boolean;
    automationEnabled: boolean;
    disclosureVisible: boolean;
    privacyProtectionActive: boolean;
    userConsentAccepted: boolean;
    shareSafeActive: boolean;
    recordingPrivacyActive: boolean;
    recordingSessionActive: boolean;
    recordingSource: string;
    recordingStoppedAt: number | null;
    closedWindowsCount: number;
    lastBackendHealthCheck: BackendHealthSnapshot | null;
    shareSessionActive: boolean;
    shareSessionSource: string;
    activeSessionId: string;
    activeSessions: ShareSessionRecord[];
    activationReason: string;
    revision: number;
    activatedAt: number | null;
    lastClearedAt: number | null;
    lastClearedItems: string[];
    interruptedTasksCount: number;
    interruptedTaskSummary: string;
    awaitingRestoreAfterShare: boolean;
    lastError: string;
    updatedAt: number;
    transitions: PrivacyTransitionRecord[];
    activityLog: PrivacyActivityRecord[];
}

interface PrivacySettings {
    shortcut: string;
    closeSidebarOnPrivacy: boolean;
    closeAuxiliaryWindowsOnRecording: boolean;
    clearTempDataOnPrivacy: boolean;
    autoPauseOnPresentationStart: boolean;
    redactApiKeys: boolean;
    redactPasswords: boolean;
    redactEmails: boolean;
    redactPhones: boolean;
    redactSensitiveScreenRegions: boolean;
    updatedAt: number;
}

interface PrivacyRedactionCounts {
    apiKeys: number;
    passwords: number;
    emails: number;
    phones: number;
    urls: number;
    total: number;
}

interface PrivacyCapabilityItem {
    id: string;
    label: string;
    supported: boolean;
    mode: 'automatic' | 'manual';
    detail: string;
}

interface PrivacyShortcutParts {
    altKey: boolean;
    ctrlKey: boolean;
    shiftKey: boolean;
    metaKey: boolean;
    key: string;
    code: string;
    canonical: string;
}

(function (globalTarget: any) {
    'use strict';

    const STATE_KEY = 'assistantPrivacyState';
    const SETTINGS_KEY = 'assistantPrivacySettings';
    const DEFAULT_SHORTCUT = 'Alt+Shift+P';

    const TEMP_SENSITIVE_LOCAL_KEYS: readonly string[] = Object.freeze([
        'assistantAskMemory',
        'assistantLastGeneratedCode',
        'assistantBackendSolutionsByKey',
        'assistantRememberedBackendQuestions',
    ]);

    const TEMP_SENSITIVE_SESSION_KEYS: readonly string[] = Object.freeze([
        'assistantDetachedPanel',
    ]);

    const TEMP_SENSITIVE_SITE_SESSION_KEYS: readonly string[] = Object.freeze([
        'browserAssistantCodingBatch',
        'browserAssistantResumeAuthorizedQa',
        'browserAssistantDirectRun',
        'assistantPendingJournal',
        'browserAssistantReopenAfterUpdate',
    ]);

    const PRESERVED_PREFERENCE_KEYS: readonly string[] = Object.freeze([
        'assistantBackendUrl',
        'assistantBackendToken',
        'assistantAgenticEnabled',
        'assistantAgenticToken',
        'assistantAgenticOrigins',
        'assistantPreferredCodingLanguage',
        'assistantPresentationWorkspaceSettings',
        'assistantPanelMode',
        'assistantAskShareScreen',
        SETTINGS_KEY,
        STATE_KEY,
    ]);

    const ALLOWED_TRANSITIONS: Record<PrivacyPhase, ReadonlyArray<PrivacyPhase>> = {
        NORMAL: ['PRIVACY_ACTIVATED', 'COLLABORATIVE_ACTIVE'],
        PRIVACY_ACTIVATED: ['STOPPING_AI', 'PRIVACY_ACTIVATED'],
        STOPPING_AI: ['CANCELLING_AUTOMATION', 'PRIVACY_ACTIVATED'],
        CANCELLING_AUTOMATION: ['CLEARING_DATA', 'PRIVACY_ACTIVATED'],
        CLEARING_DATA: ['WAITING_FOR_USER_AUTH', 'PRIVACY_ACTIVATED'],
        WAITING_FOR_USER_AUTH: ['RESTORING_NORMAL', 'PRIVACY_ACTIVATED', 'COLLABORATIVE_ACTIVE'],
        RESTORING_NORMAL: ['NORMAL', 'PRIVACY_ACTIVATED', 'COLLABORATIVE_ACTIVE'],
        COLLABORATIVE_ACTIVE: ['COLLABORATIVE_ACTIVE', 'NORMAL', 'PRIVACY_ACTIVATED'],
    };

    const RESERVED_SHORTCUTS = new Set([
        'Ctrl+W',
        'Ctrl+T',
        'Ctrl+N',
        'Ctrl+Q',
        'Ctrl+P',
        'Ctrl+R',
        'Ctrl+L',
        'Ctrl+F',
        'Ctrl+Shift+T',
        'Ctrl+Shift+N',
        'Ctrl+Shift+W',
        'Ctrl+Shift+O',
        'Ctrl+Shift+X',
        'Ctrl+Shift+S',
        'Ctrl+Shift+M',
        'Alt+F4',
        'Alt+Tab',
        'Alt+A',
        'Alt+J',
        'Alt+Q',
        'Alt+Shift+J',
    ]);

    function defaultState(): PrivacyRuntimeState {
        return {
            phase: 'NORMAL',
            mode: 'normal',
            aiPaused: false,
            collaborativeActive: false,
            automationEnabled: true,
            disclosureVisible: false,
            privacyProtectionActive: true,
            userConsentAccepted: false,
            shareSafeActive: false,
            recordingPrivacyActive: false,
            recordingSessionActive: false,
            recordingSource: '',
            recordingStoppedAt: null,
            closedWindowsCount: 0,
            lastBackendHealthCheck: null,
            shareSessionActive: false,
            shareSessionSource: '',
            activeSessionId: '',
            activeSessions: [],
            activationReason: '',
            revision: 0,
            activatedAt: null,
            lastClearedAt: null,
            lastClearedItems: [],
            interruptedTasksCount: 0,
            interruptedTaskSummary: '',
            awaitingRestoreAfterShare: false,
            lastError: '',
            updatedAt: 0,
            transitions: [],
            activityLog: [],
        };
    }

    function defaultSettings(): PrivacySettings {
        return {
            shortcut: DEFAULT_SHORTCUT,
            closeSidebarOnPrivacy: true,
            closeAuxiliaryWindowsOnRecording: true,
            clearTempDataOnPrivacy: true,
            autoPauseOnPresentationStart: false,
            redactApiKeys: true,
            redactPasswords: true,
            redactEmails: true,
            redactPhones: true,
            redactSensitiveScreenRegions: true,
            updatedAt: 0,
        };
    }

    function isValidPhase(value: unknown): value is PrivacyPhase {
        return value === 'NORMAL'
            || value === 'PRIVACY_ACTIVATED'
            || value === 'STOPPING_AI'
            || value === 'CANCELLING_AUTOMATION'
            || value === 'CLEARING_DATA'
            || value === 'WAITING_FOR_USER_AUTH'
            || value === 'RESTORING_NORMAL'
            || value === 'COLLABORATIVE_ACTIVE';
    }

    function isCollaborative(state: Partial<PrivacyRuntimeState> | null | undefined): boolean {
        if (!state) return false;
        return state.phase === 'COLLABORATIVE_ACTIVE' || state.mode === 'collaborative' || state.collaborativeActive === true;
    }

    function isFullPrivacyLocked(state: Partial<PrivacyRuntimeState> | null | undefined): boolean {
        if (!state) return false;
        return Boolean(state.phase && state.phase !== 'NORMAL' && state.phase !== 'COLLABORATIVE_ACTIVE');
    }

    function isRecordingPrivacy(state: Partial<PrivacyRuntimeState> | null | undefined): boolean {
        if (!state || !isFullPrivacyLocked(state)) return false;
        return state.recordingPrivacyActive === true || state.mode === 'recording';
    }

    function isPaused(state: Partial<PrivacyRuntimeState> | null | undefined): boolean {
        if (!state) return false;
        if (state.phase === 'COLLABORATIVE_ACTIVE') return state.aiPaused === true;
        if (state.aiPaused === true) return true;
        return Boolean(state.phase && state.phase !== 'NORMAL');
    }

    function sanitizeSessions(raw: unknown): ShareSessionRecord[] {
        if (!Array.isArray(raw)) return [];
        const seen = new Set<string>();
        const out: ShareSessionRecord[] = [];
        for (const item of raw) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as Record<string, unknown>;
            const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim().slice(0, 80) : '';
            if (!id || seen.has(id)) continue;
            seen.add(id);
            out.push({
                id,
                source: typeof rec.source === 'string' ? rec.source.slice(0, 48) : 'manual',
                label: typeof rec.label === 'string' ? rec.label.slice(0, 120) : 'Screen sharing session',
                startedAt: Number.isFinite(Number(rec.startedAt)) ? Math.round(Number(rec.startedAt)) : Date.now(),
            });
            if (out.length >= 12) break;
        }
        return out;
    }

    function sanitizeActivityLog(raw: unknown): PrivacyActivityRecord[] {
        if (!Array.isArray(raw)) return [];
        return raw
            .filter((item): item is PrivacyActivityRecord => {
                if (!item || typeof item !== 'object') return false;
                const rec = item as Record<string, unknown>;
                return Number.isFinite(Number(rec.at)) && typeof rec.event === 'string' && typeof rec.detail === 'string';
            })
            .slice(-30)
            .map(rec => ({
                at: Number(rec.at),
                event: rec.event.slice(0, 64),
                mode: (rec.mode === 'privacy' || rec.mode === 'share-safe' || rec.mode === 'collaborative' || rec.mode === 'recording') ? rec.mode : 'normal',
                detail: rec.detail.slice(0, 160),
            }));
    }

    function appendActivity(
        state: PrivacyRuntimeState,
        event: string,
        detail: string,
        now = Date.now(),
    ): PrivacyActivityRecord[] {
        const cleanDetail = redactSensitiveText(String(detail || '')).text.slice(0, 160);
        return [
            ...sanitizeActivityLog(state.activityLog),
            { at: now, event: String(event || 'state').slice(0, 64), mode: state.mode, detail: cleanDetail },
        ].slice(-30);
    }

    function sanitizeState(raw: unknown, options?: { recoverRestart?: boolean }): PrivacyRuntimeState {
        const base = defaultState();
        if (!raw || typeof raw !== 'object') return base;
        const obj = raw as Record<string, unknown>;
        let phase: PrivacyPhase = isValidPhase(obj.phase) ? obj.phase : 'NORMAL';
        const mode: PrivacyModeKind =
            phase === 'COLLABORATIVE_ACTIVE'
                ? 'collaborative'
                : (obj.mode === 'privacy' || obj.mode === 'share-safe' || obj.mode === 'collaborative' || obj.mode === 'recording'
                    ? obj.mode
                    : (phase === 'NORMAL' ? 'normal' : 'privacy'));
        const revision = Number.isInteger(Number(obj.revision)) && Number(obj.revision) >= 0 ? Number(obj.revision) : 0;
        let activeSessions = sanitizeSessions(obj.activeSessions);
        let shareSessionActive = obj.shareSessionActive === true || activeSessions.length > 0;
        let recordingSessionActive = obj.recordingSessionActive === true;
        let recordingStoppedAt = Number.isFinite(Number(obj.recordingStoppedAt)) && obj.recordingStoppedAt !== null ? Number(obj.recordingStoppedAt) : null;
        let awaitingRestoreAfterShare = obj.awaitingRestoreAfterShare === true;
        let aiPaused = phase === 'COLLABORATIVE_ACTIVE'
            ? obj.aiPaused === true
            : (obj.aiPaused === true || phase !== 'NORMAL');
        let activationReason = typeof obj.activationReason === 'string' ? obj.activationReason.slice(0, 180) : '';

        if (options?.recoverRestart) {
            if (phase === 'COLLABORATIVE_ACTIVE') {
                // Collaborative Mode survives restart with AI running/paused as the user left it.
                // Transient MediaStream sessions cannot survive browser restart, so clear them honestly.
                if (activeSessions.length > 0 || shareSessionActive) {
                    activeSessions = [];
                    shareSessionActive = false;
                    activationReason = 'Collaborative Mode restored after restart (previous browser share ended).';
                }
            } else {
                // Fail closed only for Privacy/Share-Safe/Recording mid-transition crashes.
                if (phase !== 'NORMAL' && phase !== 'WAITING_FOR_USER_AUTH') {
                    phase = 'WAITING_FOR_USER_AUTH';
                    aiPaused = true;
                }
                if (shareSessionActive) {
                    activeSessions = [];
                    shareSessionActive = false;
                    awaitingRestoreAfterShare = true;
                }
                if (recordingSessionActive) {
                    recordingSessionActive = false;
                    recordingStoppedAt = recordingStoppedAt || Date.now();
                    awaitingRestoreAfterShare = true;
                    if (!activationReason) {
                        activationReason = 'Browser restarted while Recording Privacy Mode was active. Confirm Restore Assistant to resume.';
                    }
                }
            }
        }

        const rawTransitions = Array.isArray(obj.transitions) ? obj.transitions : [];
        const transitions: PrivacyTransitionRecord[] = rawTransitions
            .filter((entry): entry is PrivacyTransitionRecord => {
                if (!entry || typeof entry !== 'object') return false;
                const rec = entry as Record<string, unknown>;
                return isValidPhase(rec.from) && isValidPhase(rec.to) && typeof rec.reason === 'string' && Number.isFinite(Number(rec.at));
            })
            .slice(-12)
            .map(rec => ({
                from: rec.from,
                to: rec.to,
                reason: rec.reason.slice(0, 120),
                at: Number(rec.at),
            }));

        const collaborativeActive = phase === 'COLLABORATIVE_ACTIVE';
        const resolvedMode: PrivacyModeKind = phase === 'NORMAL' ? 'normal' : (collaborativeActive ? 'collaborative' : (mode === 'collaborative' ? 'privacy' : mode));
        const recordingPrivacyActive = phase !== 'NORMAL' && !collaborativeActive && (obj.recordingPrivacyActive === true || resolvedMode === 'recording');
        const rawHealth = obj.lastBackendHealthCheck && typeof obj.lastBackendHealthCheck === 'object'
            ? obj.lastBackendHealthCheck as Record<string, unknown>
            : null;
        const lastBackendHealthCheck: BackendHealthSnapshot | null = rawHealth && Number.isFinite(Number(rawHealth.checkedAt))
            ? {
                ok: rawHealth.ok === true,
                status: (rawHealth.status === 'connected' || rawHealth.status === 'auth_required' || rawHealth.status === 'offline')
                    ? rawHealth.status
                    : 'unknown',
                version: typeof rawHealth.version === 'string' ? rawHealth.version.slice(0, 32) : '',
                checkedAt: Number(rawHealth.checkedAt),
            }
            : null;
        return {
            phase,
            mode: resolvedMode,
            aiPaused: phase === 'NORMAL' ? false : aiPaused,
            collaborativeActive,
            automationEnabled: collaborativeActive ? (obj.automationEnabled !== false) : (phase === 'NORMAL'),
            disclosureVisible: collaborativeActive,
            privacyProtectionActive: true,
            userConsentAccepted: obj.userConsentAccepted === true,
            shareSafeActive: phase !== 'NORMAL' && !collaborativeActive && !recordingPrivacyActive && (obj.shareSafeActive === true || resolvedMode === 'share-safe'),
            recordingPrivacyActive,
            recordingSessionActive: recordingPrivacyActive && recordingSessionActive,
            recordingSource: typeof obj.recordingSource === 'string' ? obj.recordingSource.slice(0, 64) : '',
            recordingStoppedAt: recordingPrivacyActive ? recordingStoppedAt : null,
            closedWindowsCount: Number.isFinite(Number(obj.closedWindowsCount)) && Number(obj.closedWindowsCount) >= 0
                ? Math.floor(Number(obj.closedWindowsCount))
                : 0,
            lastBackendHealthCheck,
            shareSessionActive,
            shareSessionSource: typeof obj.shareSessionSource === 'string' ? obj.shareSessionSource.slice(0, 64) : '',
            activeSessionId: typeof obj.activeSessionId === 'string' ? obj.activeSessionId.slice(0, 80) : '',
            activeSessions,
            activationReason,
            revision,
            activatedAt: Number.isFinite(Number(obj.activatedAt)) && obj.activatedAt !== null ? Number(obj.activatedAt) : null,
            lastClearedAt: Number.isFinite(Number(obj.lastClearedAt)) && obj.lastClearedAt !== null ? Number(obj.lastClearedAt) : null,
            lastClearedItems: Array.isArray(obj.lastClearedItems)
                ? obj.lastClearedItems.filter((item): item is string => typeof item === 'string').slice(0, 20)
                : [],
            interruptedTasksCount: Number.isFinite(Number(obj.interruptedTasksCount)) && Number(obj.interruptedTasksCount) >= 0
                ? Math.floor(Number(obj.interruptedTasksCount))
                : 0,
            interruptedTaskSummary: typeof obj.interruptedTaskSummary === 'string' ? obj.interruptedTaskSummary.slice(0, 240) : '',
            awaitingRestoreAfterShare,
            lastError: typeof obj.lastError === 'string' ? obj.lastError.slice(0, 240) : '',
            updatedAt: Number.isFinite(Number(obj.updatedAt)) ? Math.max(0, Math.round(Number(obj.updatedAt))) : 0,
            transitions,
            activityLog: sanitizeActivityLog(obj.activityLog),
        };
    }

    function transitionState(
        current: PrivacyRuntimeState,
        targetPhase: PrivacyPhase,
        options?: {
            reason?: string;
            authorized?: boolean;
            expectedRevision?: number;
            patch?: Partial<PrivacyRuntimeState>;
            now?: number;
        },
    ): { ok: true; state: PrivacyRuntimeState } | { ok: false; error: string } {
        const now = options?.now ?? Date.now();
        if (options?.expectedRevision !== undefined && options.expectedRevision !== current.revision) {
            return { ok: false, error: 'Stale privacy state revision; transition rejected.' };
        }
        const allowed = ALLOWED_TRANSITIONS[current.phase] || [];
        if (!allowed.includes(targetPhase)) {
            return { ok: false, error: `Invalid privacy state transition: ${current.phase} -> ${targetPhase}.` };
        }
        if (targetPhase === 'RESTORING_NORMAL' && options?.authorized !== true) {
            return { ok: false, error: 'Explicit user authorization is required to restore Normal Mode.' };
        }
        if (targetPhase === 'NORMAL' && options?.authorized !== true) {
            return { ok: false, error: 'Explicit user authorization is required to enter Normal Mode.' };
        }
        if (targetPhase === 'COLLABORATIVE_ACTIVE' && current.phase !== 'COLLABORATIVE_ACTIVE' && options?.authorized !== true) {
            return { ok: false, error: 'Explicit user consent is required to activate Collaborative Mode.' };
        }
        const reason = String(options?.reason || `${current.phase} -> ${targetPhase}`).slice(0, 120);
        const transitions = [
            ...current.transitions,
            { from: current.phase, to: targetPhase, reason, at: now },
        ].slice(-12);
        const patch = options?.patch || {};
        const next: PrivacyRuntimeState = {
            ...current,
            ...patch,
            phase: targetPhase,
            revision: current.revision + 1,
            privacyProtectionActive: true,
            updatedAt: now,
            transitions,
        };
        if (targetPhase === 'COLLABORATIVE_ACTIVE') {
            next.mode = 'collaborative';
            next.collaborativeActive = true;
            next.disclosureVisible = true;
            next.shareSafeActive = false;
            next.recordingPrivacyActive = false;
            next.recordingSessionActive = false;
            next.recordingSource = '';
            next.recordingStoppedAt = null;
            next.closedWindowsCount = 0;
            next.awaitingRestoreAfterShare = false;
            next.userConsentAccepted = patch.userConsentAccepted ?? true;
            next.aiPaused = patch.aiPaused !== undefined ? Boolean(patch.aiPaused) : (current.phase === 'COLLABORATIVE_ACTIVE' ? current.aiPaused : false);
            next.automationEnabled = patch.automationEnabled !== undefined ? Boolean(patch.automationEnabled) : (current.phase === 'COLLABORATIVE_ACTIVE' ? current.automationEnabled : true);
            next.activeSessions = sanitizeSessions(patch.activeSessions ?? current.activeSessions);
            next.shareSessionActive = patch.shareSessionActive !== undefined ? Boolean(patch.shareSessionActive) : next.activeSessions.length > 0;
            next.lastError = '';
        } else if (targetPhase === 'NORMAL') {
            next.mode = 'normal';
            next.aiPaused = false;
            next.collaborativeActive = false;
            next.automationEnabled = true;
            next.disclosureVisible = false;
            next.shareSafeActive = false;
            next.recordingPrivacyActive = false;
            next.recordingSessionActive = false;
            next.recordingSource = '';
            next.recordingStoppedAt = null;
            next.closedWindowsCount = 0;
            next.shareSessionActive = false;
            next.shareSessionSource = '';
            next.activeSessionId = '';
            next.activeSessions = [];
            next.activationReason = '';
            next.activatedAt = null;
            next.interruptedTasksCount = 0;
            next.interruptedTaskSummary = '';
            next.awaitingRestoreAfterShare = false;
            next.lastError = '';
        } else {
            next.aiPaused = true;
            next.collaborativeActive = false;
            next.automationEnabled = false;
            next.disclosureVisible = false;
            if (next.mode === 'recording' || patch.recordingPrivacyActive === true) {
                next.recordingPrivacyActive = true;
                next.shareSafeActive = false;
            }
            if (targetPhase === 'PRIVACY_ACTIVATED') {
                next.activeSessions = [];
            }
        }
        next.activityLog = appendActivity(next, targetPhase, reason, now);
        return { ok: true, state: next };
    }

    function parseShortcut(raw: unknown): PrivacyShortcutParts | null {
        if (typeof raw !== 'string') return null;
        const cleaned = raw.trim();
        if (!cleaned || cleaned.length > 48) return null;
        const tokens = cleaned.split('+').map(part => part.trim()).filter(Boolean);
        if (tokens.length < 2 || tokens.length > 4) return null;
        let altKey = false;
        let ctrlKey = false;
        let shiftKey = false;
        let metaKey = false;
        let keyToken = '';
        for (const token of tokens) {
            const lower = token.toLowerCase();
            if (lower === 'alt' || lower === 'option') altKey = true;
            else if (lower === 'ctrl' || lower === 'control') ctrlKey = true;
            else if (lower === 'shift') shiftKey = true;
            else if (lower === 'meta' || lower === 'cmd' || lower === 'command' || lower === 'super') metaKey = true;
            else if (keyToken) return null;
            else keyToken = token;
        }
        if (!keyToken || (!altKey && !ctrlKey && !metaKey)) return null;
        let key = '';
        let code = '';
        if (/^[a-z]$/i.test(keyToken)) {
            key = keyToken.toUpperCase();
            code = `Key${key}`;
        } else if (/^[0-9]$/.test(keyToken)) {
            key = keyToken;
            code = `Digit${key}`;
        } else if (/^f([1-9]|1[0-2])$/i.test(keyToken)) {
            key = keyToken.toUpperCase();
            code = key;
        } else {
            return null;
        }
        const mods: string[] = [];
        if (ctrlKey) mods.push('Ctrl');
        if (altKey) mods.push('Alt');
        if (metaKey) mods.push('Meta');
        if (shiftKey) mods.push('Shift');
        const canonical = `${mods.join('+')}+${key}`;
        if (RESERVED_SHORTCUTS.has(canonical)) return null;
        return { altKey, ctrlKey, shiftKey, metaKey, key, code, canonical };
    }

    function normalizeShortcut(raw: unknown): string {
        return parseShortcut(raw)?.canonical || DEFAULT_SHORTCUT;
    }

    function matchesShortcut(event: KeyboardEvent | Partial<KeyboardEvent>, shortcut: string): boolean {
        if (!event || event.repeat || event.isComposing || event.defaultPrevented) return false;
        const parsed = parseShortcut(shortcut);
        if (!parsed) return false;
        if (Boolean(event.altKey) !== parsed.altKey) return false;
        if (Boolean(event.ctrlKey) !== parsed.ctrlKey) return false;
        if (Boolean(event.shiftKey) !== parsed.shiftKey) return false;
        if (Boolean(event.metaKey) !== parsed.metaKey) return false;
        const evCode = typeof event.code === 'string' ? event.code : '';
        const evKey = typeof event.key === 'string' ? event.key.toUpperCase() : '';
        return evCode === parsed.code || evKey === parsed.key;
    }

    function formatShortcutFromEvent(event: KeyboardEvent | Partial<KeyboardEvent>): string | null {
        if (!event) return null;
        const key = String(event.key || '');
        if (!key || ['Control', 'Alt', 'Shift', 'Meta', 'Dead', 'Unidentified'].includes(key)) return null;
        let normalizedKey = '';
        if (typeof event.code === 'string' && /^Key([A-Z])$/.test(event.code)) {
            normalizedKey = event.code.slice(3);
        } else if (typeof event.code === 'string' && /^Digit([0-9])$/.test(event.code)) {
            normalizedKey = event.code.slice(5);
        } else if (/^[A-Za-z0-9]$/.test(key)) {
            normalizedKey = key.toUpperCase();
        } else if (/^F([1-9]|1[0-2])$/i.test(key)) {
            normalizedKey = key.toUpperCase();
        } else {
            return null;
        }
        const mods: string[] = [];
        if (event.ctrlKey) mods.push('Ctrl');
        if (event.altKey) mods.push('Alt');
        if (event.metaKey) mods.push('Meta');
        if (event.shiftKey) mods.push('Shift');
        const candidate = `${mods.join('+')}+${normalizedKey}`;
        return parseShortcut(candidate)?.canonical || null;
    }

    function sanitizeSettings(raw: unknown): PrivacySettings {
        const base = defaultSettings();
        if (!raw || typeof raw !== 'object') return base;
        const obj = raw as Record<string, unknown>;
        return {
            shortcut: normalizeShortcut(obj.shortcut),
            closeSidebarOnPrivacy: obj.closeSidebarOnPrivacy !== false,
            closeAuxiliaryWindowsOnRecording: obj.closeAuxiliaryWindowsOnRecording !== false,
            clearTempDataOnPrivacy: obj.clearTempDataOnPrivacy !== false,
            autoPauseOnPresentationStart: obj.autoPauseOnPresentationStart === true,
            redactApiKeys: obj.redactApiKeys !== false,
            redactPasswords: obj.redactPasswords !== false,
            redactEmails: obj.redactEmails !== false,
            redactPhones: obj.redactPhones !== false,
            redactSensitiveScreenRegions: obj.redactSensitiveScreenRegions !== false,
            updatedAt: Number.isFinite(Number(obj.updatedAt)) ? Math.max(0, Math.round(Number(obj.updatedAt))) : 0,
        };
    }

    const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
    const API_KEY_TOKEN_RE = /\b(?:gsk_[A-Za-z0-9_-]{10,}|sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;
    const BEARER_RE = /\b(Bearer\s+)(?!\[redacted)[A-Za-z0-9._~+/=-]{8,}/gi;
    const API_KEY_ASSIGN_RE = /((?:api[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|token)\s*[:=]\s*["']?)(?!\[REDACTED)([^\s"'`,;}{)(]{8,})(["']?)/gi;
    const PASSWORD_ASSIGN_RE = /((?:"password"|"passwd"|"pwd"|"passcode"|password|passwd|pwd|passcode)\s*[:=]\s*["']?)(?!\[REDACTED)([^\s"'`,;}{)]{3,})(["']?)/gi;
    const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
    const PHONE_INTL_RE = /(?<!\w)\+(?:[1-9]\d{0,2}[\s.-]?)(?:\(?\d{2,4}\)?[\s.-]?){2,4}\d{2,4}\b/g;
    const PHONE_LOCAL_RE = /(?<![\w./:-])(?:\(\d{3}\)\s*\d{3}[-.\s]\d{4}|\d{3}[-.\s]\d{3}[-.\s]\d{4})(?![\w./:-])/g;
    const SENSITIVE_QUERY_PARAM_RE = /^(?:token|access_token|refresh_token|api_?key|key|secret|password|passwd|pwd|auth|code|session|session_id|signature|sig)$/i;

    function redactSensitiveText(
        input: string,
        rawSettings?: Partial<PrivacySettings>,
    ): { text: string; counts: PrivacyRedactionCounts } {
        const counts: PrivacyRedactionCounts = { apiKeys: 0, passwords: 0, emails: 0, phones: 0, urls: 0, total: 0 };
        if (typeof input !== 'string' || !input) return { text: '', counts };
        const settings = sanitizeSettings({ ...defaultSettings(), ...(rawSettings || {}) });
        let out = input;

        if (settings.redactApiKeys) {
            out = out.replace(PRIVATE_KEY_RE, () => { counts.apiKeys++; return '[REDACTED_PRIVATE_KEY]'; });
            out = out.replace(API_KEY_TOKEN_RE, () => { counts.apiKeys++; return '[REDACTED_API_KEY]'; });
            out = out.replace(BEARER_RE, (_m, prefix: string) => { counts.apiKeys++; return `${prefix}[REDACTED_API_KEY]`; });
            out = out.replace(API_KEY_ASSIGN_RE, (_m, prefix: string, _val: string, suffix: string) => {
                counts.apiKeys++;
                return `${prefix}[REDACTED_API_KEY]${suffix}`;
            });
        }
        if (settings.redactPasswords) {
            out = out.replace(PASSWORD_ASSIGN_RE, (_m, prefix: string, _val: string, suffix: string) => {
                counts.passwords++;
                return `${prefix}[REDACTED_PASSWORD]${suffix}`;
            });
        }
        if (settings.redactEmails) {
            out = out.replace(EMAIL_RE, () => { counts.emails++; return '[REDACTED_EMAIL]'; });
        }
        if (settings.redactPhones) {
            out = out.replace(PHONE_INTL_RE, match => {
                const digits = match.replace(/\D/g, '');
                if (digits.length < 8 || digits.length > 15) return match;
                counts.phones++;
                return '[REDACTED_PHONE]';
            });
            out = out.replace(PHONE_LOCAL_RE, match => {
                const digits = match.replace(/\D/g, '');
                if (digits.length !== 10) return match;
                counts.phones++;
                return '[REDACTED_PHONE]';
            });
        }

        counts.total = counts.apiKeys + counts.passwords + counts.emails + counts.phones + counts.urls;
        return { text: out, counts };
    }

    function sanitizeUrlForAi(rawUrl: string): { url: string; redacted: boolean } {
        if (typeof rawUrl !== 'string' || !rawUrl.trim()) return { url: rawUrl, redacted: false };
        try {
            const parsed = new URL(rawUrl);
            let redacted = false;
            if (parsed.username || parsed.password) {
                parsed.username = '';
                parsed.password = '';
                redacted = true;
            }
            for (const key of [...parsed.searchParams.keys()]) {
                if (SENSITIVE_QUERY_PARAM_RE.test(key)) {
                    parsed.searchParams.set(key, '[REDACTED]');
                    redacted = true;
                }
            }
            if (parsed.hash && /(?:token|key|secret|password|auth)=/i.test(parsed.hash)) {
                parsed.hash = '';
                redacted = true;
            }
            return { url: redacted ? parsed.toString() : rawUrl, redacted };
        } catch {
            return { url: rawUrl, redacted: false };
        }
    }

    function addCounts(target: PrivacyRedactionCounts, delta: PrivacyRedactionCounts) {
        target.apiKeys += delta.apiKeys;
        target.passwords += delta.passwords;
        target.emails += delta.emails;
        target.phones += delta.phones;
        target.urls += delta.urls;
        target.total = target.apiKeys + target.passwords + target.emails + target.phones + target.urls;
    }

    const AI_REDACTED_ROUTES = new Set(['/solve', '/solve-vision', '/ask', '/journal', '/agent/plan', '/agent/tasks']);

    function redactPayloadForAi<T>(
        routePath: string,
        body: T,
        rawSettings?: Partial<PrivacySettings>,
    ): { sanitizedBody: T; counts: PrivacyRedactionCounts } {
        const counts: PrivacyRedactionCounts = { apiKeys: 0, passwords: 0, emails: 0, phones: 0, urls: 0, total: 0 };
        if (!body || typeof body !== 'object' || !AI_REDACTED_ROUTES.has(String(routePath || ''))) {
            return { sanitizedBody: body, counts };
        }
        const settings = sanitizeSettings({ ...defaultSettings(), ...(rawSettings || {}) });
        const skipKeys = new Set(['image', 'images', 'screenshot', 'dataUrl', 'context_fingerprint', 'task_id', 'session_id', 'grant_id']);

        const walk = (value: any, keyName = ''): any => {
            if (skipKeys.has(keyName)) return value;
            if (typeof value === 'string') {
                if (keyName === 'url' || keyName === 'page_url') {
                    const safeUrl = sanitizeUrlForAi(value);
                    if (safeUrl.redacted) counts.urls++;
                    counts.total = counts.apiKeys + counts.passwords + counts.emails + counts.phones + counts.urls;
                    return safeUrl.url;
                }
                if (value.startsWith('data:image/')) return value;
                const result = redactSensitiveText(value, settings);
                addCounts(counts, result.counts);
                return result.text;
            }
            if (Array.isArray(value)) return value.map(item => walk(item, keyName));
            if (value && typeof value === 'object') {
                const clone: Record<string, any> = {};
                for (const [k, v] of Object.entries(value)) {
                    clone[k] = walk(v, k);
                }
                return clone;
            }
            return value;
        };

        return { sanitizedBody: walk(body) as T, counts };
    }

    function collectSensitiveFieldRects(
        doc: Document,
        win?: Window,
    ): Array<{ x: number; y: number; width: number; height: number }> {
        if (!doc || typeof doc.querySelectorAll !== 'function') return [];
        const dpr = Number(win?.devicePixelRatio) > 0 ? Number(win!.devicePixelRatio) : 1;
        const viewW = Number(win?.innerWidth) > 0 ? Number(win!.innerWidth) : 1920;
        const viewH = Number(win?.innerHeight) > 0 ? Number(win!.innerHeight) : 1080;
        const selector = [
            'input[type="password"]',
            'input[type="email"]',
            'input[type="tel"]',
            'input[autocomplete^="cc-"]',
            'input[name*="password" i]',
            'input[name*="secret" i]',
            'input[name*="token" i]',
            'input[name*="api_key" i]',
            'input[name*="apikey" i]',
            'input[name*="cvv" i]',
            '[data-private]',
        ].join(',');
        const rects: Array<{ x: number; y: number; width: number; height: number }> = [];
        let nodes: NodeListOf<Element>;
        try {
            nodes = doc.querySelectorAll(selector);
        } catch {
            return [];
        }
        for (const el of nodes) {
            if (el.closest?.('#assistant-root,#assistant-journal,#assistant-agentic-root')) continue;
            if (typeof el.getBoundingClientRect !== 'function') continue;
            const rect = el.getBoundingClientRect();
            if (!rect || rect.width <= 0 || rect.height <= 0) continue;
            const left = Math.max(0, rect.left);
            const top = Math.max(0, rect.top);
            const right = Math.min(viewW, rect.right);
            const bottom = Math.min(viewH, rect.bottom);
            if (right <= left || bottom <= top) continue;
            rects.push({
                x: Math.floor(left * dpr),
                y: Math.floor(top * dpr),
                width: Math.ceil((right - left) * dpr),
                height: Math.ceil((bottom - top) * dpr),
            });
        }
        return rects;
    }

    async function redactScreenshotDataUrl(
        dataUrl: string,
        rects: Array<{ x: number; y: number; width: number; height: number }>,
    ): Promise<string> {
        if (!dataUrl || !dataUrl.startsWith('data:image/') || !Array.isArray(rects) || !rects.length) {
            return dataUrl;
        }
        if (typeof Image !== 'function' || typeof document === 'undefined' || typeof document.createElement !== 'function') {
            return dataUrl;
        }
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const pic = new Image();
            const timer = setTimeout(() => { pic.src = ''; reject(new Error('timeout')); }, 4000);
            pic.onload = () => { clearTimeout(timer); resolve(pic); };
            pic.onerror = () => { clearTimeout(timer); reject(new Error('decode')); };
            pic.src = dataUrl;
        });
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth || img.width;
        canvas.height = img.naturalHeight || img.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) return dataUrl;
        ctx.drawImage(img, 0, 0);
        ctx.fillStyle = '#111315';
        for (const rect of rects) {
            if (rect.width > 0 && rect.height > 0) {
                ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
            }
        }
        return canvas.toDataURL('image/png');
    }

    function getShareCapabilities(): {
        items: PrivacyCapabilityItem[];
        limitationNotice: string;
    } {
        return {
            items: [
                {
                    id: 'presentation-workspace',
                    label: 'Presentation Workspace lifecycle',
                    supported: true,
                    mode: 'automatic',
                    detail: 'Optional auto-pause when starting Presentation Workspace from the extension popup.',
                },
                {
                    id: 'browser-display-share',
                    label: 'In-extension screen share (getDisplayMedia)',
                    supported: true,
                    mode: 'automatic',
                    detail: 'Automatically pauses when started via Share Window / Tab and waits for manual restore when sharing ends.',
                },
                {
                    id: 'external-apps',
                    label: 'External apps (Teams, Zoom, Google Meet, OBS, OS recorders)',
                    supported: false,
                    mode: 'manual',
                    detail: 'Browser extensions cannot reliably detect external sharing or recording software. Use Start Recording Privacy Mode or the Share-Safe toggle/shortcut before recording or sharing.',
                },
                {
                    id: 'recording-privacy',
                    label: 'External screen recorders (OBS, Windows Snipping Tool / Game Bar, Camtasia, Loom)',
                    supported: false,
                    mode: 'manual',
                    detail: 'No universal browser API detects desktop recording software. Activate Recording Privacy Mode manually; no recording APIs are intercepted or altered.',
                },
            ],
            limitationNotice:
                'Chrome and Edge do not provide a universal API to detect third-party screen-sharing or recording software. '
                + 'Automatic pause applies only to supported in-extension sharing sessions (Presentation Workspace or Share Window / Tab). '
                + 'Activate Share-Safe Mode manually before sharing in Teams, Zoom, Meet, OBS, or OS recorders.',
        };
    }

    function formatPrivacyStatusLabel(state: Partial<PrivacyRuntimeState> | null | undefined): string {
        if (!state) return 'Normal Mode';
        if (state.phase === 'COLLABORATIVE_ACTIVE' || state.mode === 'collaborative' || state.collaborativeActive === true) {
            return 'Collaborative Mode';
        }
        if (!isPaused(state)) return 'Normal Mode';
        if (state.phase === 'PRIVACY_ACTIVATED' || state.phase === 'STOPPING_AI'
            || state.phase === 'CANCELLING_AUTOMATION' || state.phase === 'CLEARING_DATA') {
            return 'Pausing Assistant…';
        }
        if (state.phase === 'RESTORING_NORMAL') return 'Restoring Normal Mode…';
        if (state.recordingPrivacyActive || state.mode === 'recording') return 'Recording Privacy Mode';
        return state.shareSafeActive || state.mode === 'share-safe' ? 'Share-Safe Mode' : 'Privacy Mode';
    }

    const BrowserAssistantPrivacy = Object.freeze({
        STATE_KEY,
        SETTINGS_KEY,
        DEFAULT_SHORTCUT,
        TEMP_SENSITIVE_LOCAL_KEYS,
        TEMP_SENSITIVE_SESSION_KEYS,
        TEMP_SENSITIVE_SITE_SESSION_KEYS,
        PRESERVED_PREFERENCE_KEYS,
        defaultState,
        defaultSettings,
        isCollaborative,
        isFullPrivacyLocked,
        isRecordingPrivacy,
        isPaused,
        sanitizeState,
        sanitizeSettings,
        sanitizeSessions,
        sanitizeActivityLog,
        appendActivity,
        transitionState,
        parseShortcut,
        normalizeShortcut,
        matchesShortcut,
        formatShortcutFromEvent,
        redactSensitiveText,
        redactPayloadForAi,
        sanitizeUrlForAi,
        collectSensitiveFieldRects,
        redactScreenshotDataUrl,
        getShareCapabilities,
        formatPrivacyStatusLabel,
    });

    globalTarget.BrowserAssistantPrivacy = BrowserAssistantPrivacy;
    if (typeof module !== 'undefined' && module?.exports) {
        module.exports = BrowserAssistantPrivacy;
    }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
