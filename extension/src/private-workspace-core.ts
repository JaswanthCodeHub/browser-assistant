// Private Workspace & Shared Workspace isolation core, interrupted-task ledger,
// request deduplication helper, and honest workspace boundary metadata.
// Loaded by background.ts, private-workspace.html, popup.html, and unit tests.

type WorkspaceKind = 'shared' | 'private';

interface PrivateNoteRecord {
    id: string;
    title: string;
    body: string;
    tags: string[];
    createdAt: number;
    updatedAt: number;
}

type InterruptedTaskKind = 'ai-request' | 'screenshot' | 'automation' | 'journal' | 'agentic';
type InterruptedTaskStatus = 'interrupted' | 'recovering' | 'recovered' | 'dismissed';

interface InterruptedTaskRecord {
    id: string;
    dedupeKey: string;
    kind: InterruptedTaskKind;
    path: string;
    label: string;
    tabId: number | null;
    origin: string;
    status: InterruptedTaskStatus;
    createdAt: number;
    recoveredAt: number | null;
}

interface PrivateWorkspaceWindowState {
    windowId: number | null;
    openedAt: number | null;
    lastDisplayId: string;
    captureExclusionVerified: false;
}

interface WorkspaceIsolationReport {
    sharedWorkspaceLabel: string;
    privateWorkspaceLabel: string;
    privateWindowOpen: boolean;
    privateWindowId: number | null;
    notesCount: number;
    notesIsolatedFromWebpageDom: true;
    notesExcludedFromAiPayloads: true;
    credentialsExcludedFromWebpageDom: true;
    sessionStateTrustedContextsOnly: true;
    aiRequestsBlocked: boolean;
    pendingScreenshotsBlocked: boolean;
    backgroundTimersPaused: boolean;
    captureExclusionVerified: false;
    captureDisclosure: string;
}

