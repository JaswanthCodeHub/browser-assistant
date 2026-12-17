// Read-only scan context. Never writes, runs, or submits a solution.
(function () {
    const excluded = '#assistant-root,#assistant-journal,#assistant-agentic-root,#assistant-automation-notice';
    const editors = '.monaco-editor,.ace_editor,.CodeMirror,.cm-editor,textarea[data-code-editor],textarea[name="code"],textarea[id="code"],textarea[name="source"],textarea[aria-label*="code" i],[contenteditable="true"][role="textbox"],[data-starter-code]';
    const aliases = {cpp:'cpp','c++':'cpp',python:'python',python3:'python',py:'python',java:'java',javascript:'javascript',js:'javascript','node.js':'javascript',nodejs:'javascript',typescript:'typescript',ts:'typescript',c:'c','c#':'csharp',csharp:'csharp',golang:'go',go:'go',rust:'rust',kotlin:'kotlin',php:'php',sql:'sql',postgresql:'sql',postgres:'sql',mysql:'sql',sqlite:'sql',tsql:'sql','t-sql':'sql',mssql:'sql',oracle:'sql',plsql:'sql',ruby:'ruby',swift:'swift',scala:'scala',r:'r',dart:'dart',bash:'bash',shell:'bash',html:'html',css:'css',web:'web'};
    function normalize(label) {
        const raw = String(label || '').normalize('NFKC').trim().replace(/^(?:selected\s+)?language\s*:\s*/i, '');
        const value = raw.toLowerCase().replace(/\s+/g, ' ');
        const match = value.match(/^(c\+\+|c#|t-sql|node\.?js|[a-z]+)(?:\s*(?:gnu\+\+|v)?\d[\w. -]*|\s*\([^\n]*\))?$/);
        const language = aliases[value] || aliases[match?.[1]];
        return language ? {language, label:raw} : null;
    }
    function syntax(source) {
        const tests = [
            ['python', /^\s*(?:async\s+)?def\s+\w+\s*\(/m],
            ['cpp', /#include\s*<|\bstd::|\busing\s+namespace\s+std\b/],
            ['java', /\bpublic\s+(?:static\s+)?(?:class|[\w<>\[\]]+\s+\w+\s*\()/],
            ['typescript', /\b(?:interface\s+\w+\s*\{|(?:const|let)\s+\w+\s*:\s*(?:string|number|boolean)\b)/],
            ['javascript', /\b(?:function\s+\w+\s*\(|(?:const|let)\s+\w+\s*=.*=>|console\.log\s*\()/],
            ['sql', /^\s*(?:SELECT\b[\s\S]+\bFROM\b|WITH\s+\w+\s+AS\s*\()/im],
            ['rust', /\bfn\s+\w+\s*\(/], ['go', /^\s*package\s+\w+\s*$/m], ['php', /<\?php/],
        ];
        const found = tests.filter(([,pattern]) => (pattern as RegExp).test(source)).map(([id]) => id as string);
        return found.length === 1 ? normalize(found[0]) : null;
    }
    const visible = node => !node.closest(excluded) && !node.hidden && node.getClientRects().length > 0
        && node.ownerDocument.defaultView?.getComputedStyle(node).visibility !== 'hidden';
    function choose(doc, allowPlain = false) {
        const candidates = [...doc.querySelectorAll(editors + (allowPlain ? ',textarea,[contenteditable="true"]' : ''))].filter(node => !node.parentElement?.closest(editors) && visible(node)
            && !node.matches('[readonly],[disabled],[aria-readonly="true"],.ace_read-only,.cm-readonly')
            && !node.querySelector('textarea[readonly],[contenteditable="false"][role="textbox"]'));
        const active = candidates.filter(node => node === doc.activeElement || node.contains(doc.activeElement));
        if (active.length === 1) return active[0];
        if (candidates.length === 1) return candidates[0];
        const withActions = candidates.filter(node => {
            for (let scope = node.parentElement; scope && scope !== doc.body; scope = scope.parentElement) {
                if (candidates.filter(item => scope.contains(item)).length > 1) break;
                if ([...scope.querySelectorAll('button,[role="button"]')].some(button => visible(button)
                    && /^(?:run|submit)(?: code| solution)?$/i.test(button.textContent.trim()))) return true;
            }
            return false;
        });
        if (withActions.length === 1) return withActions[0];
        if (candidates.length) throw new Error('Select the solution editor, then scan again. Several editable code areas are visible.');
        return null;
    }
    function selectedLanguage(doc, editor) {
        const read = scope => [...scope.querySelectorAll('[data-code-language],select,[role="combobox"],[aria-haspopup="listbox"],button,span')]
            .filter(node => visible(node) && !node.closest(`${editors},pre,code,[role="listbox"],[role="option"]`))
            .map(node => normalize(node.selectedOptions?.[0]?.textContent || node.textContent) || normalize(node.dataset.codeLanguage)
                || normalize(node.getAttribute('aria-label')) || normalize(node.getAttribute('title'))).filter(Boolean);
        // A toolbar belonging to one editor outranks unrelated page controls.
        for (let scope = editor?.parentElement; scope && scope !== doc.body; scope = scope.parentElement) {
            if ([...scope.querySelectorAll(editors)].filter(visible).length > 1) break;
            const found = read(scope);
            if (found.length) return found;
        }
        return read(doc);
    }
    function clean(node) {
        const copy = node.cloneNode(true);
        const originals = [...node.querySelectorAll('*')], copies = [...copy.querySelectorAll('*')];
        originals.forEach((item,index) => {
            const style = item.ownerDocument.defaultView?.getComputedStyle(item);
            if (item.hidden || style?.display === 'none' || style?.visibility === 'hidden') copies[index].remove();
        });
        copy.querySelectorAll(`${excluded},script,style,nav,footer,${editors}`).forEach(item => item.remove());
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
    function resolve(explicit, selected, model, source) {
        if (explicit) {
            const result = normalize(explicit);
            if (!result) throw languageError('Enter a supported programming language, including its version or SQL dialect when needed.');
            return {...result, source:'explicit', confidence:'certain'};
        }
        const unique = new Map<string,any>(selected.map(item => {
            const version = item.label.match(/\d+(?:\.\d+)*/)?.[0] || '';
            const dialect = item.language === 'sql' ? item.label.toLowerCase().replace(/[\d.\s]/g,'') : '';
            return [item.language + ':' + version + ':' + dialect,item];
        }));
        if (unique.size > 1) throw languageError('Language controls disagree. Choose the language for this scan.');
        if (unique.size === 1) return {...[...unique.values()][0], source:'selected', confidence:'certain'};
        const metadata = normalize(model);
        if (metadata) return {...metadata,source:'model',confidence:'certain'};
        const inferred = syntax(source);
        if (inferred) return {...inferred,source:'syntax',confidence:'inferred'};
        throw languageError('The editor language could not be read. Choose the language for this scan.');
    }
    function languageError(message) { return Object.assign(new Error(message),{code:'coding_language_required'}); }
    function answerFormat(source, language, problem) {
        if (language === 'web') return 'multiple_files';
        if (language === 'sql') return 'sql_query';
        if (/\b(?:int|void|fun|fn|func|static void)\s+main\s*\(|__name__\s*==/.test(source)) return 'full_program';
        if (/\bclass\s+\w+/.test(source)) return 'class_method';
        if (/^\s*(?:export\s+)?(?:async\s+)?(?:def|function|fn|func)\s+\w+\s*\(|\b\w+\s+\w+\s*\([^;]*\)\s*\{/m.test(source)) return 'function';
        if (/\b(?:react|frontend component|jsx|tsx)\b/i.test(problem)) return 'component';
        if (/\b(?:input format|standard input|stdin|write a program)\b/i.test(problem)) return 'full_program';
        return 'unknown';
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
        const editor: any = choose(doc,settings.force || Boolean(question)
            || Boolean(doc.querySelector('[data-coding-question],.problem-statement,.problem-description')));
        if (!editor && !question && !settings.force) return null;
        let snapshot = null;
        if (editor) {
            editor.setAttribute('data-browser-assistant-scan-editor',String(++sequence));
            snapshot = await send({action:'codingEditor',operation:'inspect',selector:`[data-browser-assistant-scan-editor="${sequence}"]`});
            if (!snapshot?.ok) {
                // Only plain DOM editors expose complete source without an API.
                if (editor.matches('textarea')) snapshot = {ok:true,value:editor.value,kind:'textarea',complete:true};
                else if (editor.matches('[contenteditable="true"]') && !editor.closest('.cm-editor')) snapshot = {ok:true,value:editor.innerText || editor.textContent,kind:'contenteditable',complete:true};
                else throw new Error('The complete editor code could not be read. Make its API available or paste the starter into a readable editor before scanning.');
            }
        }
        const selected = selectedLanguage(doc,editor);
        if (!settings.explicitLanguage && [...doc.querySelectorAll('[data-code-language],select[name*="lang" i],[role="combobox"][aria-label*="language" i]')]
            .filter(visible).some(node => {
                const control: any = node;
                const label = control.selectedOptions?.[0]?.textContent || control.textContent || control.dataset.codeLanguage;
                return Boolean(label?.trim()) && !normalize(label) && !normalize(control.dataset.codeLanguage);
            })) throw languageError('The selected language is unsupported or unreadable. Choose a supported language explicitly.');
        if (!selected.length && question?.language) selected.push(normalize(question.language));
        const resolved = resolve(settings.explicitLanguage,selected.filter(Boolean),snapshot?.language,snapshot?.value || '');
        const regions = [...doc.querySelectorAll('#codingQuestionInfoContainer,[data-coding-question],.problem-statement,.problem-description,[class*="problemDescription"],[class*="questionDescription"],main,article')]
            .filter(node => visible(node) && !node.matches(editors));
        const region = regions.find(node => !editor || !node.contains(editor)) || regions[0];
        const problem = region ? clean(region) : question?.text;
        if (!problem || problem.length < 20) throw new Error('Show the complete problem statement before scanning. Embedded or inaccessible frames may need to be opened directly.');
        if (problem.length > 60000 || snapshot?.value?.length > 60000) throw new Error('Problem or editor exceeds the 60000-character limit. Scan one complete problem at a time.');
        const source = snapshot?.value || '';
        const context = {page_url:settings.url || doc.location?.href || '',problem_title:question?.title || region?.querySelector('h1,h2')?.textContent?.trim() || '',
            problem_text:problem,language:resolved.language,language_label:resolved.label,language_source:resolved.source,confidence:resolved.confidence,
            editor_language:selected[0]?.language || normalize(snapshot?.language)?.language || null,
            starter_code:source,existing_code:source,answer_format:answerFormat(source,resolved.language,problem),
            editor_kind:snapshot?.kind || 'none',extraction_complete:snapshot?.complete ?? false};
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
