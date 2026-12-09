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

    const KNOWN_STATUS_RE = /\b(not\s+(?:yet\s+)?submitted|unsubmitted|not\s+turned\s+in|incomplete|not\s+completed|not\s+graded|not\s+published|unpublished|submitted|turned\s*in|completed|graded|result\s+published|evaluated|done|verified|pending|ongoing|upcoming|overdue|past\s*due|missed|late|missing|due\s+soon|due|open|active)\b/i;
    const DATE_PATTERN_SRC = String.raw`(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?Z?)?|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{4}(?:,?\s+\d{1,2}:\d{2}(?:\s*[AP]M)?)?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4}(?:\s+\d{1,2}:\d{2}(?:\s*[AP]M)?)?|\d{1,2}[/-]\d{1,2}[/-]\d{2,4}(?:,?\s+\d{1,2}:\d{2}(?:\s*[AP]M)?)?)`;
    const DATE_HINT_RE = new RegExp(`\\b${DATE_PATTERN_SRC}\\b`, 'i');
    const DUE_PREFIXED_DATE_RE = new RegExp(`(?:^|\\b)(?:due(?:\\s*date)?|deadline|submit\\s*by|closes?)[:\\s-]+${DATE_PATTERN_SRC}`, 'i');
    const NON_DEADLINE_PREFIX_RE = /^(?:starts?|start\s*date|opens?|submissions?\s+open|due\s+in\b|in\s+\d+\s+(?:minute|hour|day|week)s?)/i;
    const TYPE_PILL_RE = /^(?:(?:file\s+upload|quiz|reflective\s+journal|reflective\s+essay|simple\s+assessment|assignment|lab|project|exam|test)(?:\s+\d+)?|\d+)$/i;
    const COURSE_CODE_RE = /^[A-Z]{1,6}[- ]?\d{2,4}[A-Z0-9-]*$/;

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

    function extractLeafParts(el: Element | null | undefined): string[] {
        if (!el) return [];
        const parts: string[] = [];
        for (const child of el.querySelectorAll('p,span,strong,a,h2,h3,h4,small,div')) {
            const hasBlockChild = [...child.children].some(c => /^(P|DIV|SPAN|STRONG|A|H2|H3|H4|SMALL|UL|LI)$/i.test(c.tagName));
            if (hasBlockChild) continue;
            const txt = extractText(child);
            if (txt && !parts.includes(txt)) parts.push(txt);
        }
        if (parts.length) return parts;
        const raw = extractText(el);
        return raw ? [raw] : [];
    }

    function extractCleanTitle(container: Element | null | undefined): string {
        if (!container) return '';
        const explicit = container.querySelector('[data-erp-title],.assignment-title,a,h2,h3,h4');
        if (explicit) {
            const txt = extractText(explicit);
            if (txt && !(explicit.tagName === 'SPAN' && TYPE_PILL_RE.test(txt))) return txt;
        }
        const primaryPara = container.querySelector('p');
        if (primaryPara) {
            const pTxt = extractText(primaryPara);
            if (pTxt) return pTxt;
        }
        const parts = extractLeafParts(container).filter(p => !TYPE_PILL_RE.test(p));
        return parts[0] || extractText(container);
    }

    function formatSubjectParts(parts: string[]): string {
        const clean = parts.map(p => p.trim()).filter(Boolean);
        if (!clean.length) return 'General';
        if (clean.length === 1) return clean[0];
        if (clean.length === 2) {
            const [first, second] = clean;
            if (COURSE_CODE_RE.test(second) && !first.includes(second)) {
                return `${first} (${second})`;
            }
            if (COURSE_CODE_RE.test(first) && !second.includes(first)) {
                return `${second} (${first})`;
            }
        }
        return clean.join(' ');
    }

    function extractCleanSubject(container: Element | null | undefined): string {
        if (!container) return '';
        const explicit = container.querySelector('[data-erp-subject],.assignment-subject,.course-name');
        if (explicit) {
            const txt = extractText(explicit);
            if (txt) return txt;
        }
        return formatSubjectParts(extractLeafParts(container));
    }

    function sanitizeDeadlineCandidate(raw: string): string | null {
        const txt = String(raw || '').replace(/\s+/g, ' ').trim();
        if (!txt || NON_DEADLINE_PREFIX_RE.test(txt)) return null;
        if (/^(?:-|—|n\/a|na|tbd|none)$/i.test(txt)) return null;
        const prefixed = DUE_PREFIXED_DATE_RE.exec(txt);
        if (prefixed) return prefixed[1];
        const plain = DATE_HINT_RE.exec(txt);
        return plain ? plain[1] : null;
    }

    type HeaderRole = 'title' | 'subject' | 'start' | 'due' | 'points' | 'status' | 'action' | 'other';

    function getTableColumnRoles(row: Element): HeaderRole[] | null {
        const table = row.closest('table');
        if (!table) return null;
        const headerCells = [...table.querySelectorAll('thead tr th, thead tr td')];
        if (!headerCells.length) return null;
        return headerCells.map(cell => {
            const label = extractText(cell).toLowerCase();
            if (/^(?:assessment|title|assignment|task|name)\b/.test(label)) return 'title';
            if (/^(?:subject|course|module)\b/.test(label)) return 'subject';
            if (/\b(?:start|opens?)\b/.test(label) && !/\bdue\b/.test(label)) return 'start';
            if (/\b(?:due|deadline|closes?|submit\s*by)\b/.test(label)) return 'due';
            if (/\b(?:points?|marks?|score|pts)\b/.test(label)) return 'points';
            if (/\b(?:status|state)\b/.test(label)) return 'status';
            if (/\b(?:action|actions?)\b/.test(label)) return 'action';
            return 'other';
        });
    }

    function extractStatusFromCard(card: Element): string {
        const explicitEl = card.querySelector('[data-erp-status],.assignment-status,.submission-status,.badge,span[class*="rounded-full"]');
        if (explicitEl) {
            const txt = extractText(explicitEl);
            if (txt) {
                const known = KNOWN_STATUS_RE.exec(txt);
                return known ? known[1] : txt;
            }
        }
        const badgeSpans = [...card.querySelectorAll('span,div')].filter(el => {
            if (el.children.length > 1) return false;
            const t = extractText(el);
            return Boolean(t && t.length <= 40 && KNOWN_STATUS_RE.test(t));
        });
        if (badgeSpans.length) {
            const m = KNOWN_STATUS_RE.exec(extractText(badgeSpans[0]));
            if (m) return m[1];
        }
        const cardMatch = KNOWN_STATUS_RE.exec(extractText(card));
        return cardMatch ? cardMatch[1] : 'Unknown';
    }

    function extractDueFromCard(card: Element): string {
        const explicitDueEl = card.querySelector('[data-erp-due],.assignment-deadline');
        if (explicitDueEl) {
            const val = explicitDueEl.getAttribute('datetime') || explicitDueEl.getAttribute('data-due') || extractText(explicitDueEl);
            const clean = sanitizeDeadlineCandidate(val);
            if (clean) return clean;
        }
        const cardParts = extractLeafParts(card);
        for (const part of cardParts) {
            if (NON_DEADLINE_PREFIX_RE.test(part)) continue;
            const prefixed = DUE_PREFIXED_DATE_RE.exec(part);
            if (prefixed) return prefixed[1];
        }
        const prefixedWhole = DUE_PREFIXED_DATE_RE.exec(extractText(card));
        if (prefixedWhole) return prefixedWhole[1];

        for (const timeEl of card.querySelectorAll('time')) {
            const txt = extractText(timeEl);
            const dtAttr = timeEl.getAttribute('datetime') || '';
            const parentTxt = extractText(timeEl.parentElement);
            if (NON_DEADLINE_PREFIX_RE.test(parentTxt)) continue;
            const clean = sanitizeDeadlineCandidate(dtAttr || txt);
            if (clean) return clean;
        }
        return '';
    }

    function inferAssignmentId(el: Element, rawAnchorHref: string): string | undefined {
        const attrId = el.getAttribute('data-assignment-id') || el.getAttribute('data-erp-submission');
        if (attrId) return attrId;
        if (rawAnchorHref) {
            const m = /\/(?:assessments|reflective-journal|assign)\/([a-zA-Z0-9_-]{6,64})(?:\/|$)/.exec(rawAnchorHref);
            if (m && !/^(?:assessments|submissions|gradebook|dashboard|overview)$/i.test(m[1])) {
                return m[1];
            }
        }
        return undefined;
    }

    function extractErpSubmissionsFromDom(doc: Document, loc: Location): ErpCandidateItem[] {
        if (!doc?.body || !loc) return [];
        const baseHref = loc.href || '';
        const cleanPageUrl = stripUrl(baseHref, baseHref);
        const candidates = doc.querySelectorAll(
            '[data-erp-submission],[data-assignment-id],tr[data-assignment],.erp-submission-row,.assignment-row,article.assignment,.ig-row,.timeline-event-list-item,.assignment-card,table tbody tr,[role="row"],li[class*="assignment"],div[class*="assignment"],div[class*="submission"]',
        );
        const items: ErpCandidateItem[] = [];
        const seen = new Set<string>();
        const visitedElements = new Set<Element>();

        const pushItem = (
            el: Element,
            title: string,
            subject: string,
            due: string,
            status: string,
        ) => {
            const cleanTitle = title.replace(/\s+/g, ' ').trim();
            const cleanSubject = (subject || 'General').replace(/\s+/g, ' ').trim() || 'General';
            const cleanStatus = (status || 'Unknown').replace(/\s+/g, ' ').trim() || 'Unknown';
            if (!cleanTitle || cleanTitle.length < 2) return false;
            if (/^(assignment|title|subject|deadline|due|status|assessment|start|points|action)$/i.test(cleanTitle) && el.tagName === 'TR') {
                return false;
            }
            const linkEl = el.querySelector('a[href*="/modules/"], a[href*="/assign"]') as HTMLAnchorElement | null || el.querySelector('a[href]') as HTMLAnchorElement | null;
            const rawHref = linkEl?.getAttribute('href') || linkEl?.href || '';
            const itemUrl = rawHref ? stripUrl(rawHref, baseHref) : cleanPageUrl;
            const assignmentId = inferAssignmentId(el, rawHref);
            const dedupe = `${assignmentId || ''}|${cleanSubject.toLowerCase()}|${cleanTitle.toLowerCase()}`;
            if (seen.has(dedupe)) return false;
            seen.add(dedupe);
            visitedElements.add(el);
            items.push({
                title: cleanTitle.slice(0, 300),
                subject: cleanSubject.slice(0, 200),
                due_at: due ? due.slice(0, 120) : null,
                deadline: due ? due.slice(0, 120) : null,
                status: cleanStatus.slice(0, 80),
                url: itemUrl,
                ...(assignmentId ? {assignment_id: assignmentId.slice(0, 120)} : {}),
            });
            return true;
        };

        for (const row of candidates) {
            if (isHiddenOrSensitive(row)) continue;
            if ([...visitedElements].some(parent => parent !== row && parent.contains(row))) continue;
            const hasExplicitMarkers = Boolean(
                row.matches('[data-erp-submission],[data-assignment-id],tr[data-assignment],.erp-submission-row,.assignment-row,article.assignment,table tbody tr,.assignment-card,.timeline-event-list-item'),
            );
            const rowFullText = extractText(row);
            if (!hasExplicitMarkers && (!DATE_HINT_RE.test(rowFullText) || !KNOWN_STATUS_RE.test(rowFullText))) continue;

            const roles = row.tagName === 'TR' ? getTableColumnRoles(row) : null;
            const directTds = row.tagName === 'TR' ? [...row.children].filter(c => c.tagName === 'TD') : [];

            let title = '';
            let subject = '';
            let due = '';
            let status = '';

            if (roles && directTds.length >= 2 && (roles.includes('due') || roles.includes('title') || roles.includes('status'))) {
                for (let idx = 0; idx < directTds.length && idx < roles.length; idx++) {
                    const role = roles[idx];
                    const cell = directTds[idx];
                    if (role === 'title' && !title) {
                        title = extractCleanTitle(cell);
                    } else if (role === 'subject' && !subject) {
                        subject = extractCleanSubject(cell);
                    } else if (role === 'due' && !due) {
                        const cellVal = cell.querySelector('[data-erp-due],time[datetime]')?.getAttribute('datetime') || extractText(cell);
                        due = sanitizeDeadlineCandidate(cellVal) || '';
                    } else if (role === 'status' && !status) {
                        status = extractText(cell) || 'Unknown';
                    }
                }
                if (!title) title = extractCleanTitle(directTds[0]);
                if (!subject && directTds[1] && (!roles[1] || roles[1] === 'other')) {
                    subject = extractCleanSubject(directTds[1]);
                }
                if (!status) status = 'Unknown';
            } else {
                const cells = [...row.querySelectorAll('td,[role="cell"],[role="gridcell"],[data-erp-title],[data-erp-subject],[data-erp-due],[data-erp-status],.course-name,[class*="course"],[class*="subject"],[class*="deadline"],[class*="due"],[class*="status"]')];
                title = extractText(row.querySelector('[data-erp-title],.assignment-title,a,h2,h3,h4'));
                subject = extractText(row.querySelector('[data-erp-subject],.assignment-subject,.course-name'));
                const explicitDueEl = row.querySelector('[data-erp-due],.assignment-deadline,time[datetime],time');
                const rawExplicitDue = explicitDueEl?.getAttribute('datetime') || explicitDueEl?.getAttribute('data-due') || extractText(explicitDueEl);
                due = rawExplicitDue ? (sanitizeDeadlineCandidate(rawExplicitDue) || '') : '';
                status = extractText(row.querySelector('[data-erp-status],.assignment-status,.submission-status'));

                if (cells.length >= 2) {
                    const cellTexts = cells.map(c => extractText(c)).filter(Boolean);
                    if (!title) title = cellTexts[0] || '';
                    const remainder = cellTexts.filter(txt => txt !== title);
                    for (const txt of remainder) {
                        if (!due && !NON_DEADLINE_PREFIX_RE.test(txt) && DATE_HINT_RE.test(txt)) {
                            due = sanitizeDeadlineCandidate(txt) || '';
                        } else if (!status && KNOWN_STATUS_RE.test(txt)) {
                            const sm = KNOWN_STATUS_RE.exec(txt);
                            status = sm ? sm[1] : txt;
                        } else if (!subject && !DATE_HINT_RE.test(txt) && !KNOWN_STATUS_RE.test(txt)) {
                            subject = txt;
                        }
                    }
                }
                if (!due) due = extractDueFromCard(row);
                if (!status) {
                    const sm = KNOWN_STATUS_RE.exec(rowFullText);
                    status = sm ? sm[1] : 'Unknown';
                }
            }

            pushItem(row, title, subject, due, status);
            if (items.length >= 100) break;
        }

        // Support Tailwind/SPA Grid View cards (e.g., SIDUS /modules/assessments/assessments grid cards)
        if (items.length < 100) {
            const gridCards = doc.querySelectorAll('div.grid > div, [role="grid"] > div');
            for (const card of gridCards) {
                if (isHiddenOrSensitive(card)) continue;
                if ([...visitedElements].some(v => v === card || v.contains(card) || card.contains(v))) continue;
                if (card.tagName === 'BUTTON' || card.querySelector('button[type="button"].group')) continue;
                const heading = card.querySelector('h2,h3,h4');
                if (!heading) continue;
                const cardText = extractText(card);
                const hasAssessmentSignal = Boolean(
                    card.querySelector('.font-mono,span[class*="rounded-full"]') ||
                    DUE_PREFIXED_DATE_RE.test(cardText) ||
                    KNOWN_STATUS_RE.test(cardText),
                );
                if (!hasAssessmentSignal) continue;

                const title = extractText(heading);
                const codeChip = extractText(card.querySelector('.font-mono'));
                const subjectNameEl = heading.parentElement?.querySelector('p');
                const subjectName = extractText(subjectNameEl);
                const subject = formatSubjectParts([subjectName, codeChip]);
                const status = extractStatusFromCard(card);
                const due = extractDueFromCard(card);

                pushItem(card, title, subject, due, status);
                if (items.length >= 100) break;
            }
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

    let spaHooksAttached = false;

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
        if (!spaHooksAttached && typeof window.addEventListener === 'function') {
            spaHooksAttached = true;
            window.addEventListener('popstate', () => scheduleSync());
            window.addEventListener('hashchange', () => scheduleSync());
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
