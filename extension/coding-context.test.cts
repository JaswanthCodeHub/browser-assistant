const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {parseHTML} = require('linkedom');
const crypto = require('node:crypto');

function fixture(body) {
    const {window,document} = parseHTML(`<html><body>${body}</body></html>`);
    window.HTMLElement.prototype.getClientRects = function () { return this.hidden ? [] : [1]; };
    window.getComputedStyle = node => ({visibility:node.hidden ? 'hidden':'visible',display:node.hidden ? 'none':'block'});
    const context = vm.createContext({window,document,crypto});
    vm.runInContext(fs.readFileSync(`${__dirname}/coding-context.js`,'utf8'),context);
    return {document,api:window.BrowserAssistantCodingContext};
}
const problem = '<article class="problem-statement"><h1>Aggregate entries</h1><p>Return the number of distinct entries. Preserve the supplied function interface.</p><pre>Example: [1, 1, 2] returns 2</pre></article>';

test('language aliases keep versions and SQL dialect labels', () => {
    const {api} = fixture('');
    for (const [label,id] of [['C++17','cpp'],['python3','python'],['Java 21','java'],['Node.js 22','javascript'],['TS','typescript'],['PostgreSQL 16','sql'],['MySQL 8','sql'],['SQLite','sql'],['Ruby 3.3','ruby']]) {
        assert.equal(api.normalize(label).language,id,label);
        assert.equal(api.normalize(label).label,label);
    }
    assert.equal(api.normalize('unsupported language'),null);
    assert.throws(() => api.resolve(null,[],null,''),/Choose/);
    assert.equal(api.resolve('Java 21',[api.normalize('C++17')],'cpp','').source,'explicit');
    assert.equal(api.resolve(null,[api.normalize('C++17')],'python','').language,'cpp');
    assert.equal(api.resolve(null,[],'java','').source,'model');
    assert.equal(api.resolve(null,[],null,'def count(items):\n    pass').confidence,'inferred');
    assert.throws(() => api.resolve(null,[api.normalize('Java 17'),api.normalize('Java 21')],null,''),/disagree/);
});

test('full editor source, clean statement, immutable fingerprint, and current request identity', async () => {
    const {api,document} = fixture(problem + '<section><button data-code-language="C++17">C++17</button><textarea name="code"></textarea><button>Run</button></section><div id="assistant-root"><p>Previous Python answer</p><select><option>Python</option></select></div>');
    let value = 'class Counter { public: int distinct(int n) {} };';
    const send = async message => { assert.equal(message.operation,'inspect'); return {ok:true,value,language:'cpp',kind:'monaco',complete:true}; };
    const first = await api.capture(document,send,{url:'https://fixture.test/one'});
    assert.equal(first.language,'cpp'); assert.equal(first.language_label,'C++17');
    assert.equal(first.starter_code,value); assert.equal(first.answer_format,'class_method');
    assert.doesNotMatch(first.problem_text,/Previous Python/);
    const again = await api.capture(document,send,{url:'https://fixture.test/one'});
    assert.equal(again.context_fingerprint,first.context_fingerprint);
    assert.notEqual(again.request_id,first.request_id);
    value = 'class Counter { public: int distinct(long n) {} };';
    assert.notEqual((await api.capture(document,send,{url:'https://fixture.test/one'})).context_fingerprint,first.context_fingerprint);
    document.querySelector('[data-code-language]').dataset.codeLanguage = 'Java 21';
    document.querySelector('[data-code-language]').textContent = 'Java 21';
    assert.equal((await api.capture(document,send,{url:'https://fixture.test/one'})).language,'java');
    assert.notEqual((await api.capture(document,send,{url:'https://fixture.test/two'})).context_fingerprint,first.context_fingerprint);
    const override = await api.capture(document,send,{url:'https://fixture.test/one',explicitLanguage:'Python 3.12'});
    assert.equal(override.language,'python'); assert.equal(override.editor_language,'java');
});

test('multiple editors select the focused or uniquely actionable area and exclude hidden editors', () => {
    const {api,document} = fixture('<textarea name="code" id="other"></textarea><section><textarea name="source" id="solution"></textarea><button>Run code</button></section><textarea name="code" hidden></textarea>');
    assert.equal(api.choose(document).id,'solution');
    Object.defineProperty(document,'activeElement',{value:document.getElementById('other'),configurable:true});
    assert.equal(api.choose(document).id,'other');
    Object.defineProperty(document,'activeElement',{value:null});
    document.querySelector('button').remove();
    assert.throws(() => api.choose(document),/Several/);
});

