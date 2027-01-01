// Serialized by chrome.scripting into the page's MAIN world to access editor APIs.
function browserAssistantEditor(operation: string, selector: string, expected: string, value: string) {
    try {
        if (operation === 'readProject' || operation === 'writeProject') {
            const files = { html: '#htmlEditor', css: '#cssEditor', javascript: '#javascriptEditor' };
            const editors: Record<string, AssistantAceEditor> = {};
            for (const [name, id] of Object.entries(files)) {
                const matches = [...document.querySelectorAll<AssistantEditorElement>(id)];
                if (matches.length !== 1 || !matches[0].matches('.ace_editor') || matches[0].closest('#assistant-root')) throw new Error('Web project editor missing: ' + name);
                const editor = matches[0].env?.editor;
                if (!editor || editor.getReadOnly()) throw new Error('Web project editor is unavailable or read-only: ' + name);
                editors[name] = editor;
            }
            const readFiles = () => Object.fromEntries(Object.entries(editors).map(([name, editor]) => [name, editor.getValue()]));
            const before = readFiles();
            if (operation === 'writeProject') {
                const previous = JSON.parse(expected);
                const replacement = JSON.parse(value);
                for (const name of Object.keys(files)) {
                    if (typeof replacement[name] !== 'string' || previous[name] !== before[name]) throw new Error('A project file changed while generating code: ' + name);
                }
                try {
                    const normEol = (s: string) => s.replace(/\r\n?/g, '\n');
                    for (const name of Object.keys(files)) editors[name].setValue(replacement[name], -1);
                    for (const name of Object.keys(files)) if (normEol(editors[name].getValue()) !== normEol(replacement[name])) throw new Error('Project write verification failed: ' + name);
                } catch (error) {
                    for (const name of Object.keys(files)) editors[name].setValue(before[name], -1);
                    throw error;
                }
            }
            return { ok: true, value: JSON.stringify(readFiles()) };
        }
        const nodes = [...document.querySelectorAll<AssistantEditorElement>(selector)].filter(node => node.getClientRects().length > 0 && !node.closest('#assistant-root'));
        if (nodes.length !== 1) throw new Error('Expected one visible code editor.');
        const node = nodes[0];
        let read, write;
        if (node.matches('.monaco-editor')) {
            const editors = window.monaco?.editor?.getEditors?.() || [];
            const editor = editors.find(item => item.getDomNode() === node);
            if (editor) {
                if (editor.getOption(window.monaco.editor.EditorOption.readOnly)) throw new Error('Monaco editor API is unavailable or read-only.');
                const model = editor.getModel();
                read = () => model.getValue();
                write = code => { editor.pushUndoStop(); editor.executeEdits('browser-assistant', [{ range: model.getFullModelRange(), text: code }]); editor.pushUndoStop(); };
            } else {
                const inputArea = node.querySelector('textarea.inputarea') as HTMLTextAreaElement | null;
                if (!inputArea) throw new Error('Monaco editor API is unavailable or read-only.');
                read = () => {
                    const lines = [...node.querySelectorAll('.view-lines .view-line')];
                    return lines.length
                        ? lines.map(l => (l.textContent || '').replace(/\u00a0/g, ' ')).join('\n')
                        : (inputArea.value || '');
                };
                write = code => {
                    inputArea.focus();
                    try { document.execCommand('selectAll', false); } catch {}
                    let inserted = false;
                    try { inserted = document.execCommand('insertText', false, code); } catch {}
                    if (!inserted) {
                        try {
                            if (typeof DataTransfer !== 'undefined' && typeof ClipboardEvent !== 'undefined') {
                                const dt = new DataTransfer();
                                dt.setData('text/plain', code);
                                const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
                                inserted = !inputArea.dispatchEvent(ev);
                            }
                        } catch {}
                    }
                    if (!inserted) {
                        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(inputArea, code);
                        inputArea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: code }));
                        inputArea.dispatchEvent(new Event('change', { bubbles: true }));
                    }
                };
            }
        } else if (node.matches('.ace_editor')) {
            const editor = node.env?.editor;
            if (!editor || editor.getReadOnly()) throw new Error('Ace editor is unavailable or read-only.');
            read = () => editor.getValue(); write = code => editor.setValue(code, -1);
        } else if (node.matches('.CodeMirror')) {
            const editor = node.CodeMirror;
            if (!editor || editor.getOption('readOnly')) throw new Error('CodeMirror is unavailable or read-only.');
            read = () => editor.getValue(); write = code => editor.setValue(code);
        } else if (node.matches('.cm-editor')) {
            const cmContent = node.querySelector('.cm-content') as HTMLElement | null;
            const view = (node as any).cmView?.view || (cmContent as any)?.cmView?.view || (node as any).view;
            if (view?.state?.readOnly || cmContent?.getAttribute('contenteditable') === 'false') {
                throw new Error('CodeMirror 6 editor is unavailable or read-only.');
            }
            if (!view?.dispatch && !cmContent) throw new Error('CodeMirror 6 editor is unavailable or read-only.');
            read = () => view?.state?.doc ? view.state.doc.toString() : (cmContent?.innerText || cmContent?.textContent || '').replace(/\u00a0/g, ' ');
            write = code => {
                if (view?.dispatch && view?.state?.doc) {
                    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: code } });
                } else if (cmContent) {
                    cmContent.focus();
                    const sel = window.getSelection?.();
                    const range = document.createRange();
                    range.selectNodeContents(cmContent);
                    sel?.removeAllRanges();
                    sel?.addRange(range);
                    if (!document.execCommand?.('insertText', false, code)) cmContent.textContent = code;
                    cmContent.dispatchEvent(new Event('input', { bubbles: true }));
                }
            };
        } else if ((node as HTMLElement).isContentEditable || node.getAttribute('contenteditable') === 'true' || node.getAttribute('contenteditable') === '') {
            if (node.getAttribute('aria-readonly') === 'true') throw new Error('Code editor is read-only.');
            read = () => (node as HTMLElement).innerText || node.textContent || '';
            write = code => {
                (node as HTMLElement).focus();
                const sel = window.getSelection?.();
                const range = document.createRange();
                range.selectNodeContents(node);
                sel?.removeAllRanges();
                sel?.addRange(range);
                if (!document.execCommand?.('insertText', false, code)) node.textContent = code;
                node.dispatchEvent(new Event('input', { bubbles: true }));
            };
        } else {
            if (node.disabled || node.readOnly) throw new Error('Code editor is read-only.');
            read = () => node.value;
            write = code => {
                Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(node, code);
                node.dispatchEvent(new Event('input', { bubbles: true }));
                node.dispatchEvent(new Event('change', { bubbles: true }));
            };
        }
        if (operation === 'write') {
            const normEol = (s: string) => String(s).replace(/\r\n?/g, '\n');
            if (typeof value !== 'string' || normEol(read()) !== normEol(expected)) throw new Error('Editor changed while generating code.');
            write(value);
            if (normEol(read()) !== normEol(value)) throw new Error('Editor did not retain the generated code.');
        }
        return { ok: true, value: read() };
    } catch (error) { return { ok: false, error: error.message }; }
}

