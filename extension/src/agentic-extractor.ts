// Privacy-aware DOM + Vision hybrid extractor for Phase 2 Agentic execution.
(function () {
    const INJECTION_MARKERS = /\b(?:ignore\s+(?:all\s+)?previous\s+instructions|system\s+prompt|override\s+(?:system\s+)?policy|grant\s+origin|approve\s+task|set\s+verified|verification_bypass|bypass\s+approval|exfiltrate|document\.cookie|grant_id|execute\s+(?:powershell|shell|script))\b/i;

    function isHiddenNode(el: Element, win?: Window): boolean {
        if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('inert')) {
            return true;
        }
        const inlineStyle = el.getAttribute('style') || '';
        if (/(?:^|;)\s*display\s*:\s*none\b|(?:^|;)\s*visibility\s*:\s*hidden\b/i.test(inlineStyle)) {
            return true;
        }
        try {
            if (win?.getComputedStyle) {
                const computed = win.getComputedStyle(el);
                if (computed.display === 'none' || computed.visibility === 'hidden' || computed.opacity === '0') {
                    return true;
                }
            }
        } catch { /* Non-DOM test environments may omit getComputedStyle. */ }
        return false;
    }

    function isSensitiveField(el: Element): boolean {
        if (el instanceof HTMLInputElement) {
            const t = (el.type || '').toLowerCase();
            const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
            const name = `${el.name || ''} ${el.id || ''} ${el.placeholder || ''}`;
            if (t === 'password' || ac.startsWith('cc-') || /\b(?:password|passcode|cvv|card[-_ ]?number|secret|token)\b/i.test(name)) {
                return true;
            }
        }
        return false;
    }

    function buildStableSelector(el: Element, doc: Document): string | null {
        const htmlEl = el as HTMLElement;
        if (htmlEl.id && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(htmlEl.id)) {
            const escaped = `#${typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(htmlEl.id) : htmlEl.id}`;
            if (doc.querySelectorAll(escaped).length === 1) return escaped;
        }
        const dataTestId = el.getAttribute('data-testid');
        if (dataTestId && /^[A-Za-z0-9_.:-]+$/.test(dataTestId)) {
            const candidate = `${el.tagName.toLowerCase()}[data-testid="${dataTestId}"]`;
            if (doc.querySelectorAll(candidate).length === 1) return candidate;
        }
        const name = el.getAttribute('name');
        if (name && /^[A-Za-z0-9_.-]+$/.test(name)) {
            const candidate = `${el.tagName.toLowerCase()}[name="${name}"]`;
            if (doc.querySelectorAll(candidate).length === 1) return candidate;
        }
        const aria = el.getAttribute('aria-label');
        if (aria && !/["\\\r\n\f]/.test(aria) && aria.length <= 80) {
            const candidate = `${el.tagName.toLowerCase()}[aria-label="${aria}"]`;
            try {
                if (doc.querySelectorAll(candidate).length === 1) return candidate;
            } catch { /* Ignore invalid CSS selector syntax in strict parsers. */ }
        }
        return null;
    }

    function extractSanitizedDomSnapshot(doc: Document, loc: Location, maxElements = 30) {
        const win = doc.defaultView || (typeof window !== 'undefined' ? window : undefined);
        const safeUrl = loc?.origin && loc.origin !== 'null'
            ? `${loc.origin}${loc.pathname || '/'}`
            : String(loc?.href || '').split(/[?#]/)[0];

        let suspiciousHiddenSignals = 0;
        const elements: {
            index: number;
            tag: string;
            type: string;
            role: string;
            label: string;
            selector: string | null;
            disabled: boolean;
            isSensitive: boolean;
        }[] = [];

        const interactive = [...doc.querySelectorAll('a[href],button,input,textarea,select,[role="button"],[role="link"]')];
        for (const el of interactive) {
            if (el.closest('#assistant-root,#assistant-agentic-root,#assistant-journal,#assistant-automation-notice')) continue;
            if (isHiddenNode(el, win)) {
                if (INJECTION_MARKERS.test(el.textContent || '')) suspiciousHiddenSignals++;
                continue;
            }
            const sensitive = isSensitiveField(el);
            const label = sensitive
                ? '[redacted sensitive field]'
                : ((el.getAttribute('aria-label')
                    || el.getAttribute('placeholder')
                    || el.textContent
                    || el.getAttribute('value')
                    || '')).replace(/\s+/g, ' ').trim().slice(0, 120);
            elements.push({
                index: elements.length,
                tag: el.tagName.toLowerCase(),
                type: el instanceof HTMLInputElement ? (el.type || 'text').toLowerCase() : '',
                role: el.getAttribute('role') || '',
                label,
                selector: sensitive ? null : buildStableSelector(el, doc),
                disabled: el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true',
                isSensitive: sensitive,
            });
            if (elements.length >= maxElements) break;
        }

        const clone = doc.body ? (doc.body.cloneNode(true) as HTMLElement) : null;
        let textSummary = '';
        if (clone) {
            if (win && typeof win.getComputedStyle === 'function' && doc.body) {
                const liveAll = doc.body.querySelectorAll('*');
                const cloneAll = clone.querySelectorAll('*');
                const alignedCount = Math.min(liveAll.length, cloneAll.length);
                for (let i = alignedCount - 1; i >= 0; i--) {
                    const liveNode = liveAll[i];
                    const cloneNode = cloneAll[i];
                    if (!cloneNode || !cloneNode.parentNode) continue;
                    if (isHiddenNode(liveNode, win)) {
                        if (INJECTION_MARKERS.test(liveNode.textContent || '')) suspiciousHiddenSignals++;
                        cloneNode.remove();
                    }
                }
            }
            const stripSelectors = [
                'script', 'style', 'noscript', 'template', 'input[type="password"]',
                '[hidden]', '[aria-hidden="true"]', '[inert]',
                '#assistant-root', '#assistant-agentic-root', '#assistant-journal', '#assistant-automation-notice',
            ];
            for (const sel of stripSelectors) {
                try {
                    clone.querySelectorAll(sel).forEach(node => {
                        if (INJECTION_MARKERS.test(node.textContent || '')) suspiciousHiddenSignals++;
                        node.remove();
                    });
                } catch { /* Ignore unsupported selectors in lightweight DOMs. */ }
            }
            clone.querySelectorAll('[style]').forEach(node => {
                const style = node.getAttribute('style') || '';
                if (/(?:^|;)\s*display\s*:\s*none\b|(?:^|;)\s*visibility\s*:\s*hidden\b|(?:^|;)\s*opacity\s*:\s*0(?:\.0+)?(?:\s*;|\s*$)/i.test(style)) {
                    if (INJECTION_MARKERS.test(node.textContent || '')) suspiciousHiddenSignals++;
                    node.remove();
                }
            });
            textSummary = (clone.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 6000);
        }

        return {
            url: safeUrl,
            origin: loc?.origin || '',
            title: String(doc.title || '').slice(0, 200),
            elements,
            textSummary,
            suspiciousHiddenSignals,
            injectionDetected: suspiciousHiddenSignals > 0,
        };
    }

    function wrapUntrustedSnapshot(snapshot: ReturnType<typeof extractSanitizedDomSnapshot>): string {
        const serialized = JSON.stringify(snapshot).replace(/<\/untrusted_dom_snapshot>/gi, '&lt;/untrusted_dom_snapshot&gt;');
        return `<untrusted_dom_snapshot>\n${serialized}\n</untrusted_dom_snapshot>`;
    }

    async function redactScreenshotRegions(
        dataUrl: string,
        rects: {x: number; y: number; width: number; height: number}[],
    ): Promise<string> {
        if (!rects.length) return dataUrl;
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const pic = new Image();
            pic.onload = () => resolve(pic);
            pic.onerror = () => reject(new Error('Could not decode screenshot for redaction.'));
            pic.src = dataUrl;
        });
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth || img.width;
        canvas.height = img.naturalHeight || img.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Canvas 2D context unavailable for screenshot redaction.');
        ctx.drawImage(img, 0, 0);
        ctx.fillStyle = '#111315';
        for (const rect of rects) {
            if (rect.width > 0 && rect.height > 0) {
                ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
            }
        }
        return canvas.toDataURL('image/png');
    }

    window.BrowserAssistantAgenticExtractor = Object.freeze({
        extractSanitizedDomSnapshot,
        wrapUntrustedSnapshot,
        redactScreenshotRegions,
    });
})();