test('incomplete API extraction refuses virtualized DOM fragments', async () => {
    const {api,document} = fixture(problem+'<div class="monaco-editor"><div>only one visible line</div></div>');
    await assert.rejects(api.capture(document,async () => ({ok:false}),{force:true}),/complete editor/);
    const sample=document.createElement('article'); sample.innerHTML='<p>Sample Output</p><pre>* * </pre><p hidden>Old solution</p>';
    assert.match(api.clean(sample),/\* \* $/);
    assert.doesNotMatch(api.clean(sample),/Old solution/);
});

test('response identity and language gates reject old or mislabeled responses', () => {
    const {api} = fixture('');
    const context = {request_id:'new',context_fingerprint:'one',language:'cpp'};
    const data = {request_id:'new',context_fingerprint:'one'};
    api.assertResponse(data,context,[{type:'code',language:'cpp',code:'int f() { return 1; }'}]);
    assert.throws(() => api.assertResponse({...data,request_id:'old'},context,[]),/different scan/);
    assert.throws(() => api.assertResponse(data,context,[{type:'code',language:'python',code:'print(1)'}]),/language/);
    assert.throws(() => api.assertResponse(data,null,[{type:'code',language:'python',code:'print(1)'}]),/Choose/);
});

test('read-only adapters use full editor APIs for Monaco, Ace, CM5, CM6 and DOM editors', () => {
    const src = fs.readFileSync(`${__dirname}/editor-bridge.js`,'utf8');
    for (const kind of ['monaco','ace','cm5','cm6','textarea','contenteditable','code-block']) {
        const selectors = {monaco:'.monaco-editor',ace:'.ace_editor',cm5:'.CodeMirror',cm6:'.cm-editor',textarea:'textarea',contenteditable:'[contenteditable="true"]','code-block':'[data-starter-code]'};
        const node = {getClientRects:()=>[1],closest:()=>null,matches:selector=>selector===selectors[kind],dataset:{language:'typescript'},value:'full source',innerText:'full source',textContent:'full source'};
        node.env = {editor:{getValue:()=> 'full source',session:{getMode:()=>({$id:'ace/mode/typescript'})}}};
        node.CodeMirror = {getValue:()=> 'full source',getOption:()=> 'text/typescript'};
        const window = {monaco:{editor:{getEditors:()=>[{getDomNode:()=>node,getModel:()=>({getValue:()=> 'full source',getLanguageId:()=> 'typescript'})}]}},EditorView:{findFromDOM:()=>({state:{doc:{toString:()=> 'full source'}}})}};
        const context = vm.createContext({window,document:{querySelectorAll:()=>[node]}});
        vm.runInContext(src,context);
        const result = context.browserAssistantInspectEditor('editor');
        assert.equal(result.ok,true,kind); assert.equal(result.value,'full source',kind);
        assert.equal(result.language,'typescript',kind); assert.equal(result.complete,true);
    }
});

test('Sandpack split-pane preserves Ace description snippets and detects multi-file Node.js projects', async () => {
    const sandpackDom = `
        <div class="reflex-container">
            <div class="reflex-element">
                <div class="CodingQuestionTabsComponent___StyledTabContainer">
                    <h2>Board Game Collection</h2>
                    <p>Define a Mongoose Game schema in models/game.js and implement routes in routes/gameRoutes.js. Leave server.js and package.json unchanged.</p>
                    <span>Go</span>
                    <div class="ace_editor ace-tm">
                        <div class="ace_gutter">1\n2</div>
                        <div class="ace_text-layer"><div class="ace_line">{</div><div class="ace_line">  "gameId": 1</div><div class="ace_line">}</div></div>
                        <textarea readonly=""></textarea>
                    </div>
                </div>
            </div>
            <div class="reflex-element">
                <div class="sp-wrapper">
                    <div class="sp-file-explorer">
                        <button title="package.json" data-active="false"></button>
                        <button title="models/game.js" data-active="true"></button>
                        <button title="routes/gameRoutes.js" data-active="false"></button>
                    </div>
                    <div class="sp-tabs-scrollable-container">
                        <button class="sp-tab-button" title="models/game.js" data-active="true"></button>
                    </div>
                    <div class="sp-code-editor"><pre class="sp-cm"><code class="sp-pre-placeholder">const mongoose = require('mongoose');</code></pre><span>Read-only</span></div>
                </div>
            </div>
        </div>
    `;
    const {api, document} = fixture(sandpackDom);
    const captured = await api.capture(document, async () => ({ok: false}), {url: 'https://fixture.test/ide-coding'});
    assert.equal(captured.problem_title, 'Board Game Collection');
    assert.equal(captured.language, 'javascript');
    assert.equal(captured.answer_format, 'multiple_files');
    assert.equal(captured.active_file, 'models/game.js');
    assert.deepEqual([...captured.project_files], ['package.json', 'models/game.js', 'routes/gameRoutes.js']);
    assert.match(captured.problem_text, /"gameId": 1/);
    assert.doesNotMatch(captured.problem_text, /1\n2/);
    assert.equal(captured.starter_code, "const mongoose = require('mongoose');");
});

