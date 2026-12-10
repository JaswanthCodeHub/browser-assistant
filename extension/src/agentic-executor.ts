// Authorized browser action executor with pre/post verification, timeout, and abort handling.
(function () {
    interface ExecutionStep {
        id: string;
        action: 'observe' | 'extract' | 'query_model' | 'fill' | 'click' | 'navigate' | 'verify';
        description: string;
        target_selector?: string | null;
        target_url?: string | null;
        value_hint?: string | null;
        risk_tier: 'READ_ONLY' | 'STATE_MUTATING_SAFE' | 'EXTERNAL_OR_SUBMIT';
        expected_postcondition: string;
        max_retries?: number;
    }

    interface ExecuteOptions {
        doc: Document;
        loc: Location;
        expectedOrigin: string;
        originAllowed: boolean;
        approvedStepIds: string[];
        signal?: AbortSignal;
        timeoutMs?: number;
        onNavigate?: (url: string) => void;
    }

    function safeLocationUrl(loc: Location): string {
        return loc?.origin && loc.origin !== 'null'
            ? `${loc.origin}${loc.pathname || '/'}`
            : String(loc?.href || '').split(/[?#]/)[0];
    }

    function resolveUniqueElement(doc: Document, selector?: string | null): {element: Element | null; invalid?: boolean} {
        if (!selector || typeof selector !== 'string') return {element: null};
        let queried: NodeListOf<Element>;
        try {
            queried = doc.querySelectorAll(selector);
        } catch {
            return {element: null, invalid: true};
        }
        const matches = [...queried].filter(
            el => !el.closest('#assistant-root,#assistant-agentic-root,#assistant-journal,#assistant-automation-notice'),
        );
        if (matches.length !== 1) return {element: null};
        return {element: matches[0]};
    }

    function domDigest(doc: Document): string {
        const body = doc.body;
        if (!body) return '';
        const text = (body.textContent || '').replace(/\s+/g, ' ').trim();
        const inputs = [...body.querySelectorAll('input,textarea,select')]
            .map(el => (el as HTMLInputElement).value || (el as HTMLInputElement).checked || '')
            .join('|');
        return `${text.length}:${text.slice(0, 400)}:${inputs}`;
    }

    async function executeAuthorizedStep(step: ExecutionStep, opts: ExecuteOptions): Promise<{
        ok: boolean;
        failure_class?: 'TRANSIENT_NETWORK' | 'STALE_ELEMENT' | 'VALIDATION_ERROR' | 'PERMISSION_DENIED' | 'USER_ABORT' | 'POLICY_BLOCKED' | 'CHANGED_WEBPAGE' | 'MISSING_EVIDENCE' | 'STALE_CONTEXT';
        error_message?: string;
        before_snapshot: Record<string, unknown>;
        after_snapshot: Record<string, unknown>;
    }> {
        const policy = window.BrowserAssistantAgenticPolicy;
        const extractor = window.BrowserAssistantAgenticExtractor;
        const beforeUrl = safeLocationUrl(opts.loc);
        const beforeDigest = domDigest(opts.doc);
        const beforeSnapshot: Record<string, unknown> = {url: beforeUrl, digest: beforeDigest};

        if (opts.signal?.aborted) {
            return {
                ok: false,
                failure_class: 'USER_ABORT',
                error_message: 'Execution aborted by user.',
                before_snapshot: beforeSnapshot,
                after_snapshot: {url: beforeUrl},
            };
        }

        if (!opts.loc || opts.loc.origin !== opts.expectedOrigin) {
            return {
                ok: false,
                failure_class: 'PERMISSION_DENIED',
                error_message: 'Current page origin no longer matches authorized task origin.',
                before_snapshot: beforeSnapshot,
                after_snapshot: {url: beforeUrl},
            };
        }

        const restricted = policy.detectRestrictedContext(opts.loc, opts.doc);
        const resolvedTarget = step.target_selector ? resolveUniqueElement(opts.doc, step.target_selector) : {element: null};
        if (resolvedTarget.invalid) {
            return {
                ok: false,
                failure_class: 'VALIDATION_ERROR',
                error_message: `Invalid CSS target selector: ${step.target_selector}`,
                before_snapshot: beforeSnapshot,
                after_snapshot: {url: beforeUrl},
            };
        }
        const targetEl = resolvedTarget.element;
        const gate = policy.canExecuteStep(step, {
            originAllowed: opts.originAllowed,
            approvedStepIds: opts.approvedStepIds,
            restricted,
            targetElement: targetEl,
        });
        if (!gate.allowed) {
            return {
                ok: false,
                failure_class: restricted.restricted ? 'POLICY_BLOCKED' : 'PERMISSION_DENIED',
                error_message: gate.reason || 'Action is not authorized.',
                before_snapshot: beforeSnapshot,
                after_snapshot: {url: beforeUrl},
            };
        }

        const timeoutMs = Math.max(250, Math.min(30000, opts.timeoutMs ?? 10000));
        let timer: number | undefined;
        let timedOut = false;

        try {
            const timeoutPromise = new Promise<never>((_, reject) => {
                timer = window.setTimeout(() => {
                    timedOut = true;
                    reject(new Error(`Step ${step.id} timed out after ${timeoutMs}ms.`));
                }, timeoutMs);
            });
            const abortPromise = opts.signal
                ? new Promise<never>((_, reject) => {
                    if (opts.signal!.aborted) reject(new Error('Execution aborted by user.'));
                    opts.signal!.addEventListener('abort', () => reject(new Error('Execution aborted by user.')), {once: true});
                })
                : null;

            const work = (async () => {
                if (step.action === 'observe' || step.action === 'extract' || step.action === 'verify' || step.action === 'query_model') {
                    const snapshot = extractor.extractSanitizedDomSnapshot(opts.doc, opts.loc);
                    return {
                        ok: true,
                        before_snapshot: beforeSnapshot,
                        after_snapshot: {
                            url: snapshot.url,
                            digest: domDigest(opts.doc),
                            evidence_present: Boolean(snapshot.textSummary || snapshot.elements.length),
                            elements: snapshot.elements,
                            summary: snapshot.textSummary.slice(0, 1000),
                            suspiciousHiddenSignals: snapshot.suspiciousHiddenSignals,
                        },
                    };
                }

                if (step.action === 'navigate') {
                    if (!step.target_url) {
                        return {
                            ok: false,
                            failure_class: 'VALIDATION_ERROR' as const,
                            error_message: 'Navigation step requires an explicit target_url.',
                            before_snapshot: beforeSnapshot,
                            after_snapshot: {url: beforeUrl},
                        };
                    }
                    let dest: URL;
                    try {
                        dest = new URL(step.target_url);
                    } catch {
                        return {
                            ok: false,
                            failure_class: 'VALIDATION_ERROR' as const,
                            error_message: 'Navigation step requires a valid http/https target_url.',
                            before_snapshot: beforeSnapshot,
                            after_snapshot: {url: beforeUrl},
                        };
                    }
                    if (!['http:', 'https:'].includes(dest.protocol) || dest.origin !== opts.expectedOrigin) {
                        return {
                            ok: false,
                            failure_class: 'PERMISSION_DENIED' as const,
                            error_message: 'Cross-origin navigation outside authorized origin is blocked.',
                            before_snapshot: beforeSnapshot,
                            after_snapshot: {url: beforeUrl},
                        };
                    }
                    if (opts.onNavigate) opts.onNavigate(dest.href);
                    else opts.loc.assign(dest.href);
                    return {
                        ok: true,
                        before_snapshot: beforeSnapshot,
                        after_snapshot: {url: safeLocationUrl(opts.loc), target_url: dest.href},
                    };
                }

                if (!targetEl) {
                    return {
                        ok: false,
                        failure_class: 'STALE_ELEMENT' as const,
                        error_message: `Target element not found or ambiguous: ${step.target_selector || '(missing)'}`,
                        before_snapshot: beforeSnapshot,
                        after_snapshot: {url: beforeUrl, element_missing: true},
                    };
                }
                if (targetEl.matches(':disabled') || targetEl.getAttribute('aria-disabled') === 'true') {
                    return {
                        ok: false,
                        failure_class: 'STALE_ELEMENT' as const,
                        error_message: 'Target element is disabled.',
                        before_snapshot: beforeSnapshot,
                        after_snapshot: {url: beforeUrl},
                    };
                }

                if (step.action === 'fill') {
                    if (!(targetEl instanceof HTMLInputElement || targetEl instanceof HTMLTextAreaElement || targetEl instanceof HTMLSelectElement)) {
                        return {
                            ok: false,
                            failure_class: 'VALIDATION_ERROR' as const,
                            error_message: 'Target element is not an input, textarea, or select control.',
                            before_snapshot: beforeSnapshot,
                            after_snapshot: {url: beforeUrl},
                        };
                    }
                    const nextVal = String(step.value_hint ?? '');
                    targetEl.value = nextVal;
                    targetEl.dispatchEvent(new Event('input', {bubbles: true}));
                    targetEl.dispatchEvent(new Event('change', {bubbles: true}));
                    const retained = targetEl.value === nextVal;
                    return {
                        ok: retained,
                        failure_class: retained ? undefined : ('STALE_ELEMENT' as const),
                        error_message: retained ? undefined : 'Input value was overwritten or rejected by page.',
                        before_snapshot: beforeSnapshot,
                        after_snapshot: {
                            url: safeLocationUrl(opts.loc),
                            digest: domDigest(opts.doc),
                            value_retained: retained,
                            observed_value: nextVal,
                            dom_changed: domDigest(opts.doc) !== beforeDigest,
                        },
                    };
                }

                if (step.action === 'click') {
                    if (targetEl instanceof HTMLElement) {
                        targetEl.click();
                    } else {
                        targetEl.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true}));
                    }
                    await new Promise(resolve => window.setTimeout(resolve, 40));
                    const afterUrl = safeLocationUrl(opts.loc);
                    const afterDigest = domDigest(opts.doc);
                    return {
                        ok: true,
                        before_snapshot: beforeSnapshot,
                        after_snapshot: {
                            url: afterUrl,
                            url_changed: afterUrl !== beforeUrl,
                            dom_changed: afterDigest !== beforeDigest,
                        },
                    };
                }

                return {
                    ok: false,
                    failure_class: 'VALIDATION_ERROR' as const,
                    error_message: `Unsupported action: ${step.action}`,
                    before_snapshot: beforeSnapshot,
                    after_snapshot: {url: beforeUrl},
                };
            })();

            const racers: Promise<any>[] = [work, timeoutPromise];
            if (abortPromise) racers.push(abortPromise);
            return await Promise.race(racers);
        } catch (error) {
            return {
                ok: false,
                failure_class: opts.signal?.aborted ? 'USER_ABORT' : timedOut ? 'TRANSIENT_NETWORK' : 'STALE_ELEMENT',
                error_message: (error as Error)?.message || 'Step execution failed.',
                before_snapshot: beforeSnapshot,
                after_snapshot: {url: safeLocationUrl(opts.loc)},
            };
        } finally {
            if (timer !== undefined) window.clearTimeout(timer);
        }
    }

    window.BrowserAssistantAgenticExecutor = Object.freeze({
        executeAuthorizedStep,
    });
})();