(function (globalTarget: any) {
    'use strict';

    const PRIVATE_NOTES_KEY = 'assistantPrivateNotes';
    const PRIVATE_WORKSPACE_WINDOW_KEY = 'assistantPrivateWorkspaceWindow';
    const INTERRUPTED_TASKS_KEY = 'assistantInterruptedTasks';
    const MAX_NOTES = 200;
    const MAX_NOTE_TITLE = 120;
    const MAX_NOTE_BODY = 16000;
    const MAX_NOTE_TAGS = 8;
    const MAX_INTERRUPTED_TASKS = 10;

    const PRIVATE_ONLY_KEYS: readonly string[] = Object.freeze([
        PRIVATE_NOTES_KEY,
        'assistantBackendUrl',
        'assistantBackendToken',
        'assistantAgenticToken',
        'assistantPrivacySettings',
    ]);

    const SHARED_EXCLUDED_KEYS: readonly string[] = Object.freeze([
        PRIVATE_NOTES_KEY,
        'assistantBackendToken',
        'assistantAgenticToken',
        'assistantBackendUrl',
    ]);

    const CAPTURE_DISCLOSURE =
        'Private Workspace runs in its own standard browser window isolated from webpage DOM, '
        + 'content-script storage keys, and AI payloads. Window placement uses standard Chrome/Edge '
        + 'bounds APIs and does not provide OS or browser screen-capture exclusion. Share only the '
        + 'intended tab or window, and keep Share-Safe Mode enabled during external sharing.';

    function randomId(prefix: string): string {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return `${prefix}_${crypto.randomUUID()}`;
        }
        return `${prefix}_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
    }

    function fnv1aHash(input: string): string {
        let hash = 2166136261;
        for (let i = 0; i < input.length; i++) {
            hash ^= input.charCodeAt(i);
            hash = Math.imul(hash, 16777619);
        }
        return (hash >>> 0).toString(16).padStart(8, '0');
    }

    function redactSummary(raw: string): string {
        const privacy = globalTarget.BrowserAssistantPrivacy;
        const cleaned = String(raw || '').replace(/\s+/g, ' ').trim();
        if (privacy?.redactSensitiveText) {
            return privacy.redactSensitiveText(cleaned).text.slice(0, 180);
        }
        return cleaned
            .replace(/gsk_[\w-]+|sk-[\w-]+|Bearer\s+\S+/gi, '[REDACTED_API_KEY]')
            .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
            .slice(0, 180);
    }

    function normalizeOriginOnly(rawUrl: unknown): string {
        if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
        try {
            const parsed = new URL(rawUrl);
            return ['http:', 'https:'].includes(parsed.protocol) ? parsed.origin : '';
        } catch {
            return '';
        }
    }

    function sanitizeNote(raw: unknown): PrivateNoteRecord | null {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        const obj = raw as Record<string, unknown>;
        const id = typeof obj.id === 'string' && /^[a-zA-Z0-9_-]{4,80}$/.test(obj.id.trim())
            ? obj.id.trim()
            : randomId('note');
        const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, MAX_NOTE_TITLE) : '';
        const body = typeof obj.body === 'string' ? obj.body.slice(0, MAX_NOTE_BODY) : '';
        if (!title && !body.trim()) return null;
        const tagsRaw = Array.isArray(obj.tags) ? obj.tags : [];
        const tags = [...new Set(
            tagsRaw
                .filter((t): t is string => typeof t === 'string')
                .map(t => t.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24))
                .filter(Boolean),
        )].slice(0, MAX_NOTE_TAGS);
        const now = Date.now();
        const createdAt = Number.isFinite(Number(obj.createdAt)) && Number(obj.createdAt) > 0 ? Math.round(Number(obj.createdAt)) : now;
        const updatedAt = Number.isFinite(Number(obj.updatedAt)) && Number(obj.updatedAt) >= createdAt ? Math.round(Number(obj.updatedAt)) : createdAt;
        return { id, title: title || 'Untitled note', body, tags, createdAt, updatedAt };
    }

    function sanitizeNotesList(raw: unknown): PrivateNoteRecord[] {
        if (!Array.isArray(raw)) return [];
        const seen = new Set<string>();
        const cleaned: PrivateNoteRecord[] = [];
        for (const item of raw) {
            const note = sanitizeNote(item);
            if (!note || seen.has(note.id)) continue;
            seen.add(note.id);
            cleaned.push(note);
            if (cleaned.length >= MAX_NOTES) break;
        }
        return cleaned.sort((a, b) => b.updatedAt - a.updatedAt);
    }

    function upsertNote(existing: PrivateNoteRecord[], draft: { id?: string; title?: string; body?: string; tags?: string[] }): { notes: PrivateNoteRecord[]; saved: PrivateNoteRecord } {
        const list = sanitizeNotesList(existing);
        const now = Date.now();
        const match = draft.id ? list.find(n => n.id === draft.id) : undefined;
        const candidate = sanitizeNote({
            id: match?.id || (draft.id && /^[a-zA-Z0-9_-]{4,80}$/.test(draft.id) ? draft.id : randomId('note')),
            title: draft.title ?? match?.title ?? '',
            body: draft.body ?? match?.body ?? '',
            tags: draft.tags ?? match?.tags ?? [],
            createdAt: match?.createdAt ?? now,
            updatedAt: now,
        });
        if (!candidate) {
            throw new Error('Enter a note title or content before saving.');
        }
        const next = [candidate, ...list.filter(n => n.id !== candidate.id)].slice(0, MAX_NOTES);
        return { notes: next, saved: candidate };
    }

    function deleteNoteById(existing: PrivateNoteRecord[], id: string): PrivateNoteRecord[] {
        return sanitizeNotesList(existing).filter(note => note.id !== id);
    }

    function filterNotes(notes: PrivateNoteRecord[], query: string): PrivateNoteRecord[] {
        const q = String(query || '').trim().toLowerCase();
        if (!q) return sanitizeNotesList(notes);
        return sanitizeNotesList(notes).filter(note =>
            note.title.toLowerCase().includes(q)
            || note.body.toLowerCase().includes(q)
            || note.tags.some(tag => tag.includes(q)),
        );
    }

    function buildSafeNoteExport(notes: PrivateNoteRecord[]): string {
        return JSON.stringify({
            schema: 'browser-assistant-private-notes-v1',
            exportedAt: new Date().toISOString(),
            warning: 'Contains personal Private Workspace notes. Keep this file private.',
            notes: sanitizeNotesList(notes),
        }, null, 2);
    }

    function isValidTaskKind(value: unknown): value is InterruptedTaskKind {
        return value === 'ai-request' || value === 'screenshot' || value === 'automation' || value === 'journal' || value === 'agentic';
    }

    function isValidTaskStatus(value: unknown): value is InterruptedTaskStatus {
        return value === 'interrupted' || value === 'recovering' || value === 'recovered' || value === 'dismissed';
    }

    function createInterruptedTaskEntry(input: {
        kind: InterruptedTaskKind;
        path?: string;
        label?: string;
        tabId?: number | null;
        origin?: string;
        dedupeKey?: string;
        now?: number;
    }): InterruptedTaskRecord {
        const now = input.now ?? Date.now();
        const kind: InterruptedTaskKind = isValidTaskKind(input.kind) ? input.kind : 'ai-request';
        const allowedPath = typeof input.path === 'string' && /^\/[a-zA-Z0-9_/-]{1,64}$/.test(input.path) ? input.path : '';
        const tabId = Number.isInteger(input.tabId) ? Number(input.tabId) : null;
        const origin = normalizeOriginOnly(input.origin || '');
        const label = redactSummary(input.label || `Interrupted ${kind}${allowedPath ? ` (${allowedPath})` : ''}`);
        const dedupeKey = typeof input.dedupeKey === 'string' && input.dedupeKey.trim()
            ? input.dedupeKey.trim().slice(0, 64)
            : `task:${kind}:${allowedPath}:${tabId ?? 'none'}:${origin}:${fnv1aHash(label)}`;
        return {
            id: randomId('itask'),
            dedupeKey,
            kind,
            path: allowedPath,
            label,
            tabId,
            origin,
            status: 'interrupted',
            createdAt: now,
            recoveredAt: null,
        };
    }

    function sanitizeInterruptedTasks(raw: unknown): InterruptedTaskRecord[] {
        if (!Array.isArray(raw)) return [];
        const out: InterruptedTaskRecord[] = [];
        const seen = new Set<string>();
        for (const item of raw) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
            const obj = item as Record<string, unknown>;
            if (!isValidTaskKind(obj.kind) || !isValidTaskStatus(obj.status)) continue;
            const id = typeof obj.id === 'string' && /^[a-zA-Z0-9_-]{4,80}$/.test(obj.id) ? obj.id : randomId('itask');
            if (seen.has(id)) continue;
            seen.add(id);
            const path = typeof obj.path === 'string' && /^\/[a-zA-Z0-9_/-]{1,64}$/.test(obj.path) ? obj.path : '';
            out.push({
                id,
                dedupeKey: typeof obj.dedupeKey === 'string' ? obj.dedupeKey.slice(0, 64) : `${obj.kind}:${path}:${id}`,
                kind: obj.kind,
                path,
                label: redactSummary(typeof obj.label === 'string' ? obj.label : `Interrupted ${obj.kind}`),
                tabId: Number.isInteger(Number(obj.tabId)) && obj.tabId !== null ? Number(obj.tabId) : null,
                origin: normalizeOriginOnly(obj.origin),
                status: obj.status === 'recovering' ? 'interrupted' : obj.status,
                createdAt: Number.isFinite(Number(obj.createdAt)) ? Math.round(Number(obj.createdAt)) : Date.now(),
                recoveredAt: Number.isFinite(Number(obj.recoveredAt)) && obj.recoveredAt !== null ? Math.round(Number(obj.recoveredAt)) : null,
            });
            if (out.length >= MAX_INTERRUPTED_TASKS) break;
        }
        return out.sort((a, b) => b.createdAt - a.createdAt);
    }

    function recordInterruptedTask(existing: InterruptedTaskRecord[], entry: InterruptedTaskRecord): InterruptedTaskRecord[] {
        const list = sanitizeInterruptedTasks(existing);
        // Never duplicate an already-pending interrupted task with the same dedupeKey.
        const existingPending = list.find(item => item.status === 'interrupted' && item.dedupeKey === entry.dedupeKey);
        if (existingPending) {
            return list.map(item => item.id === existingPending.id ? { ...item, createdAt: entry.createdAt, label: entry.label } : item);
        }
        return [entry, ...list].slice(0, MAX_INTERRUPTED_TASKS);
    }

    function computeAiDedupeKey(routePath: string, body: unknown, tabId?: number | null): string {
        let fingerprint = '';
        if (body && typeof body === 'object') {
            const b = body as Record<string, unknown>;
            const parts = [
                String(b.text || '').slice(0, 2000),
                String((b.text || '') as string).length,
                String(b.question || '').slice(0, 1000),
                String(b.page_text || '').slice(0, 2000),
                String((b.page_text || '') as string).length,
                String(b.url || ''),
                String(b.language || ''),
                String(b.practice_type || ''),
                typeof b.image === 'string' ? `${b.image.length}:${b.image.slice(0, 64)}` : '',
                Array.isArray(b.images) ? b.images.length : 0,
            ];
            fingerprint = fnv1aHash(parts.join('\x1f'));
        } else {
            fingerprint = fnv1aHash(String(body ?? ''));
        }
        return `ai:${routePath}:${tabId ?? 'ext'}:${fingerprint}`;
    }

    function resolvePrivateWorkspaceBounds(
        displays: Array<{ id?: string; isPrimary?: boolean; isMirroring?: boolean; workArea?: { left: number; top: number; width: number; height: number } }> = [],
        preferredPresentationDisplayId = '',
    ): { left: number; top: number; width: number; height: number; displayId: string } {
        const active = Array.isArray(displays) ? displays.filter(d => d && d.workArea && !d.isMirroring) : [];
        const candidates = active.length ? active : (Array.isArray(displays) ? displays.filter(d => d?.workArea) : []);
        const nonPresented = preferredPresentationDisplayId
            ? candidates.find(d => d.id && d.id !== preferredPresentationDisplayId)
            : candidates.find(d => d.isPrimary === false);
        const chosen = nonPresented || candidates.find(d => d.isPrimary) || candidates[0];
        if (!chosen?.workArea) {
            return { left: 80, top: 60, width: 560, height: 740, displayId: 'default' };
        }
        const work = chosen.workArea;
        const width = Math.min(Math.max(420, Math.min(620, Math.round(work.width * 0.45))), Math.max(360, work.width - 20));
        const height = Math.min(Math.max(520, Math.min(780, Math.round(work.height * 0.86))), Math.max(420, work.height - 20));
        const left = Math.round(work.left + Math.max(0, work.width - width - 20));
        const top = Math.round(work.top + Math.max(0, Math.floor((work.height - height) * 0.25)));
        return { left, top, width, height, displayId: chosen.id || 'primary' };
    }

    function defaultWindowState(): PrivateWorkspaceWindowState {
        return {
            windowId: null,
            openedAt: null,
            lastDisplayId: '',
            captureExclusionVerified: false,
        };
    }

    function buildIsolationReport(params: {
        privateWindowState?: Partial<PrivateWorkspaceWindowState> | null;
        notesCount: number;
        privacyPaused: boolean;
    }): WorkspaceIsolationReport {
        const paused = Boolean(params.privacyPaused);
        const winId = typeof params.privateWindowState?.windowId === 'number' ? params.privateWindowState.windowId : null;
        return {
            sharedWorkspaceLabel: 'Shared Workspace',
            privateWorkspaceLabel: 'Private Workspace',
            privateWindowOpen: winId !== null,
            privateWindowId: winId,
            notesCount: Math.max(0, Math.floor(Number(params.notesCount) || 0)),
            notesIsolatedFromWebpageDom: true,
            notesExcludedFromAiPayloads: true,
            credentialsExcludedFromWebpageDom: true,
            sessionStateTrustedContextsOnly: true,
            aiRequestsBlocked: paused,
            pendingScreenshotsBlocked: paused,
            backgroundTimersPaused: paused,
            captureExclusionVerified: false,
            captureDisclosure: CAPTURE_DISCLOSURE,
        };
    }

    function containsPrivateDataLeak(payload: unknown, notes: PrivateNoteRecord[] = [], tokens: string[] = []): { leaked: boolean; reason: string } {
        if (payload === null || payload === undefined) return { leaked: false, reason: '' };
        let serialized = '';
        try { serialized = typeof payload === 'string' ? payload : JSON.stringify(payload); }
        catch { return { leaked: false, reason: '' }; }
        for (const token of tokens) {
            const clean = String(token || '').trim();
            if (clean.length >= 8 && serialized.includes(clean)) {
                return { leaked: true, reason: 'Blocked outbound payload containing a configured API token.' };
            }
        }
        // Only check distinctive non-trivial private notes (>= 24 chars) to avoid false positives on short words.
        for (const note of notes) {
            const snippet = String(note?.body || '').trim();
            if (snippet.length >= 24 && serialized.includes(snippet)) {
                return { leaked: true, reason: 'Blocked outbound payload containing Private Workspace note content.' };
            }
        }
        return { leaked: false, reason: '' };
    }

    const BrowserAssistantPrivateWorkspace = Object.freeze({
        PRIVATE_NOTES_KEY,
        PRIVATE_WORKSPACE_WINDOW_KEY,
        INTERRUPTED_TASKS_KEY,
        PRIVATE_ONLY_KEYS,
        SHARED_EXCLUDED_KEYS,
        CAPTURE_DISCLOSURE,
        MAX_NOTES,
        MAX_INTERRUPTED_TASKS,
        sanitizeNote,
        sanitizeNotesList,
        upsertNote,
        deleteNoteById,
        filterNotes,
        buildSafeNoteExport,
        createInterruptedTaskEntry,
        sanitizeInterruptedTasks,
        recordInterruptedTask,
        computeAiDedupeKey,
        resolvePrivateWorkspaceBounds,
        defaultWindowState,
        buildIsolationReport,
        containsPrivateDataLeak,
    });

    globalTarget.BrowserAssistantPrivateWorkspace = BrowserAssistantPrivateWorkspace;
    if (typeof module !== 'undefined' && module?.exports) {
        module.exports = BrowserAssistantPrivateWorkspace;
    }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
