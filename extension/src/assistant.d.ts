interface AssistantJournalTimer {
    path: string;
    deadline: number;
}

interface AssistantJournalTimerData {
    assistantJournalTimer?: AssistantJournalTimer;
    [key: string]: unknown;
}

interface AssistantMessage {
    action: string;
    targetTabId?: number;
    panelControl?: string;
    url?: string;
    path?: string;
    method?: string;
    body?: unknown;
    operation?: string;
    selector?: string;
    expected?: string;
    value?: string;
    prompt?: string;
    options?: string[];
    from?: number;
    to?: number;
    workspace?: string;
    token?: string;
    code?: string;
    targetFile?: string;
    language?: string;
    origins?: string[];
    origin?: string;
    tokenRequired?: boolean;
    mode?: string;
    reason?: string;
    shareSessionSource?: string;
    authorized?: boolean;
    confirmed?: boolean;
    closeAuxiliaryWindows?: boolean;
    scope?: string;
    settings?: Record<string, unknown>;
    source?: string;
    sessionId?: string;
    closeSidebar?: boolean;
    revision?: number;
    state?: unknown;
    screenHint?: unknown;
    settingsPatch?: Record<string, unknown>;
    command?: string;
    note?: { id?: string; title?: string; body?: string; tags?: string[] };
    noteId?: string;
    taskId?: string;
    config?: Record<string, unknown>;
    enabled?: boolean;
    label?: string;
    consentAccepted?: boolean;
}

interface AssistantMessageResponse {
    language?: string;
    kind?: string;
    complete?: boolean;
    activeFile?: string | null;
    projectFiles?: string[];
    workspaceFiles?: Record<string, string>;
    ok?: boolean;
    editor?: string;
    file?: string;
    needsActiveTab?: boolean;
    status?: number;
    error?: string;
    dataUrl?: string;
    images?: string[];
    value?: string;
    sources?: string[];
    editorSources?: string[];
    found?: boolean;
    retry?: boolean;
    started?: boolean;
    alreadyPassed?: boolean;
    done?: boolean;
    passed?: boolean;
    submitted?: boolean;
    saveUnconfirmed?: boolean;
    targetFile?: string;
    source?: string;
    data?: {
        request_id?: string;
        context_fingerprint?: string;
        results?: string;
        provider?: string;
        language?: string;
        code_reviewed?: boolean;
        answer_verified?: boolean;
        selection_set_verified?: boolean;
        version?: string;
        answer_agreement?: boolean;
        items?: unknown[];
        groq_configured?: boolean;
        vision_question_context?: boolean;
        vision_batching?: boolean;
        answer?: string;
        recognized_question?: string;
        page_chars?: number;
        screen_used?: boolean;
        history_turns?: number;
        model?: string;
        uncertain?: boolean;
        detail?: string | { code?: string; language?: string; message?: string; errors?: string[] }
            | { loc?: (string | number)[]; msg?: string }[];
        message?: string;
    };
}