test('CM6 cmView fallback and Sandpack static reader work without global EditorView', () => {
    const src = fs.readFileSync(`${__dirname}/editor-bridge.js`, 'utf8');
    const cmContent = {cmView: {view: {state: {doc: {toString: () => 'const app = express();'}}}}};
    const cmNode = {
        getClientRects: () => [1], closest: selector => selector === '.sp-wrapper' ? wrapper : null,
        matches: selector => selector === '.cm-editor' || selector.includes('.cm-editor'),
        querySelector: selector => selector === '.cm-content' ? cmContent : null,
        dataset: {},
    };
    const wrapper = {
        querySelectorAll: selector => selector.includes('sp-file-explorer') ? [{getAttribute: () => '/app.js'}, {getAttribute: () => '/package.json'}] : [],
        querySelector: selector => selector.includes('data-active') ? {getAttribute: () => '/app.js'} : null,
        matches: s => s.includes('.sp-wrapper'),
    };
    const context = vm.createContext({window: {}, document: {querySelectorAll: () => [cmNode]}});
    vm.runInContext(src, context);
    const res = context.browserAssistantInspectEditor('.cm-editor');
    assert.equal(res.ok, true);
    assert.equal(res.kind, 'codemirror6');
    assert.equal(res.language, 'javascript');
    assert.equal(res.activeFile, 'app.js');
    assert.deepEqual([...res.projectFiles], ['app.js', 'package.json']);

    // If an HTML/CSS tab is open inside a React/TS Sandpack project, infer the primary code language.
    const tsxWrapper = {
        querySelectorAll: selector => selector.includes('sp-file-explorer')
            ? [{getAttribute: () => '/index.html'}, {getAttribute: () => '/src/App.tsx'}, {getAttribute: () => '/package.json'}] : [],
        querySelector: selector => selector.includes('data-active') ? {getAttribute: () => '/index.html'} : null,
        matches: s => s.includes('.sp-wrapper'),
    };
    const htmlCode = {textContent: '<div id="root"></div>'};
    const spNode = {
        getClientRects: () => [1],
        closest: selector => selector === '.sp-wrapper' ? tsxWrapper : null,
        matches: selector => selector.includes('.sp-code-editor'),
        querySelector: selector => selector.includes('pre.sp-cm') ? htmlCode : null,
        dataset: {},
    };
    const tsxCtx = vm.createContext({window: {}, document: {querySelectorAll: () => [spNode]}});
    vm.runInContext(src, tsxCtx);
    const tsxRes = tsxCtx.browserAssistantInspectEditor('.sp-code-editor');
    assert.equal(tsxRes.ok, true);
    assert.equal(tsxRes.language, 'typescript');
});