// Run the IDE's normal paste and autosave flow. The terminal only verifies and
// grades the saved file; generated source is never passed to the shell.
async function browserAssistantOnlineIde(action: string, workspace: string, questionId: string, token: string, source: string, targetFile?: string, expected?: string) {
    if (location.origin !== 'https://ide.ccbp.in' || location.pathname.replace(/\/$/, '') !== `/playground/${workspace}`) return null;
    if (workspace !== workspace.trim() || !/^[a-z0-9]{6,24}$/i.test(workspace) || questionId?.length !== 36 || !/^[a-f0-9-]{36}$/i.test(questionId)
        || token?.length !== 36 || !/^[a-f0-9-]{36}$/i.test(token)) return {ok:false,error:'Invalid IDE workspace or run identifier.'};
    const safeFile = value => typeof value === 'string' && value === value.trim() && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\.js$/.test(value) && !value.includes('..');
    if (targetFile !== undefined && !safeFile(targetFile)) return {ok:false,error:'A safe JavaScript target filename is required.'};
    if (action === 'runOnlineIde' && (!safeFile(targetFile) || typeof expected !== 'string')) return {ok:false,error:'Inspect the target JavaScript file before generating or writing code.'};
    const visible = node => node.getClientRects().length > 0;
    const inputs = [...document.querySelectorAll('.xterm-helper-textarea[aria-label="Terminal input"]')].filter(visible);
    if (inputs.length !== 1) return {ok:false,retry:inputs.length === 0,error:'A unique IDE terminal is required.'};
    const input = inputs[0] as HTMLTextAreaElement;
    const rowContainer = input.closest('.xterm')?.querySelector('.xterm-rows');
    const rows = () => [...(rowContainer?.children || [])].map(row => row.textContent.trim()).filter(Boolean);
    const finishMarker = `BA_RESULT_${token}`;
    const saveMarker = `BA_APP_JS_NOT_SAVED_${token}`;
    const reportPrefix = `https://learning.ccbp.in/ide-coding-submission/${questionId}/`;
    const reports = lines => {
        const text = lines.join('');
        return text.split(reportPrefix).slice(1).map(fragment=>fragment.match(/^[a-f0-9-]{36}/i)?.[0]).filter(Boolean);
    };
    const key = '__browserAssistantOnlineIdeRun';
    const inspectionKey = '__browserAssistantOnlineIdeInspection';
    const previous = window[key];
    if (action === 'onlineIdeStatus') {
        if (previous?.token !== token) return {ok:false,error:'The IDE reloaded or its run could not be identified.'};
        const lines = rows();
        const finishRe = new RegExp(`^${finishMarker}:(\\d+)$`);
        const result = lines.find(line => finishRe.test(line));
        if (!result) return {ok:true,done:false};
        const index = lines.findLastIndex(line=>line.includes('Open Submission URL'));
        const report = index >= 0 && reports(lines.slice(index)).find(id=>!previous.reports.includes(id));
        const passed = result === `${finishMarker}:0` && Boolean(report) && index > 0
            && lines.slice(Math.max(0,index-3),index).includes('All test cases passed');
        return {ok:true,done:true,passed,submitted:Boolean(report),saveUnconfirmed:lines.includes(saveMarker),url:report ? reportPrefix + report : null};
    }
    if (previous?.token === token) return {ok:false,error:'This IDE run was already started. Check the terminal.'};
    if (document.visibilityState !== 'visible') return {ok:false,error:'Keep the matching IDE tab active to submit.'};
    const before = rows();
    const prompt = before.at(-1)?.match(/^nxtwave@([a-z0-9]+):~\/nodejs\/coding-practices\/([a-z0-9_-]+)\$$/i);
    if (!prompt || prompt[1] !== workspace) return {ok:false,retry:true,error:'Waiting for the correct workspace shell prompt.'};
    if (reports(before).length && before.includes('All test cases passed')) return {ok:true,alreadyPassed:true};
    let filename = targetFile;
    const discover = () => {
        const names = new Set<string>();
        for (const node of [...document.querySelectorAll<HTMLElement>('div[title]')].filter(visible)) {
            const name = node.getAttribute('title');
            if (safeFile(name) && !/(?:^|[._-])(?:test|spec|config|bundle)(?:[._-]|$)/i.test(name)) names.add(name);
        }
        const models = window.monaco?.editor?.getModels?.() || [];
        const uris = [...models.map(model => model.uri?.toString()),
            ...[...document.querySelectorAll('.monaco-editor[data-uri]')].filter(visible).map(node=>node.getAttribute('data-uri'))];
        for (const uri of uris) {
            const match = typeof uri === 'string' && uri.match(new RegExp('/' + prompt[2] + '/([^/]+)$'));
            if (uri?.startsWith('file:///') && match && safeFile(match[1])
                && !/(?:^|[._-])(?:test|spec|config|bundle)(?:[._-]|$)/i.test(match[1])) names.add(match[1]);
        }
        return [...names];
    };
    let candidates = filename ? [filename] : discover();
    if (!candidates.length) {
        const folders = [...document.querySelectorAll<HTMLElement>('div[title=""] span')]
            .filter(node=>visible(node) && node.textContent.trim() === prompt[2]);
        if (folders.length === 1) {
            folders[0].click();
            await new Promise(resolve=>setTimeout(resolve,150));
            candidates = filename ? [filename] : discover();
        }
    }
    if (candidates.length !== 1) return {ok:false,retry:candidates.length === 0,error:candidates.length ? 'Several JavaScript files are available. Specify the required file before continuing.' : 'Waiting for the workspace JavaScript file in Explorer.'};
    filename = candidates[0];
    const findFile = () => [...document.querySelectorAll<HTMLElement>(`div[title="${filename}"]`)].filter(visible);
    const findEditor = () => {
        const editors = [...document.querySelectorAll('.monaco-editor[data-uri]')].filter(node => {
            const uri = node.getAttribute('data-uri');
            return visible(node) && uri?.startsWith('file:///') && uri.endsWith(`/${prompt[2]}/${filename}`);
        });
        return editors.length === 1 ? editors[0] : null;
    };
    const files = findFile();
    if (files.length > 1) return {ok:false,error:'The target file is ambiguous in Explorer.'};
    if (files.length === 1) {
        files[0].click();
        await new Promise(resolve=>setTimeout(resolve,200));
    }
    const editor = findEditor();
    if (!editor) {
        return {ok:false,retry:true,error:`Waiting for the correct workspace ${filename} editor.`};
    }
    const editorInput = editor.querySelector<HTMLTextAreaElement>('textarea.inputarea');
    const renderedCode = editor.querySelector('.view-lines');
    if (!editorInput || !renderedCode?.querySelector('.view-line')) return {ok:false,retry:true,error:`Waiting for the ${filename} editor input.`};
    const instance = window.monaco?.editor?.getEditors?.().find(instance => instance.getDomNode() === editor);
    const model = instance?.getModel();
    if (model?.uri && model.uri.toString() !== editor.getAttribute('data-uri')) return {ok:false,error:'The editor model does not match the inspected workspace file.'};
    const isEmpty = () => {
        if (model) return model.getValue() === '';
        // The portal bundles Monaco without a global editor API. Require the
        // visible first and only row to be blank; never select or replace text.
        const lineNumbers = editor.querySelectorAll('.margin-view-overlays .line-numbers');
        return lineNumbers.length === 1 && lineNumbers[0].textContent.trim() === '1'
            && renderedCode.querySelectorAll('.view-line').length === 1 && !renderedCode.textContent.trim();
    };
    const read = () => model ? (typeof model.getValue() === 'string' ? model.getValue() : null) : isEmpty() ? '' : null;
    const currentSource = read();
    if (action === 'inspectOnlineIde') {
        if (currentSource === null) return {ok:false,error:`The complete contents of ${filename} cannot be read safely. Open the file and review it.`};
        if (new TextEncoder().encode(currentSource).length > 12000) return {ok:false,error:'The starter file exceeds the 12 KB inspection limit. Review it before continuing.'};
        window[inspectionKey] = {token,workspace,questionId,filename,source:currentSource,uri:editor.getAttribute('data-uri')};
        return {ok:true,targetFile:filename,source:currentSource};
    }
    const inspected = window[inspectionKey];
    if (!inspected || inspected.token !== token || inspected.workspace !== workspace || inspected.questionId !== questionId
        || inspected.filename !== filename || inspected.source !== expected || inspected.uri !== editor.getAttribute('data-uri')
        || currentSource !== expected) return {ok:false,error:'The target file changed or was not inspected before generating code.'};
    if (instance && window.monaco?.editor?.EditorOption?.readOnly !== undefined
        && instance.getOption(window.monaco.editor.EditorOption.readOnly)) return {ok:false,error:`The ${filename} editor is read-only.`};
    if (typeof source !== 'string' || !source.trim() || new TextEncoder().encode(source).length > 12000) return {ok:false,error:'A complete JavaScript source of at most 12 KB is required.'};
    const canReplace = currentSource !== '' && model && instance
        && window.monaco?.editor?.EditorOption?.readOnly !== undefined
        && !instance.getOption(window.monaco.editor.EditorOption.readOnly);
    if (currentSource !== '' && !canReplace) return {ok:false,error:`The complete ${filename} model is not available for a safe replacement.`};
    const code = source.replace(/\r\n?/g, '\n');
    const bytes = new TextEncoder().encode(code);
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
    if (document.visibilityState !== 'visible' || findEditor() !== editor || read() !== currentSource) {
        return {ok:false,error:`The ${filename} editor changed before pasting.`};
    }
    editorInput.focus();
    if (document.activeElement !== editorInput || editorInput.readOnly || editorInput.disabled) {
        return {ok:false,error:`The ${filename} editor is not available for editing.`};
    }
    if (canReplace) {
        instance.pushUndoStop();
        instance.executeEdits('browser-assistant', [{range:model.getFullModelRange(),text:code}]);
        instance.pushUndoStop();
    } else {
        const pasteData = new DataTransfer();
        pasteData.setData('text/plain', code);
        editorInput.dispatchEvent(new ClipboardEvent('paste', {clipboardData:pasteData,bubbles:true,cancelable:true,composed:true}));
    }
    const pasteDeadline = Date.now() + 1500;
    const didPaste = () => model ? model.getValue().replace(/\r\n?/g, '\n') === code.replace(/\r\n?/g, '\n') : Boolean(renderedCode.textContent.trim());
    while (!didPaste() && Date.now() < pasteDeadline && document.activeElement === editorInput && findEditor() === editor) {
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!didPaste() || findEditor() !== editor || document.activeElement !== editorInput || document.visibilityState !== 'visible') {
        return {ok:false,error:`The IDE did not confirm the paste into ${filename}. Check the editor before trying again.`};
    }
    // Check exact saved bytes before grading; allow time for the IDE's autosave.
    // All interpolated values have restricted alphabets.
    const saved = `printf '%s  ${filename}\\n' '${digest}' | sha256sum --check --status`;
    const echoMarker = `BA_COMMAND_${token}`;
    const command = `( for ba_try in 1 2 3 4 5 6 7 8 9 10; do ${saved} && break; sleep 0.5; done; if ${saved}; then node --check ${filename} && ccbp submit ${workspace}; else printf '%s\\n' ${saveMarker}; false; fi ); printf '\\n${finishMarker}:%s\\n' "$?" #${echoMarker}`;
    if (rows().at(-1) !== before.at(-1)) return {ok:false,error:`Code is in ${filename}, but the IDE terminal changed before grading.`};
    input.focus();
    if (document.activeElement !== input) return {ok:false,error:'The IDE terminal could not be focused.'};
    const data = new DataTransfer();
    data.setData('text/plain',command);
    window[key] = {token,reports:reports(before)};
    input.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && document.activeElement === input && document.visibilityState === 'visible') {
        if (rows().join('').endsWith(`#${echoMarker}`)) {
            input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true,cancelable:true}));
            return {ok:true,started:true};
        }
        await new Promise(resolve=>setTimeout(resolve,50));
    }
    return {ok:false,error:'The IDE did not confirm terminal input. Check the terminal before running any command.'};
}

