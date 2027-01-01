// Coding detection is separate from the existing MCQ adapters.
(function () {
    const visible = element => element.getClientRects().length > 0 && !element.closest('#assistant-root');
    const text = element => (element?.innerText || element?.textContent || '').trim();
    const editorSelector = '.monaco-editor,.ace_editor,.CodeMirror,.cm-editor,textarea[data-code-editor],textarea[name="code"],textarea[id="code"],textarea[name="source"],textarea[aria-label*="code" i],[contenteditable="true"][role="textbox"]';
    let detectionError = '';
    let editorSequence = 0;
    const editorIds = new WeakMap();
    function unavailable(message) { detectionError = message; return null; }
    function isReadOnly(editor) {
        return editor.matches('[readonly],[disabled],[aria-readonly="true"],.ace_read-only,.cm-readonly')
            || Boolean(editor.querySelector('textarea[readonly],textarea[disabled],[contenteditable="false"][role="textbox"]'));
    }
    function chooseEditor(editors, doc) {
        const editable = editors.filter(editor => !isReadOnly(editor));
        if (editable.length === 1) return editable[0];
        // Example inputs/outputs can themselves be Ace editors. The solution
        // editor has its own Run/Submit controls; never choose by size or order.
        const candidates = editable.filter(editor => {
            for (let scope = editor.parentElement; scope && scope !== doc.body; scope = scope.parentElement) {
                if (editable.filter(candidate => scope.contains(candidate)).length !== 1) break;
                const actions = [...scope.querySelectorAll('button,[role="button"]')].filter(visible);
                if (actions.some(action => /^(run|run code|compile\s*&?\s*run|run tests?|submit|submit code|submit solution|save\s*&\s*next|save and next)$/i.test(text(action)))) return true;
            }
            return false;
        });
        return candidates.length === 1 ? candidates[0] : null;
    }
    function selectorFor(editor) {
        if (!editorIds.has(editor)) editorIds.set(editor, `editor-${++editorSequence}`);
        const id = editorIds.get(editor);
        editor.setAttribute('data-browser-assistant-editor', id);
        return `[data-browser-assistant-editor="${id}"]`;
    }
    // Some practice pages use generated CSS classes and plain text labels.
    // Find the Description pane by its visible content, keeping editor/sidebar text out.
    function findDescription(doc, editor, hint = null) {
        const anchors = [...doc.querySelectorAll('h1,h2,h3,h4,p,span,div,button,[role="tab"]')]
            .filter(element => visible(element) && /^(description|(?:sample\s+)?output\s*:?|(?:sample\s+)?input\s*:?)$/i.test(text(element)));
        for (const anchor of anchors) {
            for (let region = anchor.parentElement; region && region !== doc.body; region = region.parentElement) {
                if (region.contains(editor) || region.querySelector('#assistant-root')) break;
                if (hint && !region.contains(hint)) continue;
                const content = text(region);
                const hasOutputHeading = [...region.querySelectorAll('h1,h2,h3,h4,h5,h6,p,span,div,strong,b')]
                    .some(node => /^(?:sample\s+)?output\s*:?$/i.test(text(node)));
                if ((hasOutputHeading || /sample\s+output|output\s*:/i.test(content)) && /write a program|given\b|you are given|implement\b|print\b|return\b/i.test(content)
                    && content.length >= 40 && content.length <= 30000) return region;
            }
        }
        return null;
    }

    function descriptionText(description) {
        // Read-only Ace examples contain hidden input/measurement text and
        // line-number gutters. Only their rendered source lines are examples.
        for (const editor of description.querySelectorAll('.ace_editor')) {
            const lines = [...editor.querySelectorAll('.ace_text-layer .ace_line,.ace_line')];
            if (lines.length) {
                const pre = description.ownerDocument.createElement('pre');
                pre.textContent = lines.map(line => line.textContent || '').join('\n');
                editor.replaceWith(pre);
            }
        }
        for (const node of description.querySelectorAll('.ace_text-input,.ace_gutter,.ace_gutter-layer,.ace_scrollbar,.ace_tooltip,[hidden]')) node.remove();
        const removeLayoutIndent = node => {
            for (const child of [...node.childNodes]) {
                if (child.nodeType === 3 && /^[\t \r\n]*[\r\n][\t \r\n]*$/.test(child.textContent || '')
                    && !child.parentElement?.closest('pre,code')) child.remove();
                else if (child.nodeType === 1) removeLayoutIndent(child);
            }
        };
        removeLayoutIndent(description);
        // A detached clone loses innerText's layout line breaks. Keep the line
        // structure of examples and the distinction between headings and prose.
        description.querySelectorAll('br').forEach(node => node.replaceWith('\n'));
        const blocks = 'article,blockquote,div,dl,dt,dd,h1,h2,h3,h4,h5,h6,li,p,pre,section,tr';
        for (const node of description.querySelectorAll(blocks)) {
            if (node.parentElement?.closest('pre')) continue;
            node.before('\n');
            node.after('\n');
        }
        // Do not trim spaces from the last sample: some pattern tasks
        // explicitly require a space after every star, including the last one.
        return (description.textContent || '').replace(/^\n+|\n+$/g, '');
    }
    const aliases = { python: 'python', python3: 'python', py: 'python', py3: 'python', javascript: 'javascript', js: 'javascript', jsx: 'javascript', 'node.js': 'javascript', nodejs: 'javascript', typescript: 'typescript', ts: 'typescript', tsx: 'typescript', java: 'java', 'c++': 'cpp', 'gnu c++': 'cpp', 'gcc c++': 'cpp', 'g++': 'cpp', cpp: 'cpp', c_cpp: 'cpp', c: 'c', 'c#': 'csharp', csharp: 'csharp', go: 'go', golang: 'go', rust: 'rust', kotlin: 'kotlin', php: 'php', sql: 'sql', sqlite: 'sql', sqlite3: 'sql', postgres: 'sql', postgresql: 'sql', mysql: 'sql', tsql: 'sql', 't-sql': 'sql', mssql: 'sql', oracle: 'sql', plsql: 'sql', ruby: 'ruby', swift: 'swift', scala: 'scala', r: 'r', dart: 'dart', bash: 'bash', shell: 'bash', html: 'html', css: 'css' };
    function parseLanguage(label) {
        const value = String(label || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
            .replace(/^(?:selected )?language\s*:\s*/, '');
        // Portal dropdowns use both "JavaScript" and versioned Node.js
        // runtime names. Match the WHOLE label, not arbitrary page/code text.
        if (/^(?:javascript|js|node\.?js)(?:\s+v?\d+(?:\.\d+)*|\s*\(\s*(?:node\.?js\s*)?v?\d+(?:\.\d+)*\s*\)|\s*\(\s*node\.?js\s*\))?$/.test(value)) return 'javascript';
        if (/^javascript\s*\(\s*node\.?js\s+v?\d+(?:\.\d+)*\s*\)$/.test(value)) return 'javascript';
        const name = value.replace(/\s*\([^\n]*\)\s*$/, '').replace(/\s*(?:gnu\+\+|v)?\d[\w.-]*\s*$/, '').trim();
        return aliases[value] || aliases[name] || null;
    }
    function findLanguage(doc, editor) {
        const controls = [...doc.querySelectorAll('[data-code-language],[data-language],select,[role="combobox"]')].filter(node => visible(node)
            && !node.closest('[role="listbox"],[role="option"],#assistant-root'));
        const selectOptionText = control => control.selectedOptions?.[0]?.textContent
            || [...(control.options || [])].find(o => o.selected || o.hasAttribute?.('selected'))?.textContent;
        const selected = new Set(controls.map(control => parseLanguage(control.dataset.codeLanguage || control.dataset.language || selectOptionText(control) || text(control))
            || parseLanguage(control.getAttribute('aria-label')) || parseLanguage(control.getAttribute('title'))).filter(Boolean));
        if (selected.size === 1) return [...selected][0];
        if (selected.size > 1) return null;
        // Search the editor's nearest toolbar/container before considering wider ancestors.
        for (let scope = editor.parentElement; scope && scope !== doc.body; scope = scope.parentElement) {
            const labels = [...scope.querySelectorAll('span,div,button,p')].filter(element => visible(element)
                && !element.closest(editorSelector) && !element.closest('[role="option"],[role="listbox"],pre,code,option'));
            const languages = new Set(labels.map(element => parseLanguage(text(element))).filter(Boolean));
            if (languages.size) return languages.size === 1 ? [...languages][0] : null;
        }
        return parseLanguage(editor.getAttribute('data-mode-id') || editor.dataset?.codeLanguage || editor.dataset?.language || '');
    }
    function setPreferredLanguage(doc, preferredLanguage) {
        const target = parseLanguage(preferredLanguage);
        if (!target || target === 'web') return false;
        const webProject = ['htmlEditor', 'cssEditor', 'javascriptEditor'].every(id => doc.getElementById(id)?.matches('.ace_editor'))
            && ['HTML', 'CSS', 'JAVASCRIPT'].every(name => doc.querySelector(`[data-testid="${name}"]`));
        if (webProject) return false;
        const selects = [...doc.querySelectorAll('select:not(:disabled)')].filter(node => visible(node) && !node.closest('#assistant-root'));
        for (const select of selects) {
            const options = [...(select.options || [])];
            const langOptions = options.filter(opt => parseLanguage(opt.textContent || opt.value));
            if (langOptions.length < 2) continue;
            const current = parseLanguage(select.selectedOptions?.[0]?.textContent || options.find(o => o.selected || o.hasAttribute?.('selected'))?.textContent || select.value);
            if (current === target) return false;
            const match = langOptions.find(opt => parseLanguage(opt.textContent || opt.value) === target);
            if (match) {
                const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
                if (setter) setter.call(select, match.value);
                else select.value = match.value;
                match.selected = true;
                select.dispatchEvent(new Event('input', { bubbles: true }));
                select.dispatchEvent(new Event('change', { bubbles: true }));
                return true;
            }
        }
        return false;
    }
    function getQuestion(doc, preferredLanguage = null) {
        detectionError = '';
        const editors = [...doc.querySelectorAll(editorSelector)].filter(node => visible(node) && !node.parentElement?.closest(editorSelector));
        if (!editors.length) return unavailable(`CODE-EDITOR: No supported visible editor found (${doc.querySelectorAll('iframe').length} embedded frames).`);
        const editor = chooseEditor(editors, doc);
        if (!editor) return unavailable(`CODE-EDITORS: Found ${editors.length} visible editors, but no unique editable solution editor with Run/Submit controls.`);
        const primaryDescription = '#codingQuestionInfoContainer,[data-coding-question]';
        const regions = [...doc.querySelectorAll(primaryDescription + ',.problem-statement,.problem-description,[class*="problemDescription"],[class*="ProblemDescription"],[class*="questionDescription"],[class*="QuestionDescription"],[class*="problem-panel"],[class*="question-panel"]')]
            .filter(element => visible(element) && !element.contains(editor));
        const markedRegion = regions.find(element => element.matches(primaryDescription));
        let splitPane = null;
        if (!markedRegion && !regions.length) {
            const proseLength = node => {
                const copy = node.cloneNode(true);
                copy.querySelectorAll('button,select,input,textarea,[role="button"],[role="combobox"],[role="status"]').forEach(el => el.remove());
                return text(copy).length;
            };
            for (let scope = editor.parentElement; scope && scope !== doc.body; scope = scope.parentElement) {
                const candidate = [...scope.children].find(child => visible(child) && !child.contains(editor) && !child.closest('#assistant-root') && proseLength(child) >= 40);
                if (candidate) { splitPane = candidate; break; }
            }
        }
        const region = markedRegion || findDescription(doc, editor, regions[0]) || regions[0]
            || [...doc.querySelectorAll('main,article')].find(element => visible(element) && !element.contains(editor))
            || splitPane;
        if (!region || text(region).length < 20) return unavailable('CODE-DESCRIPTION: Editor found, but the problem description could not be identified.');
        const webProject = ['htmlEditor', 'cssEditor', 'javascriptEditor'].every(id => doc.getElementById(id)?.matches('.ace_editor'))
            && ['HTML', 'CSS', 'JAVASCRIPT'].every(name => doc.querySelector(`[data-testid="${name}"]`));
        let language = webProject ? 'web' : findLanguage(doc, editor);
        if (!language && typeof preferredLanguage === 'string' && preferredLanguage.trim()) {
            const controls = [...doc.querySelectorAll('[data-code-language],[data-language],select,[role="combobox"]')].filter(node => {
                if (!visible(node) || node.closest('[role="listbox"],[role="option"],#assistant-root')) return false;
                if (node.matches('[data-code-language],[data-language]')) return true;
                if (node.tagName === 'SELECT') {
                    return [...(node.options || [])].some(opt => Boolean(parseLanguage(opt.textContent || opt.value)));
                }
                return Boolean(parseLanguage(text(node)) || parseLanguage(node.getAttribute('aria-label')));
            });
            if (!controls.length) language = parseLanguage(preferredLanguage);
        }
        // Require an explicit language; do not overwrite an editor using a guessed default.
        if (!language) return unavailable('CODE-LANGUAGE: Editor and description found, but the selected language is missing or ambiguous.');
        const description = region.cloneNode(true);
        const originals = [...region.querySelectorAll('*')];
        const copies = [...description.querySelectorAll('*')];
        originals.forEach((node, index) => {
            const style = doc.defaultView?.getComputedStyle?.(node);
            if (node.hasAttribute('hidden') || style?.display === 'none' || style?.visibility === 'hidden') copies[index].remove();
        });
        for (const node of description.querySelectorAll('button,[role="tab"],script,style')) node.remove();
        for (const node of [...description.querySelectorAll('*')].reverse()) {
            if (/^(solved|in progress|not attempted)$/i.test(text(node))) node.remove();
        }
        const statuses = [...region.querySelectorAll('span,div,p')].filter(node => visible(node)
            && !node.children.length && /^(solved|in progress|not attempted)$/i.test(text(node)));
        const problemStatus = statuses.length === 1 ? text(statuses[0]).toLowerCase() : null;
        const sectionLabel = /^(input|output|explanation|description|submissions|tutorial|get help|note|topics|companies|easy|medium|hard|sample.*)$/i;
        const heading = [...description.querySelectorAll('h1,h2,h3,h4,[role="heading"]')]
            .find(node => text(node) && text(node).length < 200 && !sectionLabel.test(text(node)));
        const portalTitle = region.querySelector('[class*="QuestionShortText-"]');
        let title = text(portalTitle) || text(heading);
        // CCBP often uses a styled div beside "In Progress", not h1/h2.
        // Do not use the Input heading or the entire description as its title.
        if (!title && statuses.length === 1) {
            for (let branch = statuses[0], depth = 0; branch && region.contains(branch) && depth < 3 && !title; branch = branch.parentElement, depth++) {
                for (let sibling = branch.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
                    const candidate = text(sibling);
                    if (candidate.length >= 3 && candidate.length < 200 && !sectionLabel.test(candidate)
                        && !/description.*submissions/i.test(candidate)
                        && !sibling.querySelector('input,textarea,pre,.ace_editor')) { title = candidate; break; }
                }
            }
        }
        return { type: 'code', title, text: descriptionText(description), language, problemStatus, editorSelector: selectorFor(editor), options: [] };
    }
    function getOnlineIdeQuestion(doc, location) {
        if (location.origin !== 'https://learning.ccbp.in'
            || !/^\/question\/[a-f0-9-]{36}\/?$/i.test(location.pathname)) return null;
        const description = doc.querySelector('#codingQuestionInfoContainer #mark-down')
            || doc.querySelector('#codingQuestionInfoContainer');
        const buttons = [...doc.querySelectorAll('button:not(:disabled),a[href],[role="button"]:not([aria-disabled="true"])')]
            .filter(node => visible(node) && /^open ide$/i.test(text(node)));
        if (!description || !visible(description) || buttons.length !== 1) return null;
        const requirements = text(description);
        const title = text(description.querySelector('h1,h2')) || 'Node.js IDE assignment';
        const panel = doc.querySelector('#codingQuestionInfoContainer');
        const solved = [...panel.querySelectorAll('span,div')].some(node => !node.children.length && visible(node) && /^solved$/i.test(text(node)));
        const commands = new Set([...doc.querySelectorAll('code,span,div,p,input')]
            .filter(node => visible(node) && !description.contains(node))
            .map(node => (node.value || text(node)).match(/^ccbp\s+submit\s+([a-z0-9]{6,24})$/i)?.[1]).filter(Boolean));
        if (commands.size !== 1) return null;
        const workspace = [...commands][0];
        const nodeLanguage = /\b(?:javascript|express|common\s*js|node(?:\.?js)?)\b/i.test(requirements);
        const fileScript = /\bscript\b/i.test(requirements) && /\b(?:directory|files?|folders?)\b/i.test(requirements)
            && /\b(?:read|print|log|list|write)\b/i.test(requirements);
        // A generic filesystem script is Node-specific only when the portal's
        // submit workspace identifies its Node.js course. Never convert a
        // Python/shell exercise merely because it also reads files.
        if (!nodeLanguage && (!(fileScript && /^NJS/i.test(workspace)) || /\b(?:python|bash|shell|ruby|java)\b/i.test(requirements))) return null;
        const fileReferences = value => [...value.matchAll(/\x60[^\x60]*\.js[^\x60]*\x60|"[^"]*\.js[^"]*"|(?<!\w)'[^'\n]*\.js[^'\n]*'(?!\w)|[^\s\x60"'<>]*\.js[^\s\x60"'<>]*/gi)]
            .map(match => {
                const token = match[0];
                // Quoted names are exact. Only unquoted prose loses its final
                // punctuation; do not turn index.js.txt or src/index.js into index.js.
                return /^[\x60"']/.test(token) ? token.slice(1, -1)
                    : token.replace(/^[([{]+/, '').replace(/[)\]},;:!?]+$/, '').replace(/\.$/, '');
            }).filter(name => !/^node\.js$/i.test(name));
        const fileNames = new Set<string>();
        let targetFileUnsupported = false;
        const recordFile = name => {
            if (name !== name.trim() || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\.js$/.test(name) || name.includes('..')) targetFileUnsupported = true;
            else fileNames.add(name);
        };
        // Read complete references in each instruction sentence, including
        // lists such as "Write first.js and second.js". This one-file flow must
        // stop on named paths or additional suffixes instead of discovering an
        // unrelated root file after silently dropping the instruction.
        const instructions = [...requirements.matchAll(/\b(?:write|create|implement|complete|update|edit|modify|save|into|in)\s+(.+?)(?=[.!?;](?:\s|$)|$)/gi)];
        instructions.forEach(instruction => fileReferences(instruction[1]).forEach(recordFile));
        if (!fileNames.size && !targetFileUnsupported && /\bexpress\b/i.test(requirements)) {
            fileReferences(requirements).filter(name => /app\.js/i.test(name)).forEach(recordFile);
        }
        const targetFile = !targetFileUnsupported && fileNames.size === 1 ? [...fileNames][0] : undefined;
        return { title, text: requirements, button: buttons[0], solved, workspace, targetFile,
            targetFileAmbiguous: fileNames.size > 1, targetFileUnsupported };
    }
    function getSubmit(doc) {
        const submitPattern = /^(submit|submit code|submit solution|submit answer|save\s*&\s*next|save and next|save\s*&\s*continue|save and continue)$/i;
        const codingSpecificPattern = /^(submit code|submit solution|submit answer|save\s*&\s*next|save and next|save\s*&\s*continue|save and continue)$/i;
        const editors = [...doc.querySelectorAll(editorSelector)].filter(node => visible(node) && !node.parentElement?.closest(editorSelector));
        const editor = editors.length ? chooseEditor(editors, doc) : null;
        if (editor) {
            for (let scope = editor.parentElement; scope && scope !== doc.body; scope = scope.parentElement) {
                const localButtons = [...scope.querySelectorAll('button:not(:disabled),[role="button"]:not([aria-disabled="true"])')]
                    .filter(visible).filter(button => submitPattern.test(text(button)));
                if (localButtons.length === 1) return localButtons[0];
                const specific = localButtons.filter(button => codingSpecificPattern.test(text(button)));
                if (specific.length === 1) return specific[0];
                if (localButtons.length > 1) break;
            }
        }
        const buttons = [...doc.querySelectorAll('button:not(:disabled),[role="button"]:not([aria-disabled="true"])')]
            .filter(visible).filter(button => submitPattern.test(text(button)));
        if (buttons.length === 1) return buttons[0];
        const specific = buttons.filter(button => codingSpecificPattern.test(text(button)));
        return specific.length === 1 ? specific[0] : null;
    }
    function getRun(doc) {
        const runPattern = /^(run|run code|compile\s*&?\s*run|run tests?)$/i;
        const editors = [...doc.querySelectorAll(editorSelector)].filter(node => visible(node) && !node.parentElement?.closest(editorSelector));
        const editor = editors.length ? chooseEditor(editors, doc) : null;
        if (editor) {
            for (let scope = editor.parentElement; scope && scope !== doc.body; scope = scope.parentElement) {
                const local = [...scope.querySelectorAll('button:not(:disabled),[role="button"]:not([aria-disabled="true"])')]
                    .filter(visible).filter(button => runPattern.test(text(button)));
                if (local.length === 1) return local[0];
                if (local.length > 1) break;
            }
        }
        const buttons = [...doc.querySelectorAll('button:not(:disabled),[role="button"]:not([aria-disabled="true"])')]
            .filter(visible).filter(button => runPattern.test(text(button)));
        return buttons.length === 1 ? buttons[0] : null;
    }
    function getResult(doc) {
        const webResult = doc.querySelector('#submitResultContainer');
        if (webResult && visible(webResult)) {
            const cards = [...webResult.querySelectorAll('[class*="TestCaseSummaryCard-"]')];
            const counts: Partial<Record<'total' | 'passed' | 'failed', number>> = {};
            for (const card of cards) {
                const label = text(card.querySelector('[class*="TestCaseSummaryLabel-"]')).toLowerCase();
                const value = text(card.querySelector('[class*="TestCaseSummaryCount-"]'));
                if (/^\d+$/.test(value)) counts[label] = Number(value);
            }
            if (counts.total > 0 && counts.passed + counts.failed === counts.total) {
                return counts.failed > 0 ? 'failed' : counts.passed === counts.total ? 'passed' : null;
            }
        }
        const resultNodes = [...doc.querySelectorAll('[data-coding-result],[role="status"],[role="alert"],.submission-result,.test-results')];
        const labels = [...doc.querySelectorAll('span,p,div')].filter(node => !node.closest('table,[role="table"],tr,[role="row"]') && !node.children.length
            && /^(accepted|all test cases passed|all tests passed|correct answer|wrong answer|compilation error|runtime error|time limit exceeded|memory limit exceeded|tests? failed)[.!\s]*$/i.test(text(node)));
        const results = [...resultNodes, ...labels].filter(visible).map(text).join('\n');
        const caseRatio = results.match(/(\d+)\s*\/\s*(\d+)\s*test\s*cases?\s*passed/i);
        if (caseRatio) {
            const passed = Number(caseRatio[1]), total = Number(caseRatio[2]);
            if (total > 0) return passed === total ? 'passed' : 'failed';
        }
        const latest = labels.filter(visible)[0];
        if (latest) return /^(accepted|all test cases passed|all tests passed|correct answer)/i.test(text(latest)) ? 'passed' : 'failed';
        if (/wrong answer|compilation error|runtime error|time limit exceeded|memory limit exceeded|tests? failed/i.test(results)) return 'failed';
        if (/^(accepted|all test cases passed|all tests passed|correct answer)[.!\s]*$/im.test(results)) return 'passed';
        // Only the selected problem's status counts; sidebar/course completion does not.
        if (getQuestion(doc)?.problemStatus === 'solved') return 'passed';
        return null;
    }
    function getFailureFeedback(doc) {
        const copy = doc.body.cloneNode(true);
        for (const node of copy.querySelectorAll('#assistant-root,.ace_editor,.monaco-editor,.CodeMirror,.cm-editor,script,style,table,[role="table"]')) node.remove();
        return text(copy).slice(0, 16000);
    }
    function getDescriptionTab(doc) {
        const tabs = [...doc.querySelectorAll('button,[role="tab"],a,span,div')].filter(node => visible(node)
            && /^description$/i.test(text(node)) && ![...node.children].some(child => /^description$/i.test(text(child))));
        return tabs.length === 1 ? tabs[0] : null;
    }
    function parseIdeUrl(loc: Location = window.location): AssistantBackendIdeInfo | null {
        if (!loc) return null;
        if (loc.origin === 'https://learning.ccbp.in') {
            const match = loc.pathname.match(/^\/ide\/([a-z0-9]{6,24})\/?$/i);
            if (!match) return null;
            const qId = new URLSearchParams(loc.search || '').get('q_id') || '';
            return { workspace: match[1], questionId: /^[a-f0-9-]{36}$/i.test(qId) ? qId : '', kind: 'ccbp-ide' };
        }
        if (loc.origin === 'https://ide.ccbp.in') {
            const match = loc.pathname.match(/^\/playground\/([a-z0-9]{6,24})\/?$/i);
            if (!match) return null;
            return { workspace: match[1], questionId: '', kind: 'ccbp-playground' };
        }
        if (/(?:^|\.)topin\.tech$/i.test(loc.hostname || '')) {
            const match = loc.pathname.match(/^\/(?:ide|workspace|lab)\/([a-z0-9_-]{4,40})\/?$/i);
            if (match) {
                const qId = new URLSearchParams(loc.search || '').get('q_id') || '';
                return { workspace: match[1], questionId: qId, kind: 'topin-ide' };
            }
            const doc = typeof document !== 'undefined' ? document : null;
            const hasIdeChrome = Boolean(doc && (
                doc.querySelector('.monaco-workbench,.explorer-folders-view,.xterm,.terminal-wrapper')
                || (doc.querySelector('.monaco-editor[data-uri]') && doc.querySelector('.tabs-container .tab'))
            ));
            if (hasIdeChrome) {
                const params = new URLSearchParams(loc.search || '');
                const ws = params.get('workspace') || params.get('org_id') || '';
                const qId = params.get('q_id') || params.get('question_id') || '';
                return { workspace: ws.slice(0, 24), questionId: qId, kind: 'topin-ide' };
            }
        }
        return null;
    }
    function safeBackendRelPath(value: string): boolean {
        if (typeof value !== 'string') return false;
        const cleaned = value.trim();
        if (!cleaned || cleaned !== value || cleaned.startsWith('/') || cleaned.includes('\\') || cleaned.includes(':')) return false;
        const parts = cleaned.split('/');
        return parts.length >= 1 && cleaned.length <= 160 && parts.every(part => Boolean(part) && part !== '.' && part !== '..' && /^[A-Za-z0-9._-]+$/.test(part));
    }
    function extractFilePaths(chunk: string): string[] {
        const found = new Set<string>();
        const matches = chunk.matchAll(/`([A-Za-z0-9._/-]+\.(?:js|mjs|cjs|json))`|(?<![A-Za-z0-9_./-])([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.(?:js|mjs|cjs|json))(?![A-Za-z0-9_-]|\.[A-Za-z0-9_])/gi);
        for (const m of matches) {
            const candidate = (m[1] || m[2] || '').replace(/^\.\//, '').replace(/[.,;:!?)]+$/, '');
            if (!candidate || /^node\.js$|^express\.js$|^next\.js$|^react\.js$|^vue\.js$/i.test(candidate)) continue;
            if (safeBackendRelPath(candidate)) found.add(candidate);
        }
        return [...found];
    }
    function getBackendIdeQuestion(doc: Document, loc: Location = window.location, allowAnyQuestion = false): AssistantBackendIdeQuestion | null {
        if (!loc || !doc?.body) return null;
        const isCcbpQuestion = loc.origin === 'https://learning.ccbp.in' && /^\/question\/[a-f0-9-]{36}\/?$/i.test(loc.pathname);
        const isTopin = /(?:^|\.)topin\.tech$/i.test(loc.hostname || '');
        if (!isCcbpQuestion && !isTopin && !allowAnyQuestion) return null;
        const descriptionEl = doc.querySelector('#codingQuestionInfoContainer #mark-down')
            || doc.querySelector('#codingQuestionInfoContainer')
            || doc.querySelector('.problem-statement,.problem-description,[class*="problemDescription"],[class*="questionDescription"],[data-testid*="problem"],[data-testid*="question"],[class*="assignmentDescription"]')
            || (isTopin ? (doc.querySelector('main,article,[role="main"]') || doc.querySelector('#root,#app')) : null)
            || (allowAnyQuestion ? (doc.querySelector('main,article,[role="main"]') || doc.body) : null);
        if (!descriptionEl || !visible(descriptionEl)) return null;
        const clone = descriptionEl.cloneNode(true) as Element;
        clone.querySelectorAll('#assistant-root,script,style,.monaco-editor,.CodeMirror,.cm-editor').forEach(node => node.remove());
        // Preserve read-only Ace example blocks inside CCBP Backend markdown descriptions (stripping gutters).
        clone.querySelectorAll('.ace_editor').forEach(editorNode => {
            const lines = [...editorNode.querySelectorAll('.ace_text-layer .ace_line,.ace_line')];
            if (lines.length && (editorNode.closest('[data-testid="markdown-codeblock"],#mark-down') || editorNode.matches('.ace_read-only') || editorNode.querySelector('textarea[readonly]'))) {
                const pre = clone.ownerDocument.createElement('pre');
                pre.textContent = lines.map(line => line.textContent || '').join('\n');
                editorNode.replaceWith(pre);
            } else {
                editorNode.remove();
            }
        });
        clone.querySelectorAll('.ace_text-input,.ace_gutter,.ace_gutter-layer,.ace_scrollbar,.ace_tooltip').forEach(node => node.remove());
        const fullText = descriptionText(clone);
        if (fullText.length < 30) return null;
        const commands = new Set<string>();
        for (const node of [...doc.querySelectorAll('code,span,div,p,input')].filter(el => visible(el) && !el.closest('#assistant-root'))) {
            const raw = ((node as HTMLInputElement).value || text(node)).replace(/\s+/g, ' ').trim();
            const match = raw.match(/^(ccbp\s+submit\s+([a-z0-9]{6,24}))(?:\s+copy)?$/i);
            if (match) commands.add(match[2]);
        }
        const workspace = commands.size === 1 ? [...commands][0] : '';
        const submitCommand = workspace ? `ccbp submit ${workspace}` : '';
        const qMatch = loc.pathname.match(/\/question\/([a-f0-9-]{36})\/?$/i);
        const questionId = qMatch ? qMatch[1] : '';
        const isBackend = Boolean(
            /^NJS/i.test(workspace)
            || /\b(?:express(?:\.js)?|node(?:\.js)?|mongoose|mongodb|sqlite3?|rest(?:ful)?\s+api|jwt|jsonwebtoken|bcryptjs?|authenticateToken|middleware|router\.(?:get|post|put|patch|delete)|app\.(?:get|post|put|patch|delete|use|listen)|createReadStream|createWriteStream|module\.exports|exports\.|require\s*\(|controllers\/|routes\/|models\/|middlewares?\/|predefined\s+files|status\s+code|api\s+endpoint|endpoints?|response\s+body|request\s+body|index\.js|server\.js|app\.js)\b/i.test(fullText)
            || /\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/[A-Za-z0-9_:/-]/i.test(fullText)
        );
        if (!isBackend && !workspace && !allowAnyQuestion) return null;
        const predefined = new Set<string>();
        const targets = new Set<string>();
        const predefSection = fullText.match(/predefined\s+files[\s\S]{0,1200}?(?=\n\s*(?:you need to work|files? to (?:create|edit|modify|update)|folder structure|endpoints?|api\s+endpoints?|instructions?|requirements?|sample|$))/i);
        if (predefSection) extractFilePaths(predefSection[0]).forEach(p => predefined.add(p));
        const doNotModifyBefore = fullText.matchAll(/([A-Za-z0-9._/-]+\.(?:js|mjs|cjs|json))(?:[ \t]*\r?\n[ \t]*|[ \t]+|[^A-Za-z0-9._/\n-]){0,4}do\s+not\s+modify/gi);
        for (const m of doNotModifyBefore) {
            const cleaned = m[1].replace(/^\.\//, '');
            if (safeBackendRelPath(cleaned)) predefined.add(cleaned);
        }
        const doNotModifyBeforeDash = fullText.matchAll(/([A-Za-z0-9._/-]+\.(?:js|mjs|cjs|json))[ \t]*[\u2014\u2013:\-()\[\]]+[ \t]*do\s+not\s+modify/gi);
        for (const m of doNotModifyBeforeDash) {
            const cleaned = m[1].replace(/^\.\//, '');
            if (safeBackendRelPath(cleaned)) predefined.add(cleaned);
        }
        const doNotModifyAfter = fullText.matchAll(/do\s+not\s+modify(?:\s+this\s+file)?(?:(?!\.(?:\s|$))[^\n]){0,180}/gi);
        for (const m of doNotModifyAfter) {
            if (/^do\s+not\s+modify\s+this\s+file$/i.test(m[0].trim())) continue;
            extractFilePaths(m[0]).forEach(p => predefined.add(p));
        }
        const workSection = fullText.match(/(?:you need to work on|files? to (?:create|edit|modify|update|implement)|create the following files?|work on the following files?)[\s\S]{0,1200}?(?=\n\s*(?:folder structure|note|predefined|endpoints?|api\s+endpoints?|instructions?|requirements?|sample|$))/i);
        if (workSection) extractFilePaths(workSection[0]).forEach(p => { if (!predefined.has(p)) targets.add(p); });
        if (!targets.size) {
            extractFilePaths(fullText).forEach(p => {
                if (!predefined.has(p) && !/^(?:package\.json|package-lock\.json|bun\.lock|bun\.lockb|yarn\.lock|\.gitignore|readme\.md)$/i.test(p)) targets.add(p);
            });
        }
        const heading = descriptionEl.querySelector('h1,h2,[class*="QuestionShortText-"]');
        const title = text(heading) || (isBackend ? 'Backend IDE Assignment' : 'IDE Assignment');
        return {
            questionId,
            workspace,
            submitCommand,
            title: title.slice(0, 200),
            text: fullText.slice(0, 48000),
            predefinedFiles: [...predefined],
            targetFiles: [...targets],
            isBackend,
            url: loc.href,
            savedAt: Date.now(),
        };
    }
    function extractActiveIdeFilePath(doc: Document): string {
        const uriNode = [...doc.querySelectorAll('.monaco-editor[data-uri]')].find(visible);
        if (uriNode) {
            const uri = uriNode.getAttribute('data-uri') || '';
            const clean = uri.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*\/+/i, '').replace(/^\/+/, '');
            const relAfterHome = clean.match(/(?:^|\/)home\/[^/]+\/[^/]+\/(.+)$/);
            if (relAfterHome && safeBackendRelPath(relAfterHome[1])) return relAfterHome[1];
            const relAfterWorkspace = clean.match(/(?:^|\/)(?:workspace|project|app|repo)\/(.+)$/i);
            if (relAfterWorkspace && safeBackendRelPath(relAfterWorkspace[1])) return relAfterWorkspace[1];
            const parts = clean.split('/').filter(Boolean);
            if (parts.length >= 2 && /^(?:controllers|routes|models|middlewares?|utils|helpers|services|config|db|src|lib|validators|schemas|tests?)$/i.test(parts[parts.length - 2])) {
                const candidate = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
                if (safeBackendRelPath(candidate)) return candidate;
            }
            if (parts.length) return parts[parts.length - 1];
        }
        const activeTab = [...doc.querySelectorAll('.tab.active[aria-label],.tabs-container .tab.active .label-name')].find(visible);
        if (activeTab) {
            const raw = activeTab.getAttribute('aria-label') || text(activeTab);
            const first = raw.split(',')[0].trim();
            if (first && !/preview/i.test(first)) return first;
        }
        const selectedExplorer = [...doc.querySelectorAll('.monaco-list-row[aria-selected="true"][aria-label]')].find(visible);
        if (selectedExplorer) {
            return (selectedExplorer.getAttribute('aria-label') || '').split(',')[0].trim();
        }
        return '';
    }
    function buildTerminalCreateCommand(files: Record<string, string>, doNotModify: string[] = []): string {
        if (!files || typeof files !== 'object') return '';
        const blocked = new Set((Array.isArray(doNotModify) ? doNotModify : []).map(p => String(p).trim().replace(/^\.\//, '')));
        const commands: string[] = [];
        const dirs = new Set<string>();
        const entries = Object.entries(files)
            .map(([p, src]) => [p.trim().replace(/^\.\//, ''), src] as [string, string])
            .filter(([p, src]) => safeBackendRelPath(p) && !blocked.has(p) && typeof src === 'string');
        if (!entries.length) return '';
        for (const [relPath] of entries) {
            const idx = relPath.lastIndexOf('/');
            if (idx > 0) dirs.add(relPath.slice(0, idx));
        }
        if (dirs.size) {
            commands.push('mkdir -p ' + [...dirs].map(d => `'${d}'`).join(' '));
        }
        for (const [relPath, src] of entries) {
            let delimiter = 'BA_EOF';
            while (src.includes(delimiter)) delimiter += '_X';
            const body = src.replace(/\r\n?/g, '\n').replace(/\n?$/, '\n');
            commands.push(`cat <<'${delimiter}' > '${relPath}'\n${body}${delimiter}`);
        }
        return commands.join('\n');
    }
    window.BrowserAssistantCoding = { getQuestion, setPreferredLanguage, getOnlineIdeQuestion, getBackendIdeQuestion, parseIdeUrl, extractActiveIdeFilePath, buildTerminalCreateCommand, getSubmit, getRun, getResult, getFailureFeedback, getDescriptionTab, getDetectionError: () => detectionError };
})();
