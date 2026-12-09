// Passive, default-dormant ERP submission & deadline monitor.
// Exits with zero DOM scraping or network messages unless assistantErpEnabled === true
// and location.origin is explicitly opted in inside chrome.storage.local.assistantErpOrigins.
(function () {
    interface ErpCandidateItem {
        title: string;
        subject: string;
        due_at: string | null;
        deadline: string | null;
        status: string;
        url: string;
        assignment_id?: string;
    }

    const STATUS_RE = /\b(submitted|turned\s*in|completed|graded|pending|overdue|late|missing|due|not\s*submitted|unsubmitted)\b/i;
    const DATE_HINT_RE = /\b(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?Z?)?|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{4}(?:\s+\d{1,2}:\d{2}(?:\s*[AP]M)?)?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4}(?:\s+\d{1,2}:\d{2}(?:\s*[AP]M)?)?|\d{1,2}[/-]\d{1,2}[/-]\d{2,4}(?:\s+\d{1,2}:\d{2}(?:\s*[AP]M)?)?)\b/i;

    let observer: MutationObserver | null = null;
    let debounceTimer: number | undefined;
    let lastPayloadDigest = '';

    function stripUrl(rawUrl: string, baseHref: string): string {
        try {
            const u = new URL(rawUrl, baseHref);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') return baseHref.split(/[?#]/)[0];
            return `${u.origin}${u.pathname || '/'}`;
        } catch {
            return String(baseHref || '').split(/[?#]/)[0];
        }
    }

    function isHiddenOrSensitive(el: Element): boolean {
        if (el.closest('#assistant-root,#assistant-agentic-root,#assistant-journal,#assistant-automation-notice')) return true;
        if ((el as HTMLElement).hidden || el.getAttribute('aria-hidden') === 'true') return true;
        if (el.querySelector('input[type="password"],input[autocomplete^="cc-"]')) return true;
        return false;
    }

    function extractText(el: Element | null | undefined): string {
        return (el?.textContent || '').replace(/\s+/g, ' ').trim();
    }

    function extractErpSubmissionsFromDom(doc: Document, loc: Location): ErpCandidateItem[] {
        if (!doc?.body || !loc) return [];
        const baseHref = loc.href || '';
        const cleanPageUrl = stripUrl(baseHref, baseHref);
        const candidates = doc.querySelectorAll(
            '[data-erp-submission],[data-assignment-id],tr[data-assignment],.erp-submission-row,.assignment-row,article.assignment,.ig-row,.timeline-event-list-item,table tbody tr,[role="row"],li[class*="assignment"],div[class*="assignment"],div[class*="submission"]',
        );
        const items: ErpCandidateItem[] = [];
        const seen = new Set<string>();
        const visitedElements = new Set<Element>();

        for (const row of candidates) {
            if (isHiddenOrSensitive(row)) continue;
            if ([...visitedElements].some(parent => parent !== row && parent.contains(row))) continue;
            const hasExplicitMarkers = Boolean(
                row.matches('[data-erp-submission],[data-assignment-id],tr[data-assignment],.erp-submission-row,.assignment-row,article.assignment,table tbody tr'),
            );
            const rowFullText = extractText(row);
            if (!hasExplicitMarkers && (!DATE_HINT_RE.test(rowFullText) || !STATUS_RE.test(rowFullText))) continue;
            const cells = [...row.querySelectorAll('td,[role="cell"],[role="gridcell"],[data-erp-title],[data-erp-subject],[data-erp-due],[data-erp-status],.course-name,[class*="course"],[class*="subject"],[class*="deadline"],[class*="due"],[class*="status"]')];
            const explicitTitle = extractText(row.querySelector('[data-erp-title],.assignment-title,a,h2,h3,h4'));
            const explicitSubject = extractText(row.querySelector('[data-erp-subject],.assignment-subject,.course-name'));
            const explicitDueEl = row.querySelector('[data-erp-due],.assignment-deadline,time[datetime]');
            const explicitDue = explicitDueEl?.getAttribute('datetime') || explicitDueEl?.getAttribute('data-due') || extractText(explicitDueEl);
            const explicitStatus = extractText(row.querySelector('[data-erp-status],.assignment-status,.submission-status'));

            let title = explicitTitle;
            let subject = explicitSubject;
            let due = explicitDue;
            let status = explicitStatus;

            if (cells.length >= 2) {
                const cellTexts = cells.map(c => extractText(c)).filter(Boolean);
                if (!title) title = cellTexts[0] || '';
                const remainder = cellTexts.filter(txt => txt !== title);
                for (const txt of remainder) {
                    if (!due && DATE_HINT_RE.test(txt)) {
                        due = txt;
                    } else if (!status && STATUS_RE.test(txt)) {
                        status = txt;
                    } else if (!subject) {
                        subject = txt;
                    }
                }
            }
            if (!subject) subject = 'General';

            if (!due) {
                const match = DATE_HINT_RE.exec(extractText(row));
                if (match) due = match[1];
            }
            if (!status) {
                const sm = STATUS_RE.exec(extractText(row));
                status = sm ? sm[1] : 'Pending';
            }

            if (!title || title.length < 2) continue;
            if (/^(assignment|title|subject|deadline|due|status)$/i.test(title) && row.tagName === 'TR') continue;

            const linkEl = row.querySelector('a[href]') as HTMLAnchorElement | null;
            const itemUrl = linkEl?.href ? stripUrl(linkEl.href, baseHref) : cleanPageUrl;
            const assignmentId = row.getAttribute('data-assignment-id') || row.getAttribute('data-erp-submission') || undefined;
            const dedupe = `${assignmentId || ''}|${subject.toLowerCase()}|${title.toLowerCase()}`;
            if (seen.has(dedupe)) continue;
            seen.add(dedupe);
            visitedElements.add(row);

            items.push({
                title: title.slice(0, 300),
                subject: subject.slice(0, 200),
                due_at: due ? due.slice(0, 120) : null,
                deadline: due ? due.slice(0, 120) : null,
                status: status.slice(0, 80),
                url: itemUrl,
                ...(assignmentId ? {assignment_id: assignmentId.slice(0, 120)} : {}),
            });
            if (items.length >= 100) break;
        }
        return items;
    }

    async function isCurrentOriginErpAllowed(): Promise<boolean> {
        if (!chrome.storage?.local || !window.location?.origin) return false;
        const saved = await chrome.storage.local.get(['assistantErpEnabled', 'assistantErpOrigins']).catch(() => null);
        if (!saved || saved.assistantErpEnabled !== true) return false;
        const origins = Array.isArray(saved.assistantErpOrigins) ? saved.assistantErpOrigins : [];
        return origins.includes(window.location.origin.toLowerCase());
    }

    async function syncNow(force = false): Promise<{ok: boolean; syncedCount: number}> {
        if (!(await isCurrentOriginErpAllowed())) return {ok: false, syncedCount: 0};
        const items = extractErpSubmissionsFromDom(document, window.location);
        if (!items.length && !force) return {ok: true, syncedCount: 0};
        const digest = JSON.stringify(items);
        if (!force && digest === lastPayloadDigest) return {ok: true, syncedCount: 0};
        lastPayloadDigest = digest;
        const res = await chrome.runtime.sendMessage({
            action: 'erp:sync',
            origin: window.location.origin,
            url: stripUrl(window.location.href, window.location.href),
            items,
        }).catch(() => ({ok: false}));
        return {ok: Boolean(res?.ok), syncedCount: items.length};
    }

    function scheduleSync() {
        if (debounceTimer !== undefined) window.clearTimeout(debounceTimer);
        debounceTimer = window.setTimeout(() => {
            void syncNow(false);
        }, 700);
    }

    async function reconcileObserver() {
        const allowed = await isCurrentOriginErpAllowed();
        if (!allowed) {
            observer?.disconnect();
            observer = null;
            return;
        }
        if (!observer && document.body) {
            observer = new MutationObserver(() => scheduleSync());
            observer.observe(document.body, {childList: true, subtree: true, characterData: true});
        }
        await syncNow(true);
    }

    chrome.storage?.local?.onChanged?.addListener(changes => {
        if ('assistantErpEnabled' in changes || 'assistantErpOrigins' in changes) {
            lastPayloadDigest = '';
            void reconcileObserver();
        }
    });

    chrome.runtime?.onMessage?.addListener((msg, _sender, sendResponse) => {
        if (msg?.action === 'erp:scanTab') {
            void syncNow(true).then(sendResponse).catch(err => sendResponse({ok: false, error: (err as Error)?.message}));
            return true;
        }
        return false;
    });

    window.BrowserAssistantErpMonitor = Object.freeze({
        extractErpSubmissionsFromDom,
        syncNow,
    });

    void reconcileObserver();
})();