// Keep complete models on their DOM nodes in the content script's world. Ace
// recycles viewport rows when scrolling, so rendered text is not an option ID.
var browserAssistantMcqSnippetCache = new WeakMap();
function browserAssistantCacheMcqSnippets(snapshot) {
    const nodes = [...document.querySelectorAll<AssistantEditorElement>('.ace_editor,.monaco-editor,.CodeMirror')]
        .filter(node => node.getClientRects().length && !node.closest('#assistant-root'));
    if (!Array.isArray(snapshot.editorSources) || nodes.length !== snapshot.editorSources.length
        || snapshot.editorSources.some(value => typeof value !== 'string')) return;
    nodes.forEach((node, index) => browserAssistantMcqSnippetCache.set(node, snapshot.editorSources[index]));
}
function browserAssistantCachedMcqSnippet(node) {
    return browserAssistantMcqSnippetCache.get(node);
}

// Read-only snapshot of complete editor models, including offscreen lines.
// DOM .ace_line/.view-line nodes contain only the current viewport.
function browserAssistantReadMcqSnippets() {
    try {
        const completeAceDom = node => {
            const lines = [...node.querySelectorAll('.ace_line')];
            const numbers = [...node.querySelectorAll('.ace_gutter-cell')].map(item => Number((item.textContent || '').trim()));
            const bar = node.querySelector('.ace_scrollbar-v .ace_scrollbar-inner');
            if (!lines.length || numbers.length !== lines.length || !numbers.every((number,index)=>number===index+1)) return null;
            const rowHeight = lines[0].getBoundingClientRect().height;
            const totalHeight = bar ? Math.max(bar.scrollHeight || 0, parseFloat(bar.style.height) || 0) : 0;
            // No scrollbar measurement means the visible rows cannot prove
            // completeness. Never guess from the first screen of long code.
            if (!(rowHeight > 0 && totalHeight > 0) || totalHeight > rowHeight*lines.length+1) return null;
            return lines.map(line=>line.textContent || '').join('\n');
        };
        const nodes = [...document.querySelectorAll<AssistantEditorElement>('.ace_editor,.monaco-editor,.CodeMirror')]
            // MCQ pages sometimes reuse the coding editor's ID for a read-only
            // pseudocode panel. This function only reads; the background origin
            // check limits it to the learning portal, including SPA routes.
            .filter(node => node.getClientRects().length && !node.closest('#assistant-root'));
        const sources = [], editorSources = [];
        for (const node of nodes) {
            let value;
            if (node.matches('.ace_editor')) value = node.env?.editor?.getValue()
                ?? node.env?.editor?.session?.getValue() ?? completeAceDom(node);
            else if (node.matches('.CodeMirror')) value = node.CodeMirror?.getValue();
            else {
                const editor = window.monaco?.editor?.getEditors?.().find(item => item.getDomNode() === node);
                value = editor?.getModel()?.getValue();
                if (typeof value !== 'string' && nodes.length === 1) {
                    const models=window.monaco?.editor?.getModels?.() || [];
                    if (models.length===1) value=models[0].getValue();
                }
            }
            if (typeof value !== 'string') throw new Error('Full snippet editor model is unavailable; refusing to solve from partial lines.');
            editorSources.push(value);
            if (value.trim() && !sources.includes(value)) sources.push(value);
        }
        if (editorSources.join('\n').length > 50000) throw new Error('Code snippets exceed the 50000-character limit; no code was truncated.');
        return {ok:true,sources,editorSources};
    } catch (error) { return {ok:false,error:error.message}; }
}

