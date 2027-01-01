// Explicit per-origin authorization policy for Phase 2 Agentic V3 execution.
// Intentionally isolated from automation-policy.ts (never inherits website:${origin} FULL).
(function () {
    const STORAGE_KEY = 'assistantAgenticOrigins';

    function normalizeOrigin(rawUrl: string): string | null {
        try {
            const parsed = new URL(rawUrl);
            if (!['http:', 'https:'].includes(parsed.protocol)) return null;
            if (parsed.username || parsed.password) return null;
            return parsed.origin;
        } catch {
            return null;
        }
    }

    async function listAllowedOrigins(): Promise<string[]> {
        if (!chrome.storage?.local) return [];
        const saved = await chrome.storage.local.get([STORAGE_KEY]);
        const raw = Array.isArray(saved?.[STORAGE_KEY]) ? saved[STORAGE_KEY] : [];
        const normalized = new Set<string>();
        for (const item of raw) {
            if (typeof item === 'string') {
                const origin = normalizeOrigin(item);
                if (origin) normalized.add(origin);
            }
        }
        return [...normalized];
    }

    async function isOriginAllowed(rawUrl: string): Promise<boolean> {
        const origin = normalizeOrigin(rawUrl);
        if (!origin) return false;
        const allowed = await listAllowedOrigins();
        return allowed.includes(origin);
    }

    async function grantOrigin(rawUrl: string): Promise<string[]> {
        const origin = normalizeOrigin(rawUrl);
        if (!origin) throw new Error('Only plain http(s) origins can be authorized.');
        const current = await listAllowedOrigins();
        if (!current.includes(origin)) {
            current.push(origin);
            await chrome.storage.local.set({[STORAGE_KEY]: current});
        }
        return current;
    }

    async function revokeOrigin(rawUrl: string): Promise<string[]> {
        const origin = normalizeOrigin(rawUrl);
        const current = await listAllowedOrigins();
        const next = origin ? current.filter(item => item !== origin) : current;
        if (next.length !== current.length) {
            await chrome.storage.local.set({[STORAGE_KEY]: next});
        }
        return next;
    }

    function detectRestrictedContext(loc: Location, doc: Document): {
        restricted: boolean;
        reason: string;
        category: 'captcha' | 'proctoring' | 'credential_or_payment' | null;
    } {
        if (!doc) return {restricted: true, reason: 'Document unavailable.', category: 'proctoring'};
        const captchaSelector = [
            'iframe[src*="recaptcha"]',
            'iframe[src*="hcaptcha"]',
            'iframe[src*="turnstile"]',
            'iframe[src*="challenges.cloudflare.com"]',
            '.g-recaptcha',
            '.h-captcha',
            '.cf-turnstile',
            '[data-sitekey]',
            '[id*="captcha" i]',
            '[class*="captcha" i]',
        ].join(',');
        if (doc.querySelector(captchaSelector)) {
            return {
                restricted: true,
                reason: 'CAPTCHA or anti-bot challenge detected; automated interaction is prohibited.',
                category: 'captcha',
            };
        }
        const hostAndPath = `${loc?.hostname || ''} ${loc?.pathname || ''}`;
        const titleAndHeading = `${doc.title || ''} ${(doc.querySelector('h1,h2')?.textContent || '')}`;
        if (/\b(?:proctor|proctored|respondus|honorlock|examity|lockdown[- ]?browser|graded[- ]?exam|final[- ]?exam|certification[- ]?exam)\b/i.test(`${hostAndPath} ${titleAndHeading}`)) {
            return {
                restricted: true,
                reason: 'Proctored or graded examination context detected; Agentic execution is disabled.',
                category: 'proctoring',
            };
        }
        const sensitiveSelector = 'input[type="password"],input[autocomplete*="cc-"],select[autocomplete*="cc-"],input[autocomplete*="password"]';
        if (doc.querySelector(sensitiveSelector)) {
            return {
                restricted: false,
                reason: 'Sensitive credential or payment fields detected; filling or submitting these fields is blocked.',
                category: 'credential_or_payment',
            };
        }
        return {restricted: false, reason: '', category: null};
    }

    function canExecuteStep(
        step: {
            id: string;
            action: string;
            risk_tier: string;
            target_selector?: string | null;
        },
        options: {
            originAllowed: boolean;
            approvedStepIds: string[];
            restricted: ReturnType<typeof detectRestrictedContext>;
            targetElement?: Element | null;
        },
    ): {allowed: boolean; requiresApproval?: boolean; reason?: string} {
        if (!options.originAllowed) {
            return {allowed: false, reason: 'Origin has not been explicitly opted in for Agentic actions.'};
        }
        if (options.restricted.restricted) {
            return {allowed: false, reason: options.restricted.reason};
        }
        if (!options.approvedStepIds.includes(step.id)) {
            return {
                allowed: false,
                requiresApproval: true,
                reason: `Step ${step.id} (${step.risk_tier}) awaits explicit user approval.`,
            };
        }
        if (options.targetElement && (options.targetElement instanceof HTMLInputElement || options.targetElement instanceof HTMLSelectElement || options.targetElement instanceof HTMLTextAreaElement)) {
            const type = options.targetElement instanceof HTMLInputElement ? (options.targetElement.type || '').toLowerCase() : '';
            const autocomplete = (options.targetElement.getAttribute('autocomplete') || '').trim().toLowerCase();
            const fieldMeta = `${options.targetElement.getAttribute('name') || ''} ${options.targetElement.getAttribute('id') || ''}`.toLowerCase();
            if (
                type === 'password'
                || autocomplete.includes('cc-')
                || autocomplete.endsWith('password')
                || autocomplete === 'one-time-code'
                || /\b(?:pass(?:word|phrase|wd)?|cvv|cvc|card[_-]?num|ccnum|iban|ssn|secret|token|api[_-]?key|otp)\b/.test(fieldMeta)
            ) {
                return {allowed: false, reason: 'Automated entry into password or payment fields is blocked.'};
            }
        }
        if (step.risk_tier === 'EXTERNAL_OR_SUBMIT' && options.restricted.category === 'credential_or_payment') {
            return {allowed: false, reason: 'Submissions on credential or payment pages are blocked.'};
        }
        return {allowed: true};
    }

    window.BrowserAssistantAgenticPolicy = Object.freeze({
        STORAGE_KEY,
        normalizeOrigin,
        listAllowedOrigins,
        isOriginAllowed,
        grantOrigin,
        revokeOrigin,
        detectRestrictedContext,
        canExecuteStep,
    });
})();