test('CCBP Backend Open IDE pages detect Node.js, preserve Ace snippets without readonly, and detect MVC controllers/middlewares', async () => {
    const fsDom = `
        <div id="codingQuestionInfoContainer">
            <div id="mark-down">
                <h2>Check File Access Permission</h2>
                <p>Write a Node.js script using the fs module on ./data/info.txt and log "File is accessible".</p>
                <div data-testid="markdown-codeblock">
                    <div class="ace_editor ace-dracula">
                        <div class="ace_gutter">1</div>
                        <div class="ace_text-layer"><div class="ace_line">File is accessible</div></div>
                    </div>
                </div>
            </div>
        </div>
        <div><code>ccbp submit NJSCP0U6I0</code><button>Open IDE</button></div>
    `;
    const {api, document} = fixture(fsDom);
    const fsCtx = await api.capture(document, async () => ({ok: false}), {url: 'https://learning.ccbp.in/question/96f90e02-792b-42bf-b63a-09f472a0cb82'});
    assert.equal(fsCtx.language, 'javascript');
    assert.equal(fsCtx.language_label, 'Node.js');
    assert.equal(fsCtx.answer_format, 'full_program');
    assert.match(fsCtx.problem_text, /File is accessible/);

    const mvcDom = `
        <div id="codingQuestionInfoContainer">
            <div id="mark-down">
                <h2>News Portal Authorization System</h2>
                <p>Leave server.js and models/User.js unmodified. Implement authorizeRoles in middlewares/roleAuthorization.js and routes in routes/articleRoutes.js.</p>
            </div>
        </div>
        <div>ccbp submit NJSCPHFBDM</div>
    `;
    const mvc = fixture(mvcDom);
    const mvcCtx = await mvc.api.capture(mvc.document, async () => ({ok: false}), {url: 'https://learning.ccbp.in/question/82952cc9-1a5c-4c1d-89f9-c63d0fb593d3'});
    assert.equal(mvcCtx.language, 'javascript');
    assert.equal(mvcCtx.answer_format, 'multiple_files');
});

test('same-origin IDE iframe inspection reads Monaco models and Explorer files while cross-origin frames remain isolated', () => {
    const src = fs.readFileSync(`${__dirname}/editor-bridge.js`, 'utf8');
    const monacoNode = {
        getClientRects: () => [1], closest: () => null,
        matches: s => s === '.monaco-editor',
        getAttribute: () => 'file:///workspace/index.js',
        dataset: {},
    };
    const explorerItems = [
        {getClientRects: () => [1], getAttribute: () => 'package.json'},
        {getClientRects: () => [1], getAttribute: () => 'research_paper.txt'},
    ];
    const frameDoc = {
        querySelectorAll: selector => selector === '.monaco-editor' ? [monacoNode] : selector === 'div[title]' ? explorerItems : [],
    };
    const frameWin = {
        monaco: {
            editor: {
                getEditors: () => [{
                    getDomNode: () => monacoNode,
                    getModel: () => ({getValue: () => "const fs = require('fs');", getLanguageId: () => 'javascript', uri: {path: '/workspace/index.js'}}),
                }],
            },
        },
    };
    const sameOriginFrame = {getClientRects: () => [1], contentDocument: frameDoc, contentWindow: frameWin};
    const crossOriginFrame = {getClientRects: () => [1], get contentDocument() { throw new Error('cross-origin'); }};
    const context = vm.createContext({
        window: {},
        document: {querySelectorAll: selector => selector === 'iframe' ? [crossOriginFrame, sameOriginFrame] : []},
    });
    vm.runInContext(src, context);
    const res = context.browserAssistantInspectEditor('.monaco-editor');
    assert.equal(res.ok, true);
    assert.equal(res.kind, 'monaco');
    assert.equal(res.language, 'javascript');
    assert.equal(res.value, "const fs = require('fs');");
    assert.equal(res.activeFile, 'index.js');
    assert.deepEqual([...res.projectFiles], ['package.json', 'research_paper.txt']);
});

test('CCBP UTF-8 script prompt resolves to full_program rather than unknown', async () => {
    const utf8Dom = `
        <div id="codingQuestionInfoContainer">
            <div id="mark-down">
                <h2>Write Content to File</h2>
                <p>Write a script that writes the following content to the info.txt file using UTF-8 encoding and overwriting the file if it already exists.</p>
            </div>
        </div>
        <div><code>ccbp submit NJSCPEI386</code></div>
    `;
    const utf8Page = fixture(utf8Dom);
    const utf8Ctx = await utf8Page.api.capture(utf8Page.document, async () => ({ok: false}), {url: 'https://learning.ccbp.in/question/721de4d5-6b33-40df-b77c-dbaa8f37016f'});
    assert.equal(utf8Ctx.language, 'javascript');
    assert.equal(utf8Ctx.answer_format, 'full_program');
});