// Run in the page's main world so the practice page receives the drag data.
async function browserAssistantOrderingDrag(prompt: string, optionTexts: string[], from: number, to: number) {
    try {
        const normalize = value => (value || '').replace(/\s+/g, ' ').trim();
        if (!Array.isArray(optionTexts)
            || !Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0) return { ok: false };
        const requestedPrompt = normalize(prompt);
        if (!requestedPrompt) return { ok: false };
        const expectedTexts = optionTexts.map(normalize);
        const uniqueTexts = new Set(expectedTexts);
        if (uniqueTexts.size !== expectedTexts.length) return { ok: false };
        const rows = () => {
            const question = document.querySelector('#generic-question-container');
            if (normalize(question?.querySelector('#generic-question-wrapper-id')?.textContent) !== requestedPrompt) return [];
            const visible = [...question.querySelectorAll('.drag-and-drop-option-label')]
                .filter(label => label.getClientRects().length)
                .map(label => ({
                    label, row: label.parentElement, text: normalize(label.textContent),
                    handle: label.parentElement?.querySelector('.drag-icon-container[draggable="true"]'),
                }))
                // The portal renders a copy of the option while dragging. Only
                // the real option has a draggable handle.
                .filter(row => row.handle);
            return visible.length === expectedTexts.length && visible.every(row => uniqueTexts.has(row.text))
                && new Set(visible.map(row => row.text)).size === uniqueTexts.size ? visible : [];
        };
        const before = rows();
        if (before.length !== expectedTexts.length || before.some((row, index) => row.text !== expectedTexts[index])
            || from >= before.length || to >= before.length) return { ok: false };
        if (from === to) return { ok: true };
        const moving = before[from].text;
        const destination = before[to].text;
        const findRow = text => rows().find(row => row.text === text);
        const didMove = () => rows()[to]?.text === moving;
        const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
        const center = node => {
            const rect = node.getBoundingClientRect();
            return { node, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
        };
        const unchangedRows = () => {
            const current = rows();
            return current.length === before.length && current.every((row, index) => row.text === expectedTexts[index]) ? current : [];
        };
        const pressHandle = (original, pressed) => {
            const point = () => center(findRow(moving)?.handle || original);
            const init = {
                bubbles: true, cancelable: true, button: 0, buttons: pressed ? 1 : 0,
            };
            const pointer = point();
            if (typeof PointerEvent === 'function' && !pointer.node.dispatchEvent(new PointerEvent(
                pressed ? 'pointerdown' : 'pointerup',
                { ...init, clientX: pointer.clientX, clientY: pointer.clientY, pointerType: 'mouse', pointerId: 1, isPrimary: true },
            )) && pressed) return;
            const mouse = point();
            mouse.node.dispatchEvent(new MouseEvent(pressed ? 'mousedown' : 'mouseup', {
                ...init, clientX: mouse.clientX, clientY: mouse.clientY,
            }));
        };

        const portalGrip = before[from].row.hasAttribute('data-handler-id') || before[from].handle.querySelector('svg');
        for (const mode of portalGrip ? ['handle', 'row', 'press'] : ['row', 'handle', 'press']) {
            if (mode === 'press' && typeof MouseEvent !== 'function') break;
            const current = unchangedRows();
            if (!current.length) break;
            const handle = current[from].handle;
            let source = handle;
            let started = false;
            const dataTransfer = new DataTransfer();
            dataTransfer.setData('text/plain', moving);
            dataTransfer.effectAllowed = 'move';
            const send = ({node, clientX, clientY}, type) => node.dispatchEvent(new DragEvent(type, {
                bubbles: true, cancelable: true, dataTransfer, clientX, clientY,
            }));
            const target = () => {
                const row = findRow(destination);
                if (!row) return null;
                const node = mode === 'handle' ? row.handle : row.label;
                const { clientX } = center(node);
                const bounds = (mode === 'handle' ? row.handle : row.row).getBoundingClientRect();
                const clientY = bounds.top + bounds.height * (from > to ? 0.25 : 0.75);
                if (mode === 'handle') return { node, clientX, clientY };
                const hit = document.elementFromPoint?.(clientX, clientY);
                return { node: hit && row.row.contains(hit) ? hit : row.label, clientX, clientY };
            };
            try {
                if (mode === 'press') {
                    // Some practice rows become draggable only after the handle is pressed.
                    pressHandle(handle, true);
                    await wait(100);
                    const armed = unchangedRows()[from];
                    if (!armed?.row.matches('[draggable="true"]')) break;
                    source = armed.row;
                }
                started = send({ ...center(findRow(moving)?.handle || handle), node: source }, 'dragstart');
                if (!started) continue;
                // A drag handler can render fresh row nodes between events.
                await wait(220);
                dataTransfer.dropEffect = 'move';
                const entered = target();
                if (!entered) break;
                send(entered, 'dragenter');
                // The portal can commit the move on hover. Stop targeting the
                // destination once its position changes.
                await wait(0);
                if (!didMove()) {
                    const hovered = target();
                    if (!hovered) break;
                    send(hovered, 'dragover');
                    await wait(220);
                    if (!didMove()) {
                        const dropped = target();
                        if (!dropped) break;
                        send(dropped, 'drop');
                    }
                }
            } finally {
                if (started) {
                    const latest = findRow(moving);
                    const endSource = latest && (source.matches('.drag-icon-container') ? latest.handle : latest.row);
                    send(center(endSource || source), 'dragend');
                }
                if (mode === 'press') pressHandle(handle, false);
            }
            for (let attempt = 0; attempt < 10; attempt++) {
                await wait(160);
                if (didMove()) return { ok: true };
            }
        }
        return { ok: false };
    } catch (error) { return { ok: false, error: error.message }; }
}
// Executed in the page world with the same sender/frame checks as editor reads.
// This adapter is deliberately read-only and never traverses cross-origin frames.
function browserAssistantInspectEditor(selector: string) {
    try {
        const excluded = '#assistant-root,#assistant-journal,#assistant-agentic-root,#assistant-automation-notice';
        const strictSnippet = '#mark-down,[data-testid="markdown-codeblock"],[data-track-load="description_content"],#qd-content,.problem-statement,.problem-description,[class*="problemDescription" i],[class*="questionDescription" i],[class*="problemStatement" i],[class*="CodingQuestionTabs" i]';
        const queryAllDeep = (root: Document | ShadowRoot, sel: string): Element[] => {
            const direct = [...(root.querySelectorAll?.(sel) || [])];
            const all = root.querySelectorAll?.('*');
            if (!all?.length) return direct;
            const seen = new Set(direct);
            const queue: ShadowRoot[] = [];
            for (const el of all) if ((el as any).shadowRoot) queue.push((el as any).shadowRoot);
            while (queue.length) {
                const shadow = queue.shift()!;
                for (const match of shadow.querySelectorAll?.(sel) || []) {
                    if (!seen.has(match)) { seen.add(match); direct.push(match); }
                }
                for (const el of shadow.querySelectorAll?.('*') || []) {
                    if ((el as any).shadowRoot) queue.push((el as any).shadowRoot);
                }
            }
            return direct;
        };
        const isVisible = (node: Element, rootDoc: Document) => node.getClientRects().length > 0
            && !node.closest?.(excluded)
            && rootDoc.defaultView?.getComputedStyle?.(node)?.visibility !== 'hidden';
        const isReadOnlyNode = (node: Element) => Boolean(node.matches?.('[readonly],[disabled],[aria-readonly="true"],.ace_read-only,.cm-readonly'))
            || Boolean(node.querySelector?.('textarea[readonly],textarea[disabled],[contenteditable="false"][role="textbox"]'));
        const hasRunSubmitNear = (node: Element, boundary: Element | null, rootDoc: Document) => {
            for (let scope: Element | null = node.parentElement || (node.getRootNode?.() as any)?.host || null; scope && scope !== boundary && scope !== rootDoc.body; scope = scope.parentElement || (scope.getRootNode?.() as any)?.host || null) {
                if ([...scope.querySelectorAll('button,[role="button"]')].some(btn => isVisible(btn, rootDoc)
                    && /^(?:run|submit)(?: code| solution)?$/i.test((btn.textContent || '').trim()))) return true;
            }
            return false;
        };
        const isSnippet = (node: Element, rootDoc: Document) => {
            if (node.closest?.(strictSnippet)) return true;
            for (let cursor: Element | null = node.parentElement || (node.getRootNode?.() as any)?.host || null; cursor; cursor = cursor.parentElement || (cursor.getRootNode?.() as any)?.host || null) {
                if (cursor.matches?.(strictSnippet)) return true;
                const cls = cursor.getAttribute?.('class') || '';
                if (/(?:problemDescription|questionDescription|problemStatement|CodingQuestionTabs)/i.test(cls)) return true;
            }
            const info = node.closest?.('#codingQuestionInfoContainer');
            return Boolean(info && !hasRunSubmitNear(node, info, rootDoc));
        };
        const findReactEditor = (startNode: Element | null, matcher: (candidate: any) => boolean) => {
            const seen = new Set<any>();
            const checkValue = (value: any, depth: number): any => {
                if (!value || depth > 3 || seen.has(value)) return null;
                if (typeof value === 'object' || typeof value === 'function') {
                    seen.add(value);
                    if (matcher(value)) return value;
                    if ('current' in value && value.current) {
                        const hit = checkValue(value.current, depth + 1);
                        if (hit) return hit;
                    }
                    if ('editor' in value && value.editor && value.editor !== value) {
                        const hit = checkValue(value.editor, depth + 1);
                        if (hit) return hit;
                    }
                    if ('view' in value && value.view && value.view !== value) {
                        const hit = checkValue(value.view, depth + 1);
                        if (hit) return hit;
                    }
                    if ('editorView' in value && value.editorView && value.editorView !== value) {
                        const hit = checkValue(value.editorView, depth + 1);
                        if (hit) return hit;
                    }
                    if ('ref' in value && value.ref && value.ref !== value) {
                        const hit = checkValue(value.ref, depth + 1);
                        if (hit) return hit;
                    }
                }
                return null;
            };
            try {
                for (let cursor: Element | null = startNode, steps = 0; cursor && steps < 12; cursor = cursor.parentElement, steps++) {
                    const keys = Object.keys(cursor).filter(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$') || k.startsWith('__reactProps$'));
                    for (const key of keys) {
                        const root = (cursor as any)[key];
                        const propsHit = checkValue(root?.memoizedProps || root, 0);
                        if (propsHit) return propsHit;
                        let fiber = root;
                        for (let f = 0; fiber && f < 16; f++, fiber = fiber.return) {
                            const hit = checkValue(fiber.stateNode, 0) || checkValue(fiber.memoizedProps, 0) || checkValue(fiber.ref, 0);
                            if (hit) return hit;
                            let hook = fiber.memoizedState;
                            for (let h = 0; hook && h < 12; h++, hook = hook.next) {
                                const hookHit = checkValue(hook.memoizedState, 0);
                                if (hookHit) return hookHit;
                            }
                        }
                    }
                }
            } catch { /* Optional React internals fallback. */ }
            return null;
        };

        let hostDoc: Document = document;
        let hostWin: any = window;
        let nodes: Element[] = [];
        if (selector) {
            nodes = queryAllDeep(document, selector).filter(node => node.getClientRects().length > 0
                && !node.closest?.('#assistant-root,#assistant-journal,#assistant-agentic-root'));
            if (!nodes.length) {
                for (const frame of document.querySelectorAll?.('iframe') || []) {
                    try {
                        const frameDoc = frame.contentDocument;
                        const frameWin = frame.contentWindow as any;
                        if (!frameDoc || !frameWin || frame.getClientRects().length === 0) continue;
                        const inner = queryAllDeep(frameDoc, selector).filter(node => node.getClientRects().length > 0);
                        if (inner.length) {
                            nodes = inner;
                            hostDoc = frameDoc;
                            hostWin = frameWin;
                            break;
                        }
                    } catch { /* Cross-origin frames remain isolated. */ }
                }
            }
            if (nodes.length !== 1) throw new Error('Select one visible solution editor.');
        } else {
            const richSel = '.monaco-editor,.ace_editor,.CodeMirror,.cm-editor';
            const rich = queryAllDeep(document, richSel).filter(node => !node.parentElement?.closest?.(richSel)
                && isVisible(node, document) && !isReadOnlyNode(node) && !isSnippet(node, document));
            const byAction = rich.filter(node => hasRunSubmitNear(node, null, document));
            nodes = rich.length === 1 ? rich : byAction.length === 1 ? byAction : [];
            if (nodes.length !== 1) throw new Error('Select one visible solution editor.');
        }
        const node: any = nodes[0];
        const cleanPath = (raw: unknown) => typeof raw === 'string' ? raw.trim().replace(/^\/+/, '') : '';
        const languageFromFile = (file: string | null) => {
            if (!file) return null;
            const ext = file.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
            return ({
                js: 'javascript', cjs: 'javascript', mjs: 'javascript', jsx: 'javascript',
                ts: 'typescript', tsx: 'typescript', py: 'python', java: 'java',
                cpp: 'cpp', cc: 'cpp', cxx: 'cpp', c: 'c', cs: 'csharp',
                go: 'go', rs: 'rust', php: 'php', sql: 'sql', rb: 'ruby',
                html: 'html', css: 'css',
            } as Record<string, string>)[ext || ''] || null;
        };
        const readSandpackWorkspace = (wrapper: Element | null) => {
            if (!wrapper) return null;
            const fileSet = new Set<string>();
            for (const item of wrapper.querySelectorAll('.sp-file-explorer button[title], .sp-tab-button[title]')) {
                const name = cleanPath(item.getAttribute('title'));
                if (name) fileSet.add(name);
            }
            const activeNode = wrapper.querySelector('.sp-tab-button[data-active="true"][title], .sp-explorer[data-active="true"][title]');
            const activeFile = cleanPath(activeNode?.getAttribute('title')) || null;
            if (activeFile) fileSet.add(activeFile);
            const workspaceFiles: Record<string, string> = {};
            try {
                const fiberKey = Object.keys(wrapper).find(key => key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$'));
                let fiber = fiberKey ? (wrapper as any)[fiberKey] : null;
                let foundFiles: Record<string, any> | null = null;
                for (let depth = 0; fiber && depth < 35; depth++, fiber = fiber.return) {
                    const candidate = fiber.memoizedProps?.files || fiber.memoizedProps?.value?.files || fiber.memoizedProps?.value?.sandpack?.files;
                    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)
                        && Object.values(candidate).some(entry => typeof entry === 'string' || typeof (entry as any)?.code === 'string')) {
                        foundFiles = candidate;
                        break;
                    }
                }
                if (foundFiles) {
                    let totalChars = 0;
                    const allowed = /\.(?:js|cjs|mjs|jsx|ts|tsx|json|md|txt|http|py|java|cpp|cc|c|cs|go|rs|php|sql|html|css|yml|yaml)$/i;
                    for (const name of Object.keys(foundFiles).sort()) {
                        const rel = cleanPath(name);
                        if (!rel || rel.includes('..') || /(?:^|\/)(?:node_modules|\.git)(?:\/|$)|(?:package-lock\.json|bun\.lock|yarn\.lock)$/i.test(rel)) continue;
                        if (!allowed.test(rel)) continue;
                        fileSet.add(rel);
                        const entry = foundFiles[name];
                        const source = typeof entry === 'string' ? entry : typeof entry?.code === 'string' ? entry.code : null;
                        if (typeof source !== 'string' || source.length > 12000 || totalChars + source.length > 24000) continue;
                        workspaceFiles[rel] = source;
                        totalChars += source.length;
                    }
                }
            } catch { /* React internals are optional; DOM file list remains authoritative. */ }
            return {
                activeFile,
                projectFiles: [...fileSet],
                workspaceFiles: Object.keys(workspaceFiles).length ? workspaceFiles : undefined,
            };
        };
        const cm6View = (target: any) => {
            const cmContent: any = target.querySelector?.('.cm-content');
            const cmLine: any = cmContent?.querySelector?.('.cm-line');
            return hostWin.EditorView?.findFromDOM?.(target)
                || (cmContent && hostWin.EditorView?.findFromDOM?.(cmContent))
                || hostWin.CodeMirror?.EditorView?.findFromDOM?.(target)
                || cmContent?.cmView?.view
                || cmContent?.cmView?.rootView?.view
                || target.cmView?.view
                || cmContent?.cmTile?.root?.view
                || cmContent?.cmTile?.view
                || target.cmTile?.view
                || cmLine?.cmView?.rootView?.view
                || findReactEditor(target, c => Boolean(c?.state?.doc && typeof c?.dispatch === 'function'));
        };
        let value, language = null, kind, complete = true, monacoActiveFile: string | null = null;
        if (node.matches('.monaco-editor')) {
            const editors = hostWin.monaco?.editor?.getEditors?.() || [];
            const editor = editors.find((item: any) => {
                const dom = item.getDomNode?.();
                return dom === node || node.contains?.(dom) || dom?.contains?.(node);
            }) || (nodes.length === 1 && editors.length === 1 ? editors[0] : null)
                || findReactEditor(node, c => typeof c?.getModel === 'function' && typeof c?.executeEdits === 'function');
            let model: any = editor?.getModel?.();
            if (!model && nodes.length === 1) {
                const models = hostWin.monaco?.editor?.getModels?.() || [];
                const domUri = node.getAttribute?.('data-uri');
                if (domUri) model = models.find((m: any) => m?.uri?.toString?.() === domUri) || null;
                if (!model && models.length === 1) model = models[0];
            }
            if (!model) throw new Error('Monaco model API unavailable.');
            value = model.getValue(); language = model.getLanguageId?.(); kind = 'monaco';
            const uri = model.uri?.path || model.uri?.toString?.() || node.getAttribute?.('data-uri') || '';
            const fileName = typeof uri === 'string' ? uri.split('/').pop()?.trim() || null : null;
            if (fileName && /\.[a-z0-9]+$/i.test(fileName)) monacoActiveFile = fileName;
        } else if (node.matches('.ace_editor')) {
            const editor = node.env?.editor || hostWin.ace?.edit?.(node)
                || findReactEditor(node, c => typeof c?.getValue === 'function' && typeof c?.setValue === 'function' && typeof c?.getSession === 'function');
            if (!editor) throw new Error('Ace API unavailable.');
            value = editor.getValue(); language = editor.session?.getMode?.().$id?.split('/').pop(); kind = 'ace';
        } else if (node.matches('.CodeMirror')) {
            const editor = node.CodeMirror;
            if (!editor) throw new Error('CodeMirror API unavailable.');
            value = editor.getValue(); const mode = editor.getOption('mode');
            language = typeof mode === 'string' ? mode : mode?.name; kind = 'codemirror5';
            language = ({'text/x-c++src':'cpp','text/x-java':'java','text/x-python':'python','text/javascript':'javascript','text/typescript':'typescript','text/x-sql':'sql'})[language] || language;
        } else if (node.matches('.cm-editor')) {
            const view = cm6View(node);
            if (!view?.state?.doc) throw new Error('CodeMirror 6 full-document API unavailable.');
            value = view.state.doc.toString(); kind = 'codemirror6';
        } else if (node.matches('.sp-code-editor,.sp-wrapper')) {
            const cmNode = node.querySelector('.cm-editor');
            if (cmNode) {
                const view = cm6View(cmNode);
                if (!view?.state?.doc) throw new Error('CodeMirror 6 full-document API unavailable.');
                value = view.state.doc.toString(); kind = 'codemirror6';
            } else {
                const staticCode = node.querySelector('pre.sp-cm code, pre.sp-pristine code, code.sp-pre-placeholder');
                if (staticCode) {
                    value = staticCode.textContent || '';
                    kind = 'sandpack';
                } else if (node.matches('.sp-wrapper') && !node.querySelector('.sp-code-editor')) {
                    value = '';
                    kind = 'sandpack';
                } else {
                    throw new Error('Sandpack editor source is unavailable.');
                }
            }
        } else if (node.matches('textarea')) { value = node.value; kind = 'textarea'; }
        else if (node.matches('[contenteditable="true"]')) { value = node.innerText || node.textContent; kind = 'contenteditable'; }
        else if (node.matches('[data-starter-code]')) { value = node.textContent; kind = 'code-block'; }
        else throw new Error('Unsupported editor API.');
        if (typeof value !== 'string' || value.length > 60000) throw new Error('Editor source is unavailable or exceeds 60000 characters.');
        const wrapper = node.closest?.('.sp-wrapper') || (node.matches?.('.sp-wrapper') ? node : null);
        const workspace = readSandpackWorkspace(wrapper);
        if (workspace) {
            if (!language) language = languageFromFile(workspace.activeFile);
            if (!language || ['html', 'css'].includes(language)) {
                const codeLanguages = [...new Set(workspace.projectFiles.map(languageFromFile).filter(Boolean))]
                    .filter(lang => !['html', 'css'].includes(lang));
                if (codeLanguages.length === 1) language = codeLanguages[0];
            }
        }
        const ideProjectFiles = !workspace && kind === 'monaco'
            ? [...new Set([...(hostDoc.querySelectorAll?.('div[title]') || [])].filter(el => el.getClientRects?.().length > 0)
                .map(el => cleanPath(el.getAttribute?.('title')))
                .filter(name => /\.(?:js|cjs|mjs|ts|tsx|jsx|json|md|http|html|css|txt|py|java|cpp|c|sql)$/i.test(name) && !name.includes('..')))]
            : [];
        language = language || node.dataset.codeLanguage || node.dataset.language;
        return {
            ok: true, value, language, kind, complete,
            ...(workspace?.activeFile ? { activeFile: workspace.activeFile } : monacoActiveFile ? { activeFile: monacoActiveFile } : {}),
            ...(workspace?.projectFiles?.length ? { projectFiles: workspace.projectFiles } : ideProjectFiles.length ? { projectFiles: ideProjectFiles } : {}),
            ...(workspace?.workspaceFiles ? { workspaceFiles: workspace.workspaceFiles } : {}),
        };
    } catch (error) { return {ok:false,error:error.message}; }
}

// Executed in the page's MAIN world to paste reviewed/generated code into the
// active CCBP IDE, Sandpack, Monaco, Ace, CodeMirror, or text editor.
async function browserAssistantPasteEditor(code: string, targetFile?: string, language?: string) {
    try {
        if (typeof code !== 'string' || !code || code.length > 100000) {
            return { ok: false, error: 'A valid non-empty code block up to 100 KB is required.' };
        }
        const normalized = code.replace(/\r\n?/g, '\n');
        const cleanPath = (raw: unknown) => typeof raw === 'string' ? raw.trim().replace(/^\/+/, '') : '';
        const cleanFile = cleanPath(targetFile);
        if (cleanFile.includes('..')) {
            return { ok: false, error: 'Unsupported target file path.' };
        }
        const hasFilename = Boolean(cleanFile && /\.[a-z0-9]{1,8}$/i.test(cleanFile) && !/\s/.test(cleanFile));
        const basename = hasFilename ? cleanFile.split('/').pop() || '' : '';
        const normalizedLang = typeof language === 'string' ? language.trim().toLowerCase() : '';
        const excluded = '#assistant-root,#assistant-journal,#assistant-agentic-root,#assistant-automation-notice';
        const strictSnippetContainer = '#mark-down,[data-testid="markdown-codeblock"],[data-track-load="description_content"],#qd-content,.problem-statement,.problem-description,[class*="problemDescription" i],[class*="questionDescription" i],[class*="problemStatement" i],[class*="CodingQuestionTabs" i]';

        const tryInDoc = async (hostDoc: Document, hostWin: any): Promise<{ ok: boolean; editor?: string; file?: string; needsActiveTab?: boolean; error?: string } | null> => {
            const queryAllDeep = (root: Document | ShadowRoot, sel: string): Element[] => {
                const direct = [...(root.querySelectorAll?.(sel) || [])];
                const all = root.querySelectorAll?.('*');
                if (!all?.length) return direct;
                const seen = new Set(direct);
                const queue: ShadowRoot[] = [];
                for (const el of all) if ((el as any).shadowRoot) queue.push((el as any).shadowRoot);
                while (queue.length) {
                    const shadow = queue.shift()!;
                    for (const match of shadow.querySelectorAll?.(sel) || []) {
                        if (!seen.has(match)) { seen.add(match); direct.push(match); }
                    }
                    for (const el of shadow.querySelectorAll?.('*') || []) {
                        if ((el as any).shadowRoot) queue.push((el as any).shadowRoot);
                    }
                }
                return direct;
            };
            const visible = (node: Element) => !node.closest?.(excluded) && node.getClientRects().length > 0
                && hostDoc.defaultView?.getComputedStyle?.(node)?.visibility !== 'hidden';
            const isReadOnly = (node: Element) => Boolean(node.matches?.('[readonly],[disabled],[aria-readonly="true"],.ace_read-only,.cm-readonly'))
                || Boolean(node.querySelector?.('textarea[readonly],textarea[disabled],[contenteditable="false"][role="textbox"]'));
            const hasRunSubmitNear = (node: Element, boundary: Element | null) => {
                for (let scope: Element | null = node.parentElement || (node.getRootNode?.() as any)?.host || null; scope && scope !== boundary && scope !== hostDoc.body; scope = scope.parentElement || (scope.getRootNode?.() as any)?.host || null) {
                    if ([...scope.querySelectorAll('button,[role="button"]')].some(btn => visible(btn)
                        && /^(?:run|submit)(?: code| solution)?$/i.test((btn.textContent || '').trim()))) return true;
                }
                return false;
            };
            const inSnippetContainer = (node: Element) => {
                if (node.closest?.(strictSnippetContainer)) return true;
                for (let cursor: Element | null = node.parentElement || (node.getRootNode?.() as any)?.host || null; cursor; cursor = cursor.parentElement || (cursor.getRootNode?.() as any)?.host || null) {
                    if (cursor.matches?.(strictSnippetContainer)) return true;
                    const cls = cursor.getAttribute?.('class') || '';
                    if (/(?:problemDescription|questionDescription|problemStatement|CodingQuestionTabs)/i.test(cls)) return true;
                }
                const info = node.closest?.('#codingQuestionInfoContainer');
                return Boolean(info && !hasRunSubmitNear(node, info));
            };
            const isUsable = (node: Element) => visible(node) && !isReadOnly(node) && !inSnippetContainer(node);
            const activeElementOf = (node: Element) => {
                const rootNode: any = node.getRootNode?.();
                return (rootNode && 'activeElement' in rootNode ? rootNode.activeElement : null) ?? hostDoc.activeElement;
            };
            const findReactEditor = (startNode: Element | null, matcher: (candidate: any) => boolean) => {
                const seen = new Set<any>();
                const checkValue = (value: any, depth: number): any => {
                    if (!value || depth > 3 || seen.has(value)) return null;
                    if (typeof value === 'object' || typeof value === 'function') {
                        seen.add(value);
                        if (matcher(value)) return value;
                        if ('current' in value && value.current) {
                            const hit = checkValue(value.current, depth + 1);
                            if (hit) return hit;
                        }
                        if ('editor' in value && value.editor && value.editor !== value) {
                            const hit = checkValue(value.editor, depth + 1);
                            if (hit) return hit;
                        }
                        if ('view' in value && value.view && value.view !== value) {
                            const hit = checkValue(value.view, depth + 1);
                            if (hit) return hit;
                        }
                        if ('editorView' in value && value.editorView && value.editorView !== value) {
                            const hit = checkValue(value.editorView, depth + 1);
                            if (hit) return hit;
                        }
                        if ('ref' in value && value.ref && value.ref !== value) {
                            const hit = checkValue(value.ref, depth + 1);
                            if (hit) return hit;
                        }
                    }
                    return null;
                };
                try {
                    for (let cursor: Element | null = startNode, steps = 0; cursor && steps < 12; cursor = cursor.parentElement, steps++) {
                        const keys = Object.keys(cursor).filter(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$') || k.startsWith('__reactProps$'));
                        for (const key of keys) {
                            const root = (cursor as any)[key];
                            const propsHit = checkValue(root?.memoizedProps || root, 0);
                            if (propsHit) return propsHit;
                            let fiber = root;
                            for (let f = 0; fiber && f < 16; f++, fiber = fiber.return) {
                                const hit = checkValue(fiber.stateNode, 0) || checkValue(fiber.memoizedProps, 0) || checkValue(fiber.ref, 0);
                                if (hit) return hit;
                                let hook = fiber.memoizedState;
                                for (let h = 0; hook && h < 12; h++, hook = hook.next) {
                                    const hookHit = checkValue(hook.memoizedState, 0);
                                    if (hookHit) return hookHit;
                                }
                            }
                        }
                    }
                } catch { /* Optional React internals fallback. */ }
                return null;
            };
            const cm6View = (target: any) => {
                const cmContent: any = target.querySelector?.('.cm-content');
                const cmLine: any = cmContent?.querySelector?.('.cm-line');
                return hostWin.EditorView?.findFromDOM?.(target)
                    || (cmContent && hostWin.EditorView?.findFromDOM?.(cmContent))
                    || hostWin.CodeMirror?.EditorView?.findFromDOM?.(target)
                    || cmContent?.cmView?.view
                    || cmContent?.cmView?.rootView?.view
                    || target.cmView?.view
                    || cmContent?.cmTile?.root?.view
                    || cmContent?.cmTile?.view
                    || target.cmTile?.view
                    || cmLine?.cmView?.rootView?.view
                    || findReactEditor(target, c => Boolean(c?.state?.doc && typeof c?.dispatch === 'function'));
            };
            const writeCm6 = async (cmNode: Element) => {
                const view = cm6View(cmNode);
                if (view?.state?.readOnly) return { ok: false, error: 'CodeMirror 6 editor is read-only.' };
                if (view?.state?.doc && typeof view.dispatch === 'function') {
                    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: normalized } });
                    if (view.state.doc.toString() === normalized) return { ok: true, editor: 'codemirror6', ...(cleanFile ? { file: cleanFile } : {}) };
                }
                const cmContent = (cmNode.querySelector?.('.cm-content[contenteditable="true"], .cm-content[contenteditable="plaintext-only"], .cm-content[contenteditable=""]')
                    || [...(cmNode.querySelectorAll?.('.cm-content') || [])].find((el: any) => el?.isContentEditable || el?.getAttribute?.('contenteditable') !== 'false')) as HTMLElement | undefined;
                if (!cmContent) return null;
                cmContent.focus();
                if (activeElementOf(cmContent) !== cmContent) return { ok: false, needsActiveTab: hostDoc.visibilityState !== 'visible', error: 'Editor focus unavailable.' };
                const sel = hostWin.getSelection?.() || hostDoc.getSelection?.();
                const range = hostDoc.createRange();
                range.selectNodeContents(cmContent);
                sel?.removeAllRanges();
                sel?.addRange(range);
                const pasteData = new DataTransfer();
                pasteData.setData('text/plain', normalized);
                cmContent.dispatchEvent(new ClipboardEvent('paste', { clipboardData: pasteData, bubbles: true, cancelable: true, composed: true }));
                await new Promise(resolve => setTimeout(resolve, 60));
                if ((cmContent.innerText || cmContent.textContent || '').replace(/\r\n?/g, '\n').trim() === normalized.trim()
                    || view?.state?.doc?.toString() === normalized) {
                    return { ok: true, editor: 'codemirror6', ...(cleanFile ? { file: cleanFile } : {}) };
                }
                if (typeof hostDoc.execCommand === 'function') {
                    const retryRange = hostDoc.createRange();
                    retryRange.selectNodeContents(cmContent);
                    sel?.removeAllRanges();
                    sel?.addRange(retryRange);
                    if (hostDoc.execCommand('insertText', false, normalized)
                        && ((cmContent.innerText || cmContent.textContent || '').replace(/\r\n?/g, '\n').trim() === normalized.trim()
                            || view?.state?.doc?.toString()?.replace(/\r\n?/g, '\n') === normalized)) {
                        return { ok: true, editor: 'codemirror6', ...(cleanFile ? { file: cleanFile } : {}) };
                    }
                }
                return { ok: false, error: 'CodeMirror 6 editor did not accept pasted code.' };
            };
            const writeAce = (node: any, fileLabel?: string) => {
                const ed = node.env?.editor || hostWin.ace?.edit?.(node)
                    || findReactEditor(node, c => typeof c?.getValue === 'function' && typeof c?.setValue === 'function' && typeof c?.getSession === 'function');
                if (!ed || ed.getReadOnly?.()) return { ok: false, error: 'Ace editor is unavailable or read-only.' };
                ed.setValue(normalized, -1);
                return ed.getValue() === normalized
                    ? { ok: true, editor: 'ace', ...(fileLabel ? { file: fileLabel } : {}) }
                    : { ok: false, error: 'Ace editor did not retain the pasted code.' };
            };
            const writeCodeMirror5 = (node: any) => {
                const cm = node.CodeMirror;
                if (!cm || cm.getOption?.('readOnly')) return { ok: false, error: 'CodeMirror editor is unavailable or read-only.' };
                cm.setValue(normalized);
                return cm.getValue() === normalized
                    ? { ok: true, editor: 'codemirror5' }
                    : { ok: false, error: 'CodeMirror did not retain the pasted code.' };
            };
            const writeMonaco = async (monacoNode: Element, fileLabel?: string, totalMonacos = 1) => {
                const editors = hostWin.monaco?.editor?.getEditors?.() || [];
                const instance = editors.find((item: any) => {
                    const dom = item.getDomNode?.();
                    return dom === monacoNode || monacoNode.contains?.(dom) || dom?.contains?.(monacoNode);
                }) || (totalMonacos === 1 && editors.length === 1 ? editors[0] : null)
                    || findReactEditor(monacoNode, c => typeof c?.getModel === 'function' && typeof c?.executeEdits === 'function');
                let model = instance?.getModel?.();
                const domUri = monacoNode.getAttribute?.('data-uri');
                if (!model) {
                    const models = hostWin.monaco?.editor?.getModels?.() || [];
                    if (domUri) model = models.find((m: any) => m?.uri?.toString?.() === domUri) || null;
                    if (!model && hasFilename) {
                        const uriMatches = models.filter((m: any) => {
                            const raw = (m?.uri?.path || m?.uri?.toString?.() || '').toLowerCase();
                            return raw.endsWith('/' + cleanFile.toLowerCase()) || (Boolean(basename) && raw.endsWith('/' + basename.toLowerCase()));
                        });
                        if (uriMatches.length === 1) model = uriMatches[0];
                    }
                    if (!model && totalMonacos === 1 && models.length === 1) model = models[0];
                }
                const readOnlyOpt = hostWin.monaco?.editor?.EditorOption?.readOnly;
                if (instance && readOnlyOpt !== undefined && instance.getOption?.(readOnlyOpt)) {
                    return { ok: false, error: 'The IDE editor is read-only.' };
                }
                if (model) {
                    if (domUri && model.uri?.toString && model.uri.toString() !== domUri) {
                        return { ok: false, error: 'The active editor model does not match the selected file.' };
                    }
                    if (instance) {
                        instance.pushUndoStop?.();
                        instance.executeEdits?.('browser-assistant', [{ range: model.getFullModelRange(), text: normalized }]);
                        instance.pushUndoStop?.();
                    }
                    if (model.getValue() !== normalized && typeof model.pushEditOperations === 'function' && typeof model.getFullModelRange === 'function') {
                        model.pushEditOperations([], [{ range: model.getFullModelRange(), text: normalized }], () => null);
                    }
                    if (model.getValue() !== normalized && typeof model.setValue === 'function') {
                        model.setValue(normalized);
                    }
                    if (model.getValue() === normalized) {
                        return { ok: true, editor: 'monaco', ...(fileLabel ? { file: fileLabel } : {}) };
                    }
                }
                // Bundled Monaco (such as ide.ccbp.in) receives synthetic paste on its inputarea or native-edit-context.
                const editorInput = monacoNode.querySelector<HTMLTextAreaElement>('textarea.inputarea')
                    || monacoNode.querySelector<HTMLElement>('.native-edit-context');
                const renderedCode = monacoNode.querySelector('.view-lines');
                if (!editorInput || (editorInput as HTMLTextAreaElement).readOnly || (editorInput as HTMLTextAreaElement).disabled
                    || editorInput.getAttribute?.('aria-readonly') === 'true') {
                    return { ok: false, error: 'Monaco editor input is unavailable or read-only.' };
                }
                if (hostDoc.visibilityState !== 'visible') {
                    return { ok: false, needsActiveTab: true, error: 'Keep the IDE tab active to paste.' };
                }
                editorInput.focus();
                if (activeElementOf(editorInput) !== editorInput) {
                    return { ok: false, needsActiveTab: true, error: 'The IDE editor could not be focused.' };
                }
                const lineNumbers = monacoNode.querySelectorAll('.margin-view-overlays .line-numbers');
                const isBlank = lineNumbers.length <= 1
                    && (!lineNumbers.length || lineNumbers[0].textContent?.trim() === '1')
                    && !(renderedCode?.textContent || '').trim();
                const beforeRendered = renderedCode?.textContent || '';
                if (!isBlank) {
                    const isMac = typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/i.test(navigator.platform || '');
                    editorInput.dispatchEvent(new KeyboardEvent('keydown', {
                        key: 'a', code: 'KeyA', keyCode: 65, which: 65,
                        ctrlKey: !isMac, metaKey: isMac, bubbles: true, cancelable: true, composed: true,
                    }));
                    editorInput.dispatchEvent(new KeyboardEvent('keyup', {
                        key: 'a', code: 'KeyA', keyCode: 65, which: 65,
                        ctrlKey: !isMac, metaKey: isMac, bubbles: true, cancelable: true, composed: true,
                    }));
                    if (typeof hostDoc.execCommand === 'function') hostDoc.execCommand('selectAll', false);
                    await new Promise(resolve => setTimeout(resolve, 60));
                }
                const pasteData = new DataTransfer();
                pasteData.setData('text/plain', normalized);
                editorInput.dispatchEvent(new ClipboardEvent('paste', {
                    clipboardData: pasteData, bubbles: true, cancelable: true, composed: true,
                }));
                const firstLine = normalized.split('\n').map(line => line.trim()).find(Boolean) || '';
                const deadline = Date.now() + 1200;
                const confirmed = () => {
                    if (model) return model.getValue() === normalized;
                    const textNow = renderedCode?.textContent || '';
                    if (!textNow.trim()) return false;
                    if (isBlank) return true;
                    return textNow !== beforeRendered || (Boolean(firstLine) && textNow.includes(firstLine));
                };
                while (!confirmed() && Date.now() < deadline) {
                    await new Promise(resolve => setTimeout(resolve, 50));
                }
                if (!confirmed() && !model) {
                    if (typeof InputEvent === 'function') {
                        editorInput.dispatchEvent(new InputEvent('beforeinput', {
                            inputType: 'insertFromPaste',
                            data: normalized,
                            dataTransfer: pasteData,
                            bubbles: true,
                            cancelable: true,
                            composed: true,
                        }));
                        await new Promise(resolve => setTimeout(resolve, 60));
                    }
                    if (!confirmed() && typeof hostDoc.execCommand === 'function') {
                        hostDoc.execCommand('selectAll', false);
                        hostDoc.execCommand('insertText', false, normalized);
                        await new Promise(resolve => setTimeout(resolve, 60));
                    }
                }
                if (confirmed()) {
                    return { ok: true, editor: 'monaco', ...(fileLabel ? { file: fileLabel } : {}) };
                }
                return { ok: false, error: 'The IDE did not confirm the paste. Click inside the editor and try again.' };
            };

            // 1. CCBP Web Coding project (#htmlEditor, #cssEditor, #javascriptEditor)
            const webMap: Record<string, string> = { html: '#htmlEditor', css: '#cssEditor', javascript: '#javascriptEditor' };
            const webEditorsPresent = Object.values(webMap).filter(sel => hostDoc.querySelector(sel)?.matches('.ace_editor'));
            if (webEditorsPresent.length >= 2) {
                let webKey: string | null = null;
                const ext = cleanFile.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || '';
                if (ext === 'html' || ext === 'htm' || normalizedLang === 'html') webKey = 'html';
                else if (ext === 'css' || normalizedLang === 'css') webKey = 'css';
                else if (['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx'].includes(ext) || ['javascript', 'typescript'].includes(normalizedLang)) webKey = 'javascript';
                if (webKey) {
                    const node = hostDoc.querySelector(webMap[webKey]);
                    if (node && !node.closest(excluded) && node.matches('.ace_editor')) {
                        return writeAce(node, cleanFile || webKey);
                    }
                }
            }

            // 2. Sandpack workspace (.sp-wrapper + .cm-editor)
            const spWrappers = [...hostDoc.querySelectorAll('.sp-wrapper')].filter(visible);
            if (spWrappers.length === 1) {
                const sp = spWrappers[0];
                const readEntries = () => [...sp.querySelectorAll<HTMLElement>('.sp-file-explorer button[title], .sp-tab-button[title]')]
                    .map(el => ({ el, path: cleanPath(el.getAttribute('title')) }))
                    .filter(item => item.path);
                let fileEntries = readEntries();
                const findEntry = (entries: typeof fileEntries) => {
                    const exact = entries.find(item => item.path.toLowerCase() === cleanFile.toLowerCase());
                    if (exact) return exact;
                    const byBase = entries.filter(item => (item.path.split('/').pop() || '').toLowerCase() === basename.toLowerCase());
                    const basePaths = new Set(byBase.map(item => item.path.toLowerCase()));
                    return basePaths.size === 1 ? byBase[0] : undefined;
                };
                if (hasFilename && new Set(fileEntries.map(item => item.path)).size) {
                    let targetEntry = findEntry(fileEntries);
                    if (!targetEntry && cleanFile.includes('/')) {
                        let prefix = '';
                        for (const part of cleanFile.split('/').slice(0, -1)) {
                            prefix = prefix ? `${prefix}/${part}` : part;
                            const hasOpenChild = fileEntries.some(item => item.path.toLowerCase().startsWith(`${prefix.toLowerCase()}/`));
                            if (!hasOpenChild) {
                                const folderBtn = [...sp.querySelectorAll<HTMLElement>('.sp-file-explorer button')]
                                    .filter(btn => visible(btn))
                                    .find(btn => {
                                        const titlePath = cleanPath(btn.getAttribute('title'));
                                        const label = (btn.textContent || '').trim();
                                        return (titlePath && titlePath.toLowerCase() === prefix.toLowerCase()) || label.toLowerCase() === part.toLowerCase();
                                    });
                                if (folderBtn) {
                                    folderBtn.click();
                                    await new Promise(resolve => setTimeout(resolve, 150));
                                    fileEntries = readEntries();
                                    targetEntry = findEntry(fileEntries);
                                    if (targetEntry) break;
                                }
                            }
                        }
                    }
                    const uniqueFiles = new Set(fileEntries.map(item => item.path));
                    if (targetEntry) {
                        if (targetEntry.el.getAttribute('data-active') !== 'true') {
                            targetEntry.el.click();
                            await new Promise(resolve => setTimeout(resolve, 180));
                        }
                    } else if (uniqueFiles.size > 1) {
                        return { ok: false, error: `File ${cleanFile} was not found in the workspace.` };
                    }
                }
                const cmNode = [...sp.querySelectorAll('.cm-editor')].find(isUsable);
                if (cmNode) return writeCm6(cmNode);
            }

            // 3. CCBP Online IDE / Monaco workbench (.monaco-editor + optional Explorer div[title])
            const monacoNodes = queryAllDeep(hostDoc, '.monaco-editor').filter(isUsable);
            const explorerSelector = 'div[title],[role="treeitem"][title]';
            const listExplorer = () => [...hostDoc.querySelectorAll<HTMLElement>(explorerSelector)]
                .filter(node => visible(node) && !node.closest('.monaco-editor'))
                .map(node => ({ node, title: cleanPath(node.getAttribute('title')) }))
                .filter(entry => entry.title && !entry.title.includes('..'));
            let explorerEntries = listExplorer();
            const codeFileEntries = () => explorerEntries.filter(entry => /\.[a-z0-9]{1,8}$/i.test(entry.title));
            const matchUri = (node: Element, target: string, base: string) => {
                const uri = (node.getAttribute('data-uri') || '').toLowerCase();
                if (!uri) return false;
                if (!target.includes('/') && base) {
                    const sameBaseFiles = new Set(
                        codeFileEntries()
                            .filter(entry => (entry.title.split('/').pop() || '').toLowerCase() === base.toLowerCase())
                            .map(entry => entry.title.toLowerCase()),
                    );
                    if (sameBaseFiles.size > 1) return false;
                }
                if (uri.endsWith('/' + target.toLowerCase())) return true;
                if (!base) return false;
                if (target.includes('/')) {
                    const sameBaseFiles = new Set(
                        codeFileEntries()
                            .filter(entry => (entry.title.split('/').pop() || '').toLowerCase() === base.toLowerCase())
                            .map(entry => entry.title.toLowerCase()),
                    );
                    if (sameBaseFiles.size > 1) return false;
                    if (sameBaseFiles.size === 1) {
                        const sole = [...sameBaseFiles][0];
                        return sole === target.toLowerCase() && uri.endsWith('/' + base.toLowerCase());
                    }
                    return false;
                }
                return uri.endsWith('/' + base.toLowerCase());
            };
            if (hasFilename && (monacoNodes.length || codeFileEntries().length)) {
                const findExplorerMatch = () => {
                    const files = codeFileEntries();
                    const exact = files.filter(entry => entry.title.toLowerCase() === cleanFile.toLowerCase());
                    if (exact.length === 1) return exact[0];
                    const byBase = files.filter(entry => (entry.title.split('/').pop() || '').toLowerCase() === basename.toLowerCase());
                    const uniqueNames = new Set(byBase.map(entry => entry.title.toLowerCase()));
                    return uniqueNames.size === 1 ? byBase[0] : null;
                };
                let match = findExplorerMatch();
                if (!match && cleanFile.includes('/')) {
                    for (const part of cleanFile.split('/').slice(0, -1)) {
                        const folder = explorerEntries.find(entry => entry.title.toLowerCase() === part.toLowerCase())
                            || [...hostDoc.querySelectorAll<HTMLElement>('div[title=""] span, [role="treeitem"] span')]
                                .filter(visible).map(span => ({ node: span, title: span.textContent?.trim() || '' }))
                                .find(entry => entry.title.toLowerCase() === part.toLowerCase());
                        if (folder && folder.node.getAttribute('aria-expanded') !== 'true') {
                            folder.node.click();
                            await new Promise(resolve => setTimeout(resolve, 150));
                            explorerEntries = listExplorer();
                            match = findExplorerMatch();
                            if (match) break;
                        }
                    }
                }
                let matchedMonaco = monacoNodes.find(node => matchUri(node, cleanFile, basename));
                if (!matchedMonaco && match) {
                    match.node.click();
                    const openDeadline = Date.now() + 800;
                    while (Date.now() < openDeadline) {
                        await new Promise(resolve => setTimeout(resolve, 60));
                        const currentMonacos = queryAllDeep(hostDoc, '.monaco-editor').filter(isUsable);
                        matchedMonaco = currentMonacos.find(node => matchUri(node, cleanFile, basename))
                            || (currentMonacos.length === 1 ? currentMonacos[0] : undefined);
                        if (matchedMonaco && matchUri(matchedMonaco, cleanFile, basename)) break;
                    }
                }
                if (matchedMonaco) {
                    const uri = matchedMonaco.getAttribute('data-uri');
                    if (uri && !matchUri(matchedMonaco, cleanFile, basename)) {
                        return { ok: false, error: `Could not switch IDE tab to ${cleanFile}. Open ${cleanFile} in the IDE and try Paste again.` };
                    }
                    return writeMonaco(matchedMonaco, cleanFile, monacoNodes.length);
                }
                const filesCount = new Set(codeFileEntries().map(entry => entry.title.toLowerCase())).size;
                if (filesCount > 1 && !match) {
                    return { ok: false, error: `File ${cleanFile} was not found in the IDE Explorer.` };
                }
            }

            // 4. Explicit last-focused editor or unique visible editable editor
            const rawMarked = hostDoc.querySelector('[data-browser-assistant-paste-target="1"]');
            const marked = rawMarked?.closest('.monaco-editor,.ace_editor,.CodeMirror,.cm-editor') || rawMarked;
            const richSelector = '.monaco-editor,.ace_editor,.CodeMirror,.cm-editor';
            const plainSelector = 'textarea[data-code-editor],textarea[name="code"],textarea[id="code"],textarea[name="source"],textarea[aria-label*="code" i],[contenteditable="true"][role="textbox"]';
            const richCandidates = queryAllDeep(hostDoc, richSelector).filter(node => !node.parentElement?.closest?.(richSelector) && isUsable(node));
            const candidates = richCandidates.length
                ? richCandidates
                : queryAllDeep(hostDoc, plainSelector).filter(node => !node.parentElement?.closest?.(plainSelector) && isUsable(node));
            let targetNode: Element | null = null;
            if (marked && isUsable(marked) && (!richCandidates.length || marked.matches?.(richSelector))) {
                targetNode = marked;
            } else if (candidates.length === 1) {
                targetNode = candidates[0];
            } else if (candidates.length > 1) {
                const active = candidates.find(node => {
                    const focused = activeElementOf(node);
                    return node === focused || node.contains(focused);
                });
                if (active) {
                    targetNode = active;
                } else {
                    const withActions = candidates.filter(node => {
                        for (let scope = node.parentElement; scope && scope !== hostDoc.body; scope = scope.parentElement) {
                            if (candidates.filter(item => scope.contains(item)).length > 1) break;
                            if ([...scope.querySelectorAll('button,[role="button"]')].some(btn => visible(btn)
                                && /^(?:run|submit)(?: code| solution)?$/i.test((btn.textContent || '').trim()))) return true;
                        }
                        return false;
                    });
                    if (withActions.length === 1) targetNode = withActions[0];
                    else return { ok: false, error: 'Multiple code editors are visible. Click inside the target editor, then press Paste.' };
                }
            }

            if (targetNode) {
                if (targetNode.matches('.monaco-editor')) return writeMonaco(targetNode, cleanFile || undefined, Math.max(1, monacoNodes.length));
                if (targetNode.matches('.ace_editor')) return writeAce(targetNode, cleanFile || undefined);
                if (targetNode.matches('.CodeMirror')) return writeCodeMirror5(targetNode);
                if (targetNode.matches('.cm-editor')) return writeCm6(targetNode);
                if (targetNode instanceof HTMLTextAreaElement || targetNode.matches('textarea')) {
                    const ta = targetNode as HTMLTextAreaElement;
                    if (ta.readOnly || ta.disabled) return { ok: false, error: 'Textarea editor is read-only.' };
                    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
                    if (setter) setter.call(ta, normalized);
                    else ta.value = normalized;
                    ta.dispatchEvent(new Event('input', { bubbles: true }));
                    ta.dispatchEvent(new Event('change', { bubbles: true }));
                    return { ok: true, editor: 'textarea' };
                }
                if ((targetNode as HTMLElement).isContentEditable || targetNode.matches('[contenteditable="true"]')) {
                    const ce = targetNode as HTMLElement;
                    ce.focus();
                    const sel = hostWin.getSelection?.() || hostDoc.getSelection?.();
                    const range = hostDoc.createRange();
                    range.selectNodeContents(ce);
                    sel?.removeAllRanges();
                    sel?.addRange(range);
                    let okCe = false;
                    if (typeof hostDoc.execCommand === 'function') okCe = hostDoc.execCommand('insertText', false, normalized);
                    if (!okCe) {
                        ce.textContent = normalized;
                        okCe = (ce.textContent || '') === normalized;
                    }
                    ce.dispatchEvent(new Event('input', { bubbles: true }));
                    return okCe
                        ? { ok: true, editor: 'contenteditable' }
                        : { ok: false, error: 'Contenteditable editor did not accept pasted code.' };
                }
            }

            // 5. Same-origin iframes (e.g. CCBP Open IDE embedded /ide/... iframe)
            for (const frame of hostDoc.querySelectorAll('iframe')) {
                try {
                    const frameDoc = frame.contentDocument;
                    const frameWin = frame.contentWindow;
                    if (!frameDoc || !frameWin || !visible(frame)) continue;
                    const nested = await tryInDoc(frameDoc, frameWin);
                    if (nested) return nested;
                } catch { /* Cross-origin iframes are handled by allFrames: true. */ }
            }
            return null;
        };

        return await tryInDoc(document, window);
    } catch (error) {
        return { ok: false, error: error.message };
    }
}
