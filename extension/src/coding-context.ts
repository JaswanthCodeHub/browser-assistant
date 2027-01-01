// Read-only scan context. Never writes, runs, or submits a solution.
(function () {
    const excluded = '#assistant-root,#assistant-journal,#assistant-agentic-root,#assistant-automation-notice';
    const richEditors = '.monaco-editor,.ace_editor,.CodeMirror,.cm-editor';
    const explicitCodeEditors = 'textarea[data-code-editor],textarea[name="code"],textarea[id="code"],textarea[name="source"],textarea[aria-label*="code" i],[contenteditable="true"][role="textbox"],[data-starter-code]';
    const editors = `${richEditors},${explicitCodeEditors}`;
    const aliases = {cpp:'cpp','c++':'cpp','gnu c++':'cpp','gcc c++':'cpp','g++':'cpp',c_cpp:'cpp',python:'python',python3:'python',py3:'python',py:'python',java:'java',javascript:'javascript',js:'javascript',jsx:'javascript','node.js':'javascript',nodejs:'javascript',typescript:'typescript',ts:'typescript',tsx:'typescript',c:'c','c#':'csharp',csharp:'csharp',golang:'go',go:'go',rust:'rust',kotlin:'kotlin',php:'php',sql:'sql',postgresql:'sql',postgres:'sql',mysql:'sql',sqlite:'sql',sqlite3:'sql',tsql:'sql','t-sql':'sql',mssql:'sql',oracle:'sql',plsql:'sql',ruby:'ruby',swift:'swift',scala:'scala',r:'r',dart:'dart',bash:'bash',shell:'bash',html:'html',css:'css',web:'web'};
    function normalize(label) {
        const raw = String(label || '').normalize('NFKC').trim().replace(/^(?:selected\s+)?language\s*:\s*/i, '');
        const value = raw.toLowerCase().replace(/\s+/g, ' ');
        const match = value.match(/^(gnu c\+\+|gcc c\+\+|g\+\+|c\+\+|c#|t-sql|c_cpp|node\.?js|[a-z]+)(?:\s*(?:gnu\+\+|v)?\d[\w. -]*)?(?:\s*\([^\n]*\))?$/);
        const language = aliases[value] || aliases[match?.[1]];
        return language ? {language, label:raw} : null;
    }
    function syntax(source) {
        const tests = [
            ['python', /^\s*(?:async\s+)?def\s+\w+\s*\(/m],
            ['cpp', /#include\s*<|\bstd::|\busing\s+namespace\s+std\b/],
            ['java', /\bpublic\s+(?:static\s+)?(?:class|[\w<>\[\]]+\s+\w+\s*\()/],
            ['typescript', /\b(?:interface\s+\w+\s*\{|(?:const|let)\s+\w+\s*:\s*(?:string|number|boolean)\b)/],
            ['javascript', /\b(?:function\s+\w+\s*\(|(?:const|let)\s+\w+\s*=.*=>|console\.log\s*\(|require\s*\(|module\.exports\b)/],
            ['sql', /^\s*(?:SELECT\b[\s\S]+\bFROM\b|WITH\s+\w+\s+AS\s*\()/im],
            ['rust', /\bfn\s+\w+\s*\(/], ['go', /^\s*package\s+\w+\s*$/m], ['php', /<\?php/],
        ];
        const found = tests.filter(([,pattern]) => (pattern as RegExp).test(source)).map(([id]) => id as string);
        return found.length === 1 ? normalize(found[0]) : null;
    }
    const visible = node => !node.closest(excluded) && !node.hidden && node.getClientRects().length > 0
        && node.ownerDocument.defaultView?.getComputedStyle(node).visibility !== 'hidden';
    const isReadOnlyEditor = node => node.matches('[readonly],[disabled],[aria-readonly="true"],.ace_read-only,.cm-readonly')
        || Boolean(node.querySelector('textarea[readonly],textarea[disabled],[contenteditable="false"][role="textbox"]'));
    const strictSnippetContainer = '#mark-down,[data-testid="markdown-codeblock"],[data-track-load="description_content"],#qd-content,.problem-statement,.problem-description,[class*="problemDescription" i],[class*="questionDescription" i],[class*="problemStatement" i],[class*="CodingQuestionTabs" i]';
    const hasRunSubmitNear = (node, boundary = null) => {
        for (let scope = node.parentElement || node.getRootNode?.()?.host; scope && scope !== boundary && scope !== node.ownerDocument?.body; scope = scope.parentElement || scope.getRootNode?.()?.host) {
            if ([...scope.querySelectorAll('button,[role="button"]')].some(button => visible(button)
                && /^(?:run|compile\s*&?\s*run|run tests?|submit|save\s*&\s*next|save and next)(?: code| solution| answer)?$/i.test((button.textContent || '').trim()))) return true;
        }
        return false;
    };
    const isSnippetNode = node => {
        if (node.closest(strictSnippetContainer)) return true;
        if (node.matches?.('textarea,[contenteditable]') && /testcase/i.test(`${node.getAttribute?.('aria-label') || ''} ${node.getAttribute?.('placeholder') || ''}`)) return true;
        for (let cursor = node.parentElement || node.getRootNode?.()?.host; cursor; cursor = cursor.parentElement || cursor.getRootNode?.()?.host) {
            if (cursor.matches?.(strictSnippetContainer)) return true;
            const cls = cursor.getAttribute?.('class') || '';
            if (/(?:problemDescription|questionDescription|problemStatement|CodingQuestionTabs)/i.test(cls)) return true;
        }
        const info = node.closest('#codingQuestionInfoContainer');
        if (!info) return false;
        return !hasRunSubmitNear(node, info);
    };
    function queryAllDeep(root, selector) {
        const direct = [...(root.querySelectorAll?.(selector) || [])];
        const all = root.querySelectorAll?.('*');
        if (!all?.length) return direct;
        const seen = new Set(direct);
        const queue = [];
        for (const el of all) if (el.shadowRoot) queue.push(el.shadowRoot);
        while (queue.length) {
            const shadow = queue.shift();
            for (const match of shadow.querySelectorAll?.(selector) || []) {
                if (!seen.has(match)) { seen.add(match); direct.push(match); }
            }
            for (const el of shadow.querySelectorAll?.('*') || []) {
                if (el.shadowRoot) queue.push(el.shadowRoot);
            }
        }
        return direct;
    }
    function choose(doc, allowPlain = false) {
        const pickIn = rootDoc => {
            const trueRich = queryAllDeep(rootDoc, richEditors).filter(node => !node.parentElement?.closest(richEditors) && visible(node)
                && !isReadOnlyEditor(node) && !isSnippetNode(node));
            const explicitRich = trueRich.length
                ? trueRich
                : queryAllDeep(rootDoc, explicitCodeEditors).filter(node => !node.parentElement?.closest(editors) && visible(node)
                    && !isReadOnlyEditor(node) && !isSnippetNode(node));
            const candidates = explicitRich.length || !allowPlain
                ? explicitRich
                : queryAllDeep(rootDoc, 'textarea,[contenteditable="true"]').filter(node => !node.parentElement?.closest(editors) && visible(node)
                    && !isReadOnlyEditor(node) && !isSnippetNode(node));
            const active = candidates.filter(node => {
                const rootNode: any = node.getRootNode?.();
                const focused = (rootNode && 'activeElement' in rootNode ? rootNode.activeElement : null) || rootDoc.activeElement;
                return node === focused || node.contains(focused);
            });
            if (active.length === 1) return active[0];
            if (candidates.length === 1) return candidates[0];
            const withActions = candidates.filter(node => {
                for (let scope = node.parentElement; scope && scope !== rootDoc.body; scope = scope.parentElement) {
                    if (candidates.filter(item => scope.contains(item)).length > 1) break;
                    if ([...scope.querySelectorAll('button,[role="button"]')].some(button => visible(button)
                        && /^(?:run|submit)(?: code| solution)?$/i.test(button.textContent.trim()))) return true;
                }
                return false;
            });
            if (withActions.length === 1) return withActions[0];
            if (candidates.length) throw new Error('Select the solution editor, then scan again. Several editable code areas are visible.');
            return null;
        };
        const direct = pickIn(doc);
        if (direct) return direct;
        for (const frame of doc.querySelectorAll('iframe')) {
            try {
                if (!frame.contentDocument || !visible(frame)) continue;
                const inner = pickIn(frame.contentDocument);
                if (inner) return inner;
            } catch { /* Cross-origin frames remain isolated. */ }
        }
        return null;
    }
    function chooseWorkspace(doc) {
        if (doc.querySelector('input[type="radio"],input[type="checkbox"]')) return null;
        const wrappers = [...doc.querySelectorAll('.sp-wrapper')].filter(visible);
        if (wrappers.length !== 1) return null;
        const codeEditor = [...wrappers[0].querySelectorAll('.sp-code-editor')].find(visible);
        return codeEditor || wrappers[0];
    }
    const descriptionSelector = '#mark-down,#codingQuestionInfoContainer,[data-coding-question],[data-track-load="description_content"],#qd-content,.problem-statement,.problem-description,[class*="problemDescription" i],[class*="questionDescription" i],[class*="CodingQuestionTabs" i],[class*="CodingQuestion" i],[class*="problemStatement" i],main,article';
    const proseContainer = '[data-track-load="description_content"],#qd-content,.problem-statement,.problem-description,[class*="problemDescription" i],[class*="questionDescription" i],[class*="CodingQuestionTabs" i],[class*="problemStatement" i]';
    function selectedLanguage(doc, editor) {
        const read = (scope, allowGenericButtons = false) => queryAllDeep(scope, '[data-code-language],[data-language],select,[role="combobox"],[aria-haspopup="listbox"],[aria-label*="language" i]' + (allowGenericButtons ? ',button,span' : ''))
            .filter(node => visible(node) && !node.closest(`${editors},.sp-wrapper,pre,code,[role="listbox"],[role="option"]`)
                && (node.matches('[data-code-language],[data-language],select,[role="combobox"],[aria-haspopup="listbox"]') || !node.closest(proseContainer)))
            .map(node => normalize(node.selectedOptions?.[0]?.textContent || [...(node.options || [])].find(o => o.selected || o.hasAttribute?.('selected'))?.textContent || node.textContent) || normalize(node.dataset.codeLanguage)
                || normalize(node.dataset.language) || normalize(node.getAttribute('aria-label')) || normalize(node.getAttribute('title'))).filter(Boolean);
        // A toolbar belonging to one editor outranks unrelated page controls.
        const countSel = editor?.matches?.(richEditors) ? richEditors : editors;
        for (let scope = editor?.parentElement || editor?.getRootNode?.()?.host; scope && scope !== (editor?.ownerDocument?.body || doc.body); scope = scope.parentElement || scope.getRootNode?.()?.host) {
            if (queryAllDeep(scope, countSel).filter(node => visible(node) && !isSnippetNode(node)).length > 1) break;
            const found = read(scope, true);
            if (found.length) return found;
        }
        return read(doc, false);
    }
    function clean(node, activeEditor = null) {
        const copy = node.cloneNode(true);
        const originals = [...node.querySelectorAll('*')], copies = [...copy.querySelectorAll('*')];
        let markedActive = null;
        if (activeEditor && node.contains(activeEditor)) {
            const index = originals.indexOf(activeEditor);
            if (index >= 0) markedActive = copies[index];
        }
        originals.forEach((item,index) => {
            const style = item.ownerDocument.defaultView?.getComputedStyle(item);
            if (item.hidden || style?.display === 'none' || style?.visibility === 'hidden') copies[index].remove();
        });
        if (markedActive) markedActive.remove();
        copy.querySelectorAll(`${excluded},script,style,nav,footer,.sp-wrapper`).forEach(item => item.remove());
        // Preserve read-only Ace / starter example blocks inside descriptions (stripping gutters).
        for (const item of [...copy.querySelectorAll(editors)]) {
            if (!copy.contains(item)) continue;
            if (item.matches('.ace_editor') && (isReadOnlyEditor(item) || !activeEditor || !node.contains(activeEditor))) {
                const lines = [...item.querySelectorAll('.ace_text-layer .ace_line,.ace_line')];
                if (lines.length) {
                    const pre = copy.ownerDocument.createElement('pre');
                    pre.textContent = lines.map(line => line.textContent || '').join('\n');
                    item.replaceWith(pre);
                    continue;
                }
            } else if (item.matches('[data-starter-code]') && isReadOnlyEditor(item)) {
                continue;
            }
            item.remove();
        }
        copy.querySelectorAll('.ace_text-input,.ace_gutter,.ace_gutter-layer,.ace_scrollbar,.ace_tooltip').forEach(item => item.remove());
        copy.querySelectorAll('br').forEach(item => item.replaceWith('\n'));
        copy.querySelectorAll('p,div,section,h1,h2,h3,h4,pre,li,tr').forEach(item => {
            if (!item.parentElement?.closest('pre,code')) { item.before('\n'); item.after('\n'); }
        });
        return (copy.textContent || '').replace(/^\n+|\n+$/g,'');
    }
    function fingerprint(value) {
        const source = JSON.stringify(value); let hash = 2166136261;
        for (let i=0;i<source.length;i++) hash = Math.imul(hash ^ source.charCodeAt(i),16777619);
        return (hash >>> 0).toString(16) + '-' + source.length;
    }
    function resolve(explicit, selected, model, source, problem = '', hasNodeSubmit = false) {
        if (explicit) {
            const result = normalize(explicit);
            if (!result) throw languageError('Enter a supported programming language, including its version or SQL dialect when needed.');
            return {...result, source:'explicit', confidence:'certain'};
        }
        const unique = new Map<string,any>();
        const versionsByLangDialect = new Map<string, Set<string>>();
        for (const item of selected) {
            const version = item.label.match(/\d+(?:\.\d+)*/)?.[0] || '';
            const dialect = item.language === 'sql' ? item.label.toLowerCase().replace(/[\d.\s]/g,'') : '';
            const baseKey = item.language + ':' + dialect;
            if (!versionsByLangDialect.has(baseKey)) versionsByLangDialect.set(baseKey, new Set());
            if (version) versionsByLangDialect.get(baseKey)!.add(version);
            if (!unique.has(baseKey) || version) unique.set(baseKey, item);
        }
        const hasVersionConflict = [...versionsByLangDialect.values()].some(set => set.size > 1);
        if (unique.size > 1 || hasVersionConflict) throw languageError('Language controls disagree. Choose the language for this scan.');
        if (unique.size === 1) return {...[...unique.values()][0], source:'selected', confidence:'certain'};
        const metadata = normalize(model);
        if (metadata) return {...metadata,source:'model',confidence:'certain'};
        const inferred = syntax(source);
        if (inferred) return {...inferred,source:'syntax',confidence:'inferred'};
        if (hasNodeSubmit || (problem && ((/\bnode(?:\.?js)?\b/i.test(problem) && /\b(?:express|mongoose|sqlite|fs\b|file\s+system|readable\s+stream|writable\s+stream|transform\s+stream|commonjs|bcrypt|jsonwebtoken)\b/i.test(problem))
            || (/\bexpress(?:\s*js)?\b/i.test(problem) && /\b(?:app\.js|module\.exports|default\s+export\s+syntax|sendFile|mongoose|sqlite|controllers\/|routes\/|middlewares?\/)\b/i.test(problem))))) {
            return {...normalize('Node.js'), source:'syntax', confidence:'inferred'};
        }
        throw languageError('The editor language could not be read. Choose the language for this scan.');
    }
    function languageError(message) { return Object.assign(new Error(message),{code:'coding_language_required'}); }
    function isMultiFileTask(problem, language, workspace = null) {
        if (language === 'web') return true;
        if (!['javascript', 'typescript', 'python', 'java', 'go', 'php', 'ruby', 'html', 'css'].includes(language)) return false;
        const files = Array.isArray(workspace?.projectFiles) ? workspace.projectFiles : [];
        if (files.length > 1) return true;
        const fileRefs = new Set((problem.match(/\b(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.(?:js|cjs|mjs|jsx|ts|tsx|py|java|go|php|rb)\b/gi) || [])
            .map(name => name.toLowerCase())
            .filter(name => !/^(?:node\.js|express\.js|react\.js|vue\.js|next\.js)$/.test(name)));
        if (fileRefs.size >= 2) return true;
        return /\b(?:package\.json|models\/|routes\/|controllers\/|middlewares?\/|server\.js|db\.js)\b/i.test(problem)
            && /\b(?:express|mongoose|sqlite|router|endpoint|api|schema|middleware|controller)\b/i.test(problem);
    }
    function answerFormat(source, language, problem, workspace = null) {
        if (language === 'web') return 'multiple_files';
        if (language === 'sql') return 'sql_query';
        if (isMultiFileTask(problem, language, workspace)) return 'multiple_files';
        if (/\b(?:int|void|fun|fn|func|static void)\s+main\s*\(|__name__\s*==/.test(source)) return 'full_program';
        if (/\bclass\s+\w+/.test(source)) return 'class_method';
        if (/^\s*(?:export\s+)?(?:async\s+)?(?:def|function|fn|func)\s+\w+\s*\(|\b\w+\s+\w+\s*\([^;]*\)\s*\{/m.test(source)) return 'function';
        if (/\b(?:react|frontend component|jsx|tsx)\b/i.test(problem)) return 'component';
        if (/\b(?:input format|standard input|stdin|write a (?:program|script|node\.?js script)|utf-?8\s+encoding|express|mongoose|sqlite|fs\.|fs\s+module|readFile|writeFile|appendFile|mkdir|readdir|readFileSync|createReadStream|createWriteStream|readable\s+stream|writable\s+stream|transform\s+stream|module\.exports|default\s+export\s+syntax|commonjs|sendFile|bcrypt|jsonwebtoken|app\.(?:get|post|put|delete))\b/i.test(problem)) return 'full_program';
        return 'unknown';
    }
    function findRegion(doc, editor) {
        const regions = [...doc.querySelectorAll(descriptionSelector)]
            .filter(node => visible(node) && !node.matches(editors) && !node.closest('.sp-wrapper'));
        const separate = regions.find(node => !editor || (!node.contains(editor) && !editor.contains(node)));
        if (separate) return separate;
        const anchor = editor || doc.querySelector('.sp-wrapper');
        if (anchor) {
            for (let cursor = anchor; cursor && cursor !== doc.body; cursor = cursor.parentElement) {
                const parent = cursor.parentElement;
                if (!parent || parent.querySelector('#assistant-root')) break;
                const siblings = [...parent.children].filter(child => child !== cursor && visible(child)
                    && !child.contains(anchor) && !child.querySelector('.sp-wrapper') && !child.matches('nav,header,footer'));
                for (const sibling of siblings) {
                    const inner = sibling.querySelector('[class*="CodingQuestion" i],[class*="TabContainer" i],.simplebar-content-wrapper') || sibling;
                    if (visible(inner) && clean(inner, editor).length >= 40) return inner;
                }
            }
        }
        return regions[0] || null;
    }
    let sequence = 0;
    async function capture(doc, send, options = {}) {
        const settings = options as {explicitLanguage?: string; question?: any; force?: boolean; url?: string};
        const question = settings.question;
        if (question?.language === 'web') {
            const snapshot = await send({action:'codingEditor',operation:'readProject',selector:question.editorSelector});
            if (!snapshot?.ok) throw new Error(snapshot?.error || 'The project files could not be read.');
            const context = {page_url:settings.url,problem_title:question.title || '',problem_text:question.text,
                language:'web',language_label:'HTML/CSS/JavaScript',language_source:'selected',confidence:'certain',
                editor_language:'web',starter_code:'',existing_code:snapshot.value,answer_format:'multiple_files',editor_kind:'ace',extraction_complete:true};
            return {...context,context_fingerprint:fingerprint(context),request_id:crypto.randomUUID()};
        }
        let editor: any = choose(doc,settings.force || Boolean(question)
            || Boolean(doc.querySelector('[data-coding-question],[data-track-load="description_content"],#qd-content,.problem-statement,.problem-description')));
        if (!editor) editor = chooseWorkspace(doc);
        const explicitCodingRegion = !doc.querySelector('input[type="radio"],input[type="checkbox"]')
            && Boolean(doc.querySelector('#codingQuestionInfoContainer,[data-coding-question],[data-track-load="description_content"],#qd-content,[class*="CodingQuestion" i]'));
        if (!editor && !question && !settings.force && !explicitCodingRegion) return null;
        let snapshot = null;
        if (editor) {
            doc.querySelectorAll('[data-browser-assistant-scan-editor]').forEach(el => el.removeAttribute('data-browser-assistant-scan-editor'));
            editor.setAttribute('data-browser-assistant-scan-editor',String(++sequence));
            snapshot = await send({action:'codingEditor',operation:'inspect',selector:`[data-browser-assistant-scan-editor="${sequence}"]`});
            if (!snapshot?.ok) {
                // Only plain DOM editors or static Sandpack read-only viewers expose complete source without an API.
                if (editor.matches('textarea')) snapshot = {ok:true,value:editor.value,kind:'textarea',complete:true};
                else if (editor.matches('[contenteditable="true"]') && !editor.closest('.cm-editor')) snapshot = {ok:true,value:editor.innerText || editor.textContent,kind:'contenteditable',complete:true};
                else if (editor.matches('.sp-code-editor,.sp-wrapper') && !editor.querySelector('.cm-editor')) {
                    const staticCode = editor.querySelector('pre.sp-cm code, pre.sp-pristine code, code.sp-pre-placeholder');
                    if (staticCode || (editor.matches('.sp-wrapper') && !editor.querySelector('.sp-code-editor'))) {
                        const wrapper = editor.closest('.sp-wrapper') || editor;
                        const projectFiles = [...new Set([...wrapper.querySelectorAll('.sp-file-explorer button[title], .sp-tab-button[title]')].map(el => el.getAttribute('title')?.trim().replace(/^\/+/, '')).filter(Boolean))];
                        const activeFile = wrapper.querySelector('.sp-tab-button[data-active="true"][title], .sp-explorer[data-active="true"][title]')?.getAttribute('title')?.trim().replace(/^\/+/, '') || null;
                        snapshot = {ok:true,value:staticCode?.textContent || '',kind:'sandpack',complete:true,
                            ...(activeFile ? {activeFile} : {}), ...(projectFiles.length ? {projectFiles} : {})};
                    } else throw new Error('The complete editor code could not be read. Make its API available or paste the starter into a readable editor before scanning.');
                } else throw new Error('The complete editor code could not be read. Make its API available or paste the starter into a readable editor before scanning.');
            }
        } else if (!question && (settings.force || explicitCodingRegion)) {
            const crossFrame = await send({action:'codingEditor',operation:'inspectAny'});
            if (crossFrame?.ok) snapshot = crossFrame;
        }
        const selected = selectedLanguage(doc,editor);
        if (!settings.explicitLanguage && [...doc.querySelectorAll('[data-code-language],select[name*="lang" i],[role="combobox"][aria-label*="language" i]')]
            .filter(visible).some(node => {
                const control: any = node;
                const label = control.selectedOptions?.[0]?.textContent || control.textContent || control.dataset.codeLanguage;
                return Boolean(label?.trim()) && !normalize(label) && !normalize(control.dataset.codeLanguage);
            })) throw languageError('The selected language is unsupported or unreadable. Choose a supported language explicitly.');
        if (!selected.length && question?.language) selected.push(normalize(question.language));
        const targetDoc = editor?.ownerDocument || doc;
        const region = findRegion(doc,editor) || (targetDoc !== doc ? findRegion(targetDoc,editor) : null);
        const problem = region ? clean(region,editor) : question?.text;
        if (!problem || problem.length < 20) throw new Error('Show the complete problem statement before scanning. Embedded or inaccessible frames may need to be opened directly.');
        if (problem.length > 60000 || snapshot?.value?.length > 60000) throw new Error('Problem or editor exceeds the 60000-character limit. Scan one complete problem at a time.');
        const hasNodeSubmit = [...new Set([doc, targetDoc])].some(rootDoc => [...rootDoc.querySelectorAll('code,span,p,div,input,pre')].some(node => visible(node) && !node.closest('#assistant-root')
            && (!node.matches('div') || node.childElementCount <= 1)
            && /\bccbp\s+submit\s+NJS[A-Z0-9]+\b/i.test((node as HTMLInputElement).value || node.textContent || '')));
        const resolved = resolve(settings.explicitLanguage,selected.filter(Boolean),snapshot?.language,snapshot?.value || '',problem,hasNodeSubmit);
        const source = snapshot?.value || '';
        const titleNode = region ? [...region.querySelectorAll('h1,h2,h3')].find(node => !/^(?:description|submissions|hints?)$/i.test(node.textContent?.trim() || '')) : null;
        const context = {page_url:settings.url || doc.location?.href || '',problem_title:question?.title || titleNode?.textContent?.trim() || '',
            problem_text:problem,language:resolved.language,language_label:resolved.label,language_source:resolved.source,confidence:resolved.confidence,
            editor_language:selected[0]?.language || normalize(snapshot?.language)?.language || null,
            starter_code:source,existing_code:source,answer_format:answerFormat(source,resolved.language,problem,snapshot),
            editor_kind:snapshot?.kind || 'none',extraction_complete:snapshot?.complete ?? false,
            ...(snapshot?.activeFile ? {active_file:snapshot.activeFile} : {}),
            ...(snapshot?.projectFiles?.length ? {project_files:snapshot.projectFiles} : {}),
            ...(snapshot?.workspaceFiles ? {workspace_files:snapshot.workspaceFiles} : {})};
        return {...context,context_fingerprint:fingerprint(context),request_id:crypto.randomUUID()};
    }
    function assertResponse(data, context, results) {
        if (!context) {
            if (results?.some(item => item.type === 'code')) throw languageError('Coding content was found. Choose its language and scan again.');
            return;
        }
        if (data.request_id !== context.request_id || data.context_fingerprint !== context.context_fingerprint)
            throw new Error('The answer belongs to a different scan. Update the backend and scan again.');
        if (!Array.isArray(results) || !results.length || results.some(item => item.type !== 'code'
            || normalize(item.language)?.language !== context.language || (!item.code && !item.files)))
            throw new Error('The returned code does not match the requested language. Scan again.');
    }
    window.BrowserAssistantCodingContext = Object.freeze({capture,normalize,resolve,choose,clean,fingerprint,answerFormat,assertResponse,editors});
})();