test('browserAssistantPasteEditor pastes into Web Project, Sandpack, Monaco IDE, same-origin iframe, and excludes snippet previews', async () => {
    const src = fs.readFileSync(`${__dirname}/editor-bridge.js`, 'utf8');

    // 1. CCBP Web Project (#htmlEditor, #cssEditor, #javascriptEditor)
    const aceValues = {html: '', css: '', javascript: ''};
    const makeAceNode = key => ({
        matches: s => s === '.ace_editor',
        closest: () => null,
        getClientRects: () => [1],
        env: {editor: {getReadOnly: () => false, getValue: () => aceValues[key], setValue: v => { aceValues[key] = v; }}},
    });
    const webNodes = {'#htmlEditor': makeAceNode('html'), '#cssEditor': makeAceNode('css'), '#javascriptEditor': makeAceNode('javascript')};
    const webCtx = vm.createContext({
        window: {},
        document: {
            querySelector: s => webNodes[s] || null,
            querySelectorAll: () => [],
        },
    });
    vm.runInContext(src, webCtx);
    assert.equal((await webCtx.browserAssistantPasteEditor('h1 { color: red; }\r\n', 'style.css', 'css')).ok, true);
    assert.equal(aceValues.css, 'h1 { color: red; }\n');
    assert.equal(aceValues.html, '');

    // 2. Sandpack multi-file CodeMirror 6 workspace
    let activeSpFile = 'models/game.js';
    let cmDoc = '// old';
    const spTabs = ['models/game.js', 'routes/gameRoutes.js'].map(name => ({
        getAttribute: attr => attr === 'title' ? name : (attr === 'data-active' ? String(activeSpFile === name) : null),
        click() { activeSpFile = name; cmDoc = ''; },
    }));
    const spWrapper = {
        closest: () => null,
        getClientRects: () => [1],
        querySelectorAll: sel => sel.includes('sp-file-explorer') ? spTabs : sel === '.cm-editor' ? [cmNode] : [],
    };
    const cmNode = {
        closest: () => null,
        getClientRects: () => [1],
        matches: () => false,
        querySelector: () => null,
    };
    const spCtx = vm.createContext({
        window: {
            EditorView: {
                findFromDOM: () => ({
                    state: {doc: {get length() { return cmDoc.length; }, toString: () => cmDoc}},
                    dispatch: ({changes}) => { cmDoc = cmDoc.slice(0, changes.from) + changes.insert + cmDoc.slice(changes.to); },
                }),
            },
        },
        document: {
            querySelector: () => null,
            querySelectorAll: sel => sel === '.sp-wrapper' ? [spWrapper] : [],
        },
        setTimeout,
    });
    vm.runInContext(src, spCtx);
    const spRes = await spCtx.browserAssistantPasteEditor('module.exports = router;', 'routes/gameRoutes.js', 'javascript');
    assert.equal(spRes.ok, true);
    assert.equal(activeSpFile, 'routes/gameRoutes.js');
    assert.equal(cmDoc, 'module.exports = router;');
    const spMissing = await spCtx.browserAssistantPasteEditor('x', 'unknown.js', 'javascript');
    assert.equal(spMissing.ok, false);
    assert.match(spMissing.error, /not found/);

    // 3. Bundled Monaco IDE (no window.monaco) switches file, selects non-empty starter, and dispatches composed paste
    let ideActiveFile = 'app.js';
    let ideSource = '// starter';
    const ideEvents = [];
    const ideInput = {
        readOnly: false, disabled: false,
        focus() { ideDoc.activeElement = ideInput; },
        dispatchEvent(event) {
            if (event.type === 'keydown' && event.key === 'a' && event.ctrlKey) ideEvents.push('ctrl-a');
            if (event.type === 'paste') {
                assert.equal(event.composed, true);
                ideEvents.push('paste');
                ideSource = event.clipboardData.value;
            }
        },
    };
    const ideMonaco = {
        closest: () => null,
        getClientRects: () => [1],
        matches: s => s === '.monaco-editor',
        getAttribute: attr => attr === 'data-uri' ? `file:///workspace/${ideActiveFile}` : null,
        querySelector: sel => sel === 'textarea.inputarea' ? ideInput : sel === '.view-lines' ? {get textContent() { return ideSource; }} : null,
        querySelectorAll: () => [{textContent: '1'}],
    };
    const ideExplorer = ['app.js', 'routes/auth.js'].map(name => ({
        closest: () => null,
        getClientRects: () => [1],
        getAttribute: () => name,
        click() { ideActiveFile = name; ideEvents.push(`open:${name}`); },
    }));
    const ideDoc = {
        visibilityState: 'visible',
        activeElement: null,
        querySelector: () => null,
        querySelectorAll: sel => sel === '.ace_editor' ? []
            : sel === '.sp-wrapper' ? []
            : sel === '.monaco-editor' ? [ideMonaco]
            : sel.includes('div[title]') ? ideExplorer
            : [],
    };
    const ideCtx = vm.createContext({
        window: {},
        document: ideDoc,
        navigator: {platform: 'Win32'},
        DataTransfer: class { setData(_t, v) { this.value = v; } },
        ClipboardEvent: class { constructor(type, opts) { Object.assign(this, {type}, opts); } },
        KeyboardEvent: class { constructor(type, opts) { Object.assign(this, {type}, opts); } },
        setTimeout,
    });
    vm.runInContext(src, ideCtx);
    const ideRes = await ideCtx.browserAssistantPasteEditor('const router = require("express").Router();', 'routes/auth.js', 'javascript');
    assert.equal(ideRes.ok, true);
    assert.equal(ideActiveFile, 'routes/auth.js');
    assert.equal(ideSource, 'const router = require("express").Router();');
    assert.deepEqual(ideEvents, ['open:routes/auth.js', 'ctrl-a', 'paste']);

    // Background tab requests tab activation instead of failing silently
    ideDoc.visibilityState = 'hidden';
    const bgRes = await ideCtx.browserAssistantPasteEditor('console.log(1);', 'routes/auth.js', 'javascript');
    assert.equal(bgRes.ok, false);
    assert.equal(bgRes.needsActiveTab, true);

    // 4. Same-origin IDE iframe paste while excluding read-only snippet .ace_editor in question pane
    let iframeSource = '';
    const snippetAce = {
        closest: s => s.includes('#mark-down') ? {} : null,
        getClientRects: () => [1],
        matches: s => s === '.ace_editor',
    };
    const iframeMonaco = {
        closest: () => null,
        getClientRects: () => [1],
        matches: s => s === '.monaco-editor',
        getAttribute: () => 'file:///workspace/index.js',
    };
    const frameDoc = {
        querySelector: () => null,
        querySelectorAll: sel => sel === '.monaco-editor' ? [iframeMonaco] : [],
    };
    const frameWin = {
        monaco: {
            editor: {
                EditorOption: {readOnly: 1},
                getEditors: () => [{
                    getDomNode: () => iframeMonaco,
                    getOption: () => false,
                    pushUndoStop() {},
                    executeEdits(_src, edits) { iframeSource = edits[0].text; },
                    getModel: () => ({uri: {toString: () => 'file:///workspace/index.js'}, getFullModelRange: () => ({}), getValue: () => iframeSource}),
                }],
            },
        },
    };
    const iframeCtx = vm.createContext({
        window: {},
        document: {
            querySelector: () => null,
            querySelectorAll: sel => sel.includes('.ace_editor') ? [snippetAce]
                : sel === 'iframe' ? [{closest: () => null, getClientRects: () => [1], contentDocument: frameDoc, contentWindow: frameWin}]
                : [],
        },
        setTimeout,
    });
    vm.runInContext(src, iframeCtx);
    const iframeRes = await iframeCtx.browserAssistantPasteEditor('console.log("ok");', 'index.js', 'javascript');
    assert.equal(iframeRes.ok, true);
    assert.equal(iframeSource, 'console.log("ok");');

    // 5. Sandpack (.sp-wrapper + .cm-editor) expands collapsed folders before matching nested target files
    let spFolderOpen = false;
    let spActiveFile = 'server.js';
    let cmDocText = '// starter';
    const makeBtn = (title, label, isFolder = false) => ({
        closest: () => null,
        getClientRects: () => [1],
        textContent: label,
        getAttribute: attr => attr === 'title' ? title : attr === 'data-active' ? String(title?.replace(/^\//, '') === spActiveFile) : null,
        click() {
            if (isFolder) spFolderOpen = true;
            else spActiveFile = title.replace(/^\//, '');
        },
    });
    const spServerBtn = makeBtn('/server.js', 'server.js');
    const spModelsFolderBtn = makeBtn('/models', 'models', true);
    const spGameBtn = makeBtn('/models/game.js', 'game.js');
    const cmContentNode = {
        cmView: {
            view: {
                state: {doc: {get length() { return cmDocText.length; }, toString: () => cmDocText}},
                dispatch(tr) { cmDocText = tr.changes.insert; },
            },
        },
    };
    const cmEditorNode = {
        closest: () => null,
        getClientRects: () => [1],
        matches: () => false,
        querySelector: sel => sel === '.cm-content' ? cmContentNode : null,
    };
    const spWrapperNode = {
        closest: () => null,
        getClientRects: () => [1],
        querySelectorAll: sel => {
            if (sel === '.sp-file-explorer button[title], .sp-tab-button[title]') {
                return spFolderOpen ? [spServerBtn, spGameBtn] : [spServerBtn];
            }
            if (sel === '.sp-file-explorer button') return [spServerBtn, spModelsFolderBtn];
            if (sel === '.cm-editor') return [cmEditorNode];
            return [];
        },
    };
    const spFolderCtx = vm.createContext({
        window: {},
        document: {
            querySelector: () => null,
            querySelectorAll: sel => sel === '.sp-wrapper' ? [spWrapperNode] : [],
        },
        setTimeout,
    });
    vm.runInContext(src, spFolderCtx);
    const spPasteRes = await spFolderCtx.browserAssistantPasteEditor('module.exports = mongoose.model("Game", gameSchema);', 'models/game.js', 'javascript');
    assert.equal(spPasteRes.ok, true);
    assert.equal(spFolderOpen, true);
    assert.equal(spActiveFile, 'models/game.js');
    assert.equal(cmDocText, 'module.exports = mongoose.model("Game", gameSchema);');

    // Reject traversal path
    assert.equal((await iframeCtx.browserAssistantPasteEditor('x', '../secret.js')).ok, false);
});

test('LeetCode description_content, Monaco model fallback, and rich-editor precedence ignore testcase textareas and page prose', async () => {
    const leetDom = `
        <div class="tabs"><button>Description</button><button>Hints</button><span>Go</span></div>
        <div data-track-load="description_content">
            <p>215. Kth Largest Element in an Array. Given an integer array nums and an integer k, return the kth largest element in the array.</p>
            <pre>Example 1: nums = [3,2,1,5,6,4], k = 2 -> 5</pre>
        </div>
        <div class="editor-pane">
            <button>Python3</button>
            <div class="monaco-editor"></div>
        </div>
        <textarea placeholder="Custom testcase"></textarea>
    `;
    const {api, document} = fixture(leetDom);
    const chosen = api.choose(document, true);
    assert.equal(chosen.className, 'monaco-editor');

    const captured = await api.capture(document, async () => ({
        ok: true,
        value: 'class Solution:\n    def findKthLargest(self, nums: List[int], k: int) -> int:\n        pass',
        language: 'python',
        kind: 'monaco',
        complete: true,
    }), {url: 'https://leetcode.com/problems/kth-largest-element-in-an-array/'});
    assert.equal(captured.language, 'python');
    assert.equal(captured.answer_format, 'class_method');
    assert.match(captured.problem_text, /Kth Largest Element in an Array/);
    assert.doesNotMatch(captured.problem_text, /Hints/);

    // Monaco single-model fallback in inspectEditor when getEditors() is empty
    const bridgeSrc = fs.readFileSync(`${__dirname}/editor-bridge.js`, 'utf8');
    const monacoNode = {
        getClientRects: () => [1], closest: () => null,
        matches: s => s === '.monaco-editor',
        dataset: {},
    };
    const modelCtx = vm.createContext({
        window: {
            monaco: {
                editor: {
                    getEditors: () => [],
                    getModels: () => [{getValue: () => 'class Solution: pass', getLanguageId: () => 'python', uri: {path: '/solution.py'}}],
                },
            },
        },
        document: {querySelectorAll: () => [monacoNode]},
    });
    vm.runInContext(bridgeSrc, modelCtx);
    const inspected = modelCtx.browserAssistantInspectEditor('.monaco-editor');
    assert.equal(inspected.ok, true);
    assert.equal(inspected.language, 'python');
    assert.equal(inspected.value, 'class Solution: pass');
});

test('CCBP CodingQuestion split layout extracts C++ class starter code and pastes directly via Monaco models, CM6 cmTile, or Shadow DOM', async () => {
    const starterCpp = '#include <bits/stdc++.h>\nusing namespace std;\n\nclass Solution {\npublic:\n    int kthLargestElement(vector<int>& arr, int k) {\n        // Write Your Code Here...\n    }\n};';
    const ccbpSplitDom = `
        <div class="CodingQuestionPage___StyledContainer">
            <div class="CodingQuestionTabsComponent___StyledTabContainer">
                <button>Description</button><button>Editorial</button><button>Submissions</button>
                <h2>Kth Largest Element</h2>
                <p>Given an array of integers arr and an integer k, return the kth largest element in the array.</p>
                <div class="ace_editor ace-tm">
                    <div class="ace_gutter">1</div>
                    <div class="ace_text-layer"><div class="ace_line">arr = [3, 2, 1, 5, 6, 4]</div></div>
                </div>
            </div>
            <div class="editor-panel">
                <button>C++</button>
                <div class="monaco-editor"></div>
                <textarea aria-label="Custom code testcase">6 2</textarea>
                <button>Run</button><button>Submit</button>
            </div>
        </div>
    `;
    const {api, document} = fixture(ccbpSplitDom);
    const chosen = api.choose(document, false);
    assert.equal(chosen.className, 'monaco-editor');

    const captured = await api.capture(document, async req => {
        assert.equal(req.operation, 'inspect');
        return {ok: true, value: starterCpp, language: 'cpp', kind: 'monaco', complete: true};
    }, {url: 'https://learning.ccbp.in/question/c5d04967-7430-4986-854d-6e04c2ed3810'});
    assert.equal(captured.language, 'cpp');
    assert.equal(captured.language_label, 'C++');
    assert.equal(captured.answer_format, 'class_method');
    assert.equal(captured.starter_code, starterCpp);
    assert.doesNotMatch(captured.problem_text, /class Solution/);

    // Paste succeeds into Monaco via getModels() single-model fallback even when getEditors() is empty
    const bridgeSrc = fs.readFileSync(`${__dirname}/editor-bridge.js`, 'utf8');
    let modelValue = starterCpp;
    const pasteMonacoNode = {
        getClientRects: () => [1],
        closest: sel => sel.includes('CodingQuestion') && !sel.includes('Tabs') ? {} : null,
        matches: s => s.includes('.monaco-editor'),
        getAttribute: () => null,
        contains: () => false,
        querySelector: () => null,
        dataset: {},
    };
    const fakeTestcase = {
        getClientRects: () => [1],
        closest: () => null,
        matches: s => s.includes('textarea'),
        contains: () => false,
        querySelector: () => null,
    };
    const pasteCtx = vm.createContext({
        window: {
            monaco: {
                editor: {
                    getEditors: () => [],
                    getModels: () => [{
                        getValue: () => modelValue,
                        setValue: v => { modelValue = v; },
                        getFullModelRange: () => ({}),
                    }],
                },
            },
        },
        document: {
            querySelector: sel => sel === '[data-browser-assistant-paste-target="1"]' ? fakeTestcase : null,
            querySelectorAll: sel => sel.includes('.monaco-editor')
                ? [pasteMonacoNode]
                : sel.includes('textarea')
                    ? [fakeTestcase]
                    : [],
        },
        setTimeout,
    });
    vm.runInContext(bridgeSrc, pasteCtx);
    const updatedCpp = starterCpp.replace('// Write Your Code Here...', 'sort(arr.rbegin(), arr.rend()); return arr[k - 1];');
    const pasteRes = await pasteCtx.browserAssistantPasteEditor(updatedCpp, undefined, 'cpp');
    assert.equal(pasteRes.ok, true);
    assert.equal(pasteRes.editor, 'monaco');
    assert.equal(modelValue, updatedCpp);

    // CM6 cmTile fallback reads and pastes directly
    let cmDoc = starterCpp;
    const cmContent = {
        cmTile: {
            root: {
                view: {
                    state: {doc: {get length() { return cmDoc.length; }, toString: () => cmDoc}},
                    dispatch: tr => { cmDoc = tr.changes.insert; },
                },
            },
        },
    };
    const cmNode = {
        getClientRects: () => [1],
        closest: () => null,
        matches: s => s.includes('.cm-editor'),
        contains: () => false,
        querySelector: s => s === '.cm-content' ? cmContent : null,
        dataset: {},
    };
    const cmCtx = vm.createContext({
        window: {},
        document: {
            querySelector: () => null,
            querySelectorAll: sel => sel.includes('.cm-editor') ? [cmNode] : [],
        },
        setTimeout,
    });
    vm.runInContext(bridgeSrc, cmCtx);
    const cmInspected = cmCtx.browserAssistantInspectEditor('.cm-editor');
    assert.equal(cmInspected.ok, true);
    assert.equal(cmInspected.kind, 'codemirror6');
    assert.equal(cmInspected.value, starterCpp);
    const cmPasteRes = await cmCtx.browserAssistantPasteEditor(updatedCpp, undefined, 'cpp');
    assert.equal(cmPasteRes.ok, true);
    assert.equal(cmPasteRes.editor, 'codemirror6');
    assert.equal(cmDoc, updatedCpp);
});