interface AssistantTarget {
    authorized: boolean;
    id?: string;
    adapter?: string;
    pageTypes?: string[];
    submitPolicy?: string;
    userAuthorized?: boolean;
}
interface AssistantContext {
    authorizationVerified: boolean;
    target: AssistantTarget;
    page: { type: string; authorized: boolean };
    mode?: string;
}
interface AssistantOnlineIdeQuestion {
    title: string;
    text: string;
    workspace: string;
    solved: boolean;
    button: HTMLElement;
    targetFile?: string;
    targetFileAmbiguous?: boolean;
    targetFileUnsupported?: boolean;
}
interface AssistantBackendIdeQuestion {
    questionId: string;
    workspace: string;
    submitCommand: string;
    title: string;
    text: string;
    predefinedFiles: string[];
    targetFiles: string[];
    isBackend: boolean;
    url: string;
    savedAt: number;
}
interface AssistantBackendIdeInfo {
    workspace: string;
    questionId: string;
    kind: 'ccbp-ide' | 'ccbp-playground' | 'topin-ide';
}
interface AssistantBatch {
    title?: string;
    href?: string;
    [key: string]: unknown;
}
interface AssistantAutomationState {
    state: string;
    running: boolean;
    paused: boolean;
    runId: number;
    processed: Set<string>;
    deferredQuestions?: Set<string>;
    retriedDeferredQuestions?: Set<string>;
    completed: number;
    error: string;
    currentSignature: string;
    targetId?: string;
    batch?: AssistantBatch;
    pendingNavigation?: boolean;
    codingQuestionText?: string;
    waitingForInstructor?: boolean;
    singleQuestion?: boolean;
    selectOnly?: boolean;
}
interface AssistantJournalSession {
    path: string;
    mount(slot: HTMLElement): void;
    detach(): void;
    stop(): void;
    pause(): void;
    start(): void | Promise<void>;
    getState(): {
        state: string;
        completed: number;
        running?: boolean;
        paused?: boolean;
        message?: string;
        title?: string;
        submitting?: boolean;
    };
}
interface AssistantJournal extends Omit<AssistantJournalSession, 'path'> {
    current: AssistantJournalSession;
    opening: boolean;
    matches(): boolean;
    active?(): AssistantJournalSession;
    getStartLink?(): HTMLAnchorElement | null;
}
interface AssistantAceEditor {
    getValue(): string;
    getReadOnly(): boolean;
    session?: { getValue(): string };
    setValue(code: string, position: number): void;
}
interface AssistantCodeMirror {
    getValue(): string;
    getOption(name: string): unknown;
    setValue(code: string): void;
}
interface AssistantMonacoModel {
    getValue(): string;
    getFullModelRange(): object;
    isDisposed?(): boolean;
    uri?: { toString(): string };
}
interface AssistantMonacoEditor {
    getDomNode(): HTMLElement;
    getModel(): AssistantMonacoModel;
    getOption(option: number): unknown;
    pushUndoStop(): void;
    executeEdits(source: string, edits: { range: object; text: string }[]): void;
}
interface AssistantEditorElement extends HTMLTextAreaElement {
    env?: { editor?: AssistantAceEditor };
    CodeMirror?: AssistantCodeMirror;
}
interface Window {
    BrowserAssistantAnswerRequests: {
        failure(response: AssistantMessageResponse, fallback?: string): Error & { status?: number; code?: string };
        temporary(error: Error): boolean;
        run(options): Promise<AssistantMessageResponse>;
    };
    BrowserAssistantAutomationPolicy: {
        resolveTarget(location: Location, doc: Document): Omit<AssistantTarget, 'authorized'>;
        determineMode(context: AssistantContext): string;
        canExecute(action: string, context: AssistantContext): boolean;
        setAuthorizedOrigins?(origins: string[]): string[];
        getAuthorizedOrigins?(): string[];
        isUserAuthorizedOrigin?(location: Location | { href?: string; origin?: string }): boolean;
        getAdapter(id: string): any;
        registerAdapter(id, adapter): void;
        readonly targets: object[];
    };
    BrowserAssistantCoding: {
        getQuestion(doc: Document, locationOrPreferred?: Location | string | null): any;
        setPreferredLanguage?(doc: Document, preferredLanguage?: string | null): boolean;
        getOnlineIdeQuestion(doc: Document, location?: Location): AssistantOnlineIdeQuestion;
        getBackendIdeQuestion?(doc: Document, location?: Location, allowAnyQuestion?: boolean): AssistantBackendIdeQuestion | null;
        parseIdeUrl?(location?: Location): AssistantBackendIdeInfo | null;
        extractActiveIdeFilePath?(doc: Document): string;
        buildTerminalCreateCommand?(files: Record<string, string>, doNotModify?: string[]): string;
        getSubmit(doc: Document, question?): HTMLElement;
        getRun?(doc: Document): HTMLElement | null;
        getResult(doc: Document): string;
        getFailureFeedback(doc: Document): string;
        getDescriptionTab(doc: Document): HTMLElement;
        getDetectionError(): string;
    };
    BrowserAssistantCodingContext?: {
        capture(doc: Document, send: any, options?: any): Promise<any>;
        normalize(label: string): any;
        resolve(explicit: string, selected: any[], model: string, source: string): any;
        choose(doc: Document, allowPlain?: boolean): any;
        clean(node: Element): string;
        fingerprint(value: any): string;
        answerFormat(source: string, language: string, problem: string): string;
        assertResponse(data: any, context: any, results: any): void;
        editors: string;
    };
    BrowserAssistantCodingBatch: {
        rows(doc: Document): any[];
        openQuestion(selected): void;
        nextPage(doc: Document): HTMLElement;
        pageKey(doc: Document): string;
        pageRange(doc: Document): { start: number; end: number; total: number };
        getBackControl(doc: Document, listUrl: string): HTMLElement;
        getSaveBeforeLeaving(doc: Document): HTMLElement;
        matchesQuestion(candidate, question, listUrl?: string): boolean;
        courseFilterStep(doc: Document, step?: string): any;
    };
    BrowserAssistantQuestionVisuals: {
        nodes(question): Element[];
        fingerprint(question): string;
        capture(question, sendMessage): Promise<{images: string[]; fingerprint: string}>;
        requireBackend(apiRequest, imageCount?: number): Promise<void>;
    };
    BrowserAssistantJournal: AssistantJournal;
    BrowserAssistantJournalBusy?: boolean;
    BrowserAssistantJournalListShortcut?: boolean;
    BrowserAssistantJournalBoot?: boolean;
    BrowserAssistantAgenticPolicy?: {
        STORAGE_KEY: string;
        normalizeOrigin(rawUrl: string): string | null;
        listAllowedOrigins(): Promise<string[]>;
        isOriginAllowed(rawUrl: string): Promise<boolean>;
        grantOrigin(rawUrl: string): Promise<string[]>;
        revokeOrigin(rawUrl: string): Promise<string[]>;
        detectRestrictedContext(loc: Location, doc: Document): {
            restricted: boolean;
            reason: string;
            category: 'captcha' | 'proctoring' | 'credential_or_payment' | null;
        };
        canExecuteStep(step: {id: string; action: string; risk_tier: string; target_selector?: string | null}, options: {
            originAllowed: boolean;
            approvedStepIds: string[];
            restricted: {restricted: boolean; reason: string; category: string | null};
            targetElement?: Element | null;
        }): {allowed: boolean; requiresApproval?: boolean; reason?: string};
    };
    BrowserAssistantAgenticExtractor?: {
        extractSanitizedDomSnapshot(doc: Document, loc: Location, maxElements?: number): {
            url: string;
            origin: string;
            title: string;
            elements: {
                index: number;
                tag: string;
                type: string;
                role: string;
                label: string;
                selector: string | null;
                disabled: boolean;
                isSensitive: boolean;
            }[];
            textSummary: string;
            suspiciousHiddenSignals: number;
            injectionDetected?: boolean;
        };
        wrapUntrustedSnapshot(snapshot: unknown): string;
        redactScreenshotRegions(dataUrl: string, rects: {x: number; y: number; width: number; height: number}[]): Promise<string>;
    };
    BrowserAssistantAgenticExecutor?: {
        executeAuthorizedStep(step: any, opts: any): Promise<{
            ok: boolean;
            failure_class?: 'TRANSIENT_NETWORK' | 'STALE_ELEMENT' | 'VALIDATION_ERROR' | 'PERMISSION_DENIED' | 'USER_ABORT' | 'POLICY_BLOCKED' | 'CHANGED_WEBPAGE' | 'MISSING_EVIDENCE' | 'STALE_CONTEXT';
            error_message?: string;
            before_snapshot: Record<string, unknown>;
            after_snapshot: Record<string, unknown>;
        }>;
    };
    BrowserAssistantAgenticMonitor?: {
        mount(): Promise<void>;
        unmount(): void;
        enforcePrivacyPause?(): void;
        getSnapshot(): {mounted: boolean; open?: boolean; state: string; originAllowed: boolean; backendVerified?: boolean | null};
    };
    BrowserAssistantPrivacy?: {
        readonly STATE_KEY: string;
        readonly SETTINGS_KEY: string;
        readonly DEFAULT_SHORTCUT: string;
        readonly TEMP_SENSITIVE_LOCAL_KEYS: readonly string[];
        readonly TEMP_SENSITIVE_SESSION_KEYS: readonly string[];
        readonly TEMP_SENSITIVE_SITE_SESSION_KEYS: readonly string[];
        readonly PRESERVED_PREFERENCE_KEYS: readonly string[];
        defaultState(): any;
        defaultSettings(): any;
        isCollaborative?(state: any): boolean;
        isFullPrivacyLocked?(state: any): boolean;
        isRecordingPrivacy?(state: any): boolean;
        isPaused(state: any): boolean;
        sanitizeState(raw: unknown, options?: {recoverRestart?: boolean}): any;
        sanitizeSettings(raw: unknown): any;
        sanitizeSessions?(raw: unknown): any[];
        sanitizeActivityLog?(raw: unknown): any[];
        appendActivity?(state: any, event: string, detail: string, now?: number): any[];
        transitionState(current: any, targetPhase: string, options?: any): {ok: true; state: any} | {ok: false; error: string};
        parseShortcut(raw: unknown): any;
        normalizeShortcut(raw: unknown): string;
        matchesShortcut(event: KeyboardEvent | Partial<KeyboardEvent>, shortcut: string): boolean;
        formatShortcutFromEvent(event: KeyboardEvent | Partial<KeyboardEvent>): string | null;
        redactSensitiveText(input: string, settings?: any): {text: string; counts: any};
        redactPayloadForAi<T>(routePath: string, body: T, settings?: any): {sanitizedBody: T; counts: any};
        sanitizeUrlForAi(rawUrl: string): {url: string; redacted: boolean};
        collectSensitiveFieldRects(doc: Document, win?: Window): Array<{x: number; y: number; width: number; height: number}>;
        redactScreenshotDataUrl(dataUrl: string, rects: Array<{x: number; y: number; width: number; height: number}>): Promise<string>;
        getShareCapabilities(): {items: Array<{id: string; label: string; supported: boolean; mode: 'automatic' | 'manual'; detail: string}>; limitationNotice: string};
        formatPrivacyStatusLabel(state: any): string;
    };
    BrowserAssistantPrivateWorkspace?: {
        readonly PRIVATE_NOTES_KEY: string;
        readonly PRIVATE_WORKSPACE_WINDOW_KEY: string;
        readonly INTERRUPTED_TASKS_KEY: string;
        readonly PRIVATE_ONLY_KEYS: readonly string[];
        readonly SHARED_EXCLUDED_KEYS: readonly string[];
        readonly CAPTURE_DISCLOSURE: string;
        sanitizeNote(raw: unknown): any;
        sanitizeNotesList(raw: unknown): any[];
        upsertNote(existing: any[], draft: any): { notes: any[]; saved: any };
        deleteNoteById(existing: any[], id: string): any[];
        filterNotes(notes: any[], query: string): any[];
        buildSafeNoteExport(notes: any[]): string;
        createInterruptedTaskEntry(input: any): any;
        sanitizeInterruptedTasks(raw: unknown): any[];
        recordInterruptedTask(existing: any[], entry: any): any[];
        computeAiDedupeKey(routePath: string, body: unknown, tabId?: number | null): string;
        resolvePrivateWorkspaceBounds(displays?: any[], preferredPresentationDisplayId?: string): { left: number; top: number; width: number; height: number; displayId: string };
        defaultWindowState(): any;
        buildIsolationReport(params: { privateWindowState?: any; notesCount: number; privacyPaused: boolean }): any;
        containsPrivateDataLeak(payload: unknown, notes?: any[], tokens?: string[]): { leaked: boolean; reason: string };
    };
    ace?: { edit?(node: Element): AssistantAceEditor };
    EditorView?: { findFromDOM?(node: Element): { state?: { doc?: { length: number; toString(): string } }; dispatch?(tr: unknown): void } };
    CodeMirror?: { EditorView?: { findFromDOM?(node: Element): { state?: { doc?: { length: number; toString(): string } }; dispatch?(tr: unknown): void } } };
    monaco?: { editor?: {
        getEditors?(): AssistantMonacoEditor[];
        getModels?(): AssistantMonacoModel[];
        EditorOption?: { readOnly: number };
    } };
}

declare const module: { exports: unknown };
