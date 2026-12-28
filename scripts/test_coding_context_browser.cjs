const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');
const root = path.resolve(__dirname,'..');
const content = fs.readFileSync(path.join(root,'extension/content.js'),'utf8');
const section = (from,to) => content.slice(content.indexOf(from),content.indexOf(to,content.indexOf(from)));

test('Chromium: text/vision language contract, stale edits, selection prompt, named-file copy', {timeout:90000}, async () => {
    const browser=await chromium.launch({headless:true,executablePath:process.env.ASSISTANT_TEST_CHROME || (fs.existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe') ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined)});
    console.log(`Browser QA: Chromium ${browser.version()}; local fixture and mocked backend/vision only.`);
    try {
        for (const mode of ['text','vision']) for (const scenario of ['cpp','java','python','sql','typescript','stale','unknown','override','wrong-response']) {
            const page=await browser.newPage();
            try {
                await page.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<html><body><article class="problem-statement"><h1>Unrelated fixture</h1><p>Return the number of entries using the supplied interface. The input may be empty.</p></article><section><button data-code-language="C++17">C++17</button><textarea name="code"></textarea><button>Run</button></section></body></html>'}));
                await page.goto('https://coding-fixture.test/problem');
                await page.addScriptTag({path:path.join(root,'extension/editor-bridge.js')});
                await page.addScriptTag({path:path.join(root,'extension/coding-context.js')});
                await page.addScriptTag({path:path.join(root,'extension/answer-requests.js')});
                await page.evaluate(({scenario,mode})=>{
                    const labels={cpp:'C++17',java:'Java 21',python:'Python 3.12',sql:'PostgreSQL 16',typescript:'TypeScript 5'};
                    const source={cpp:'int count(int n) { return 0; }',java:'class Count { public int count(int n) { return 0; } }',python:'def count(n):\n    pass',sql:'SELECT COUNT(*) FROM entries;',typescript:'function count(n: number): number { return 0; }'};
                    const language=labels[scenario] ? scenario : 'cpp';
                    const control=document.querySelector('[data-code-language]');
                    control.dataset.codeLanguage=control.textContent=scenario === 'unknown' ? 'Choose language' : labels[language];
                    document.querySelector('textarea').value=scenario === 'unknown' ? '' : source[language];
                    globalThis.qa={requests:[],displayed:[],errors:[],choices:[],scenario};
                    globalThis.root=document.createElement('div'); root.id='assistant-root'; document.body.append(root);
                    root.innerHTML='<div id="assistant-results"></div><p>Previous Python solution</p>';
                    globalThis.selectedMode='code';globalThis.isScanning=false;globalThis.isCollapsed=false;globalThis.codingScanRevision=0;
                    globalThis.journalCountdownBadge=null;globalThis.panelToken='fixture';
                    globalThis.getAuthorizedQuestion=()=>null;
                    globalThis.render=()=>{};globalThis.setLoading=()=>{};globalThis.updateScanControls=()=>{};
                    globalThis.detectPracticeType=()=> 'code';
                    globalThis.displayResults=results=>qa.displayed.push(results);
                    globalThis.showError=message=>qa.errors.push(message);
                    globalThis.showCodingLanguageChoice=message=>qa.choices.push(message);
                    globalThis.safeSendMessage=async request=>request.action === 'codingEditor' ? browserAssistantInspectEditor(request.selector) : {dataUrl:'data:image/png;base64,fixture'};
                    globalThis.apiRequest=async (endpoint,_method,body)=>{
                        qa.requests.push({endpoint,body});
                        if (scenario === 'stale') document.querySelector('textarea').value+='\n// user changed source';
                        return {ok:true,data:{request_id:scenario === 'wrong-response' ? 'old-scan' : body.coding_context.request_id,
                            context_fingerprint:body.coding_context.context_fingerprint,code_reviewed:true,provider:'fixture',
                            results:JSON.stringify([{type:'code',language:body.language,code:'fixture code'}])}};
                    };
                },{scenario,mode});
                await page.addScriptTag({content:section('    async function visionScan(','    function showCodingLanguageChoice(')});
                const result=await page.evaluate(async ({mode,scenario})=>{
                    if (mode === 'text') await scanPage(scenario==='override' ? 'Python 3.12':null);
                    else await visionScan(scenario==='override' ? 'Python 3.12':null);
                    return qa;
                },{mode,scenario});
                assert.equal(result.requests.length,scenario === 'unknown' ? 0:1,`${mode}/${scenario}`);
                assert.equal(result.displayed.length,['stale','unknown','wrong-response'].includes(scenario) ? 0:1,`${mode}/${scenario}: ${result.errors.join(';')}`);
                if (scenario === 'unknown') assert.equal(result.choices.length,1);
                else {
                    const body=result.requests[0].body;
                    assert.equal(body.practice_type,'code');
                    assert.equal(body.language,scenario === 'override' ? 'python':(['stale','wrong-response'].includes(scenario) ? 'cpp':scenario));
                    assert.doesNotMatch(body.coding_context.problem_text,/Previous Python/);
                    assert.ok(body.coding_context.starter_code.length);
                    assert.equal(result.requests[0].endpoint,mode==='text' ? '/solve':'/solve-vision');
                }
            } finally {await page.close();}
        }
        const page=await browser.newPage();
        await page.setContent('<div id="results"></div>');
        await page.addScriptTag({path:path.join(root,'extension/coding-context.js')});
        await page.evaluate(()=>{
            globalThis.copied=[];
            globalThis.pasted=[];
            globalThis.copyToClipboard=(value)=>copied.push(value);
            globalThis.pasteIntoEditor=(value,_btn,file,lang)=>pasted.push({value,file,lang});
            globalThis.escapeHtml=value=>{const node=document.createElement('div');node.textContent=value;return node.innerHTML;};
        });
        await page.addScriptTag({content:section('    function renderFullResults(','    function escapeHtml(')+section('    function formatLanguageName(','    async function copyToClipboard(')});
        await page.evaluate(()=>renderFullResults(document.getElementById('results'),[{type:'code',language:'web',files:{'view.html':'<h1>Hello</h1>','style.css':'h1 { color: red; }','app.js':'console.log(1);'}}],'fixture'));
        assert.equal(await page.locator('.assistant-copy-btn').count(),3);
        assert.equal(await page.locator('.assistant-paste-btn').count(),3);
        await page.locator('.assistant-copy-btn').nth(2).click();
        assert.deepEqual(await page.evaluate(()=>copied),['console.log(1);']);
        await page.locator('.assistant-paste-btn').nth(1).click();
        assert.deepEqual(await page.evaluate(()=>pasted),[{value:'h1 { color: red; }',file:'style.css',lang:'css'}]);
        assert.match(await page.locator('.assistant-code-header').nth(2).innerText(),/JavaScript/);
        await page.close();

        const sandpackPage = await browser.newPage();
        try {
            await sandpackPage.route('**/*', route => route.fulfill({
                contentType: 'text/html',
                body: `<html><body>
                    <div class="reflex-container" style="display:flex">
                        <div class="reflex-element">
                            <div class="CodingQuestionTabsComponent___StyledTabContainer">
                                <h2>Corporate Training Handbook Portal</h2>
                                <p>Implement 6 Express APIs in app.js with SQLite bookstoreDB.db.</p>
                                <div class="ace_editor ace-tm">
                                    <div class="ace_gutter">1\n2</div>
                                    <div class="ace_text-layer"><div class="ace_line">{"book_id":1}</div></div>
                                    <textarea readonly=""></textarea>
                                </div>
                            </div>
                        </div>
                        <div class="reflex-element">
                            <div class="sp-wrapper">
                                <div class="sp-file-explorer">
                                    <button type="button" title="app.js" data-active="true">app.js</button>
                                    <button type="button" title="package.json" data-active="false">package.json</button>
                                </div>
                                <div class="sp-tabs-scrollable-container" role="tablist">
                                    <button type="button" class="sp-tab-button" title="app.js" data-active="true">app.js</button>
                                </div>
                                <div class="sp-code-editor"><pre class="sp-cm"><code class="sp-pre-placeholder">const express = require('express');</code></pre><span>Read-only</span></div>
                            </div>
                        </div>
                    </div>
                </body></html>`,
            }));
            await sandpackPage.goto('https://coding-fixture.test/ide-coding-review');
            await sandpackPage.addScriptTag({path: path.join(root, 'extension/editor-bridge.js')});
            await sandpackPage.addScriptTag({path: path.join(root, 'extension/coding-context.js')});
            await sandpackPage.addScriptTag({path: path.join(root, 'extension/answer-requests.js')});
            await sandpackPage.evaluate(() => {
                globalThis.qa = {requests: [], displayed: [], errors: [], copied: []};
                globalThis.root = document.createElement('div'); root.id = 'assistant-root'; document.body.append(root);
                root.innerHTML = '<div id="assistant-results"></div>';
                globalThis.selectedMode = 'auto'; globalThis.isScanning = false; globalThis.isCollapsed = false; globalThis.codingScanRevision = 0;
                globalThis.journalCountdownBadge = null; globalThis.panelToken = 'fixture';
                globalThis.getAuthorizedQuestion = () => null;
                globalThis.render = () => {}; globalThis.setLoading = () => {}; globalThis.updateScanControls = () => {};
                globalThis.detectPracticeType = () => 'auto';
                globalThis.escapeHtml = value => { const node = document.createElement('div'); node.textContent = value; return node.innerHTML; };
                globalThis.copyToClipboard = value => qa.copied.push(value);
                globalThis.pasteIntoEditor = async (value, btnId, file, lang) => {
                    const res = await safeSendMessage({action: 'pasteEditorCode', code: value, targetFile: file, language: lang});
                    qa.pasted = qa.pasted || [];
                    qa.pasted.push({res, file, lang});
                    const btn = document.getElementById(btnId);
                    if (btn && res?.ok) btn.innerText = 'Pasted ✓';
                };
                globalThis.displayResults = (results, provider) => {
                    qa.displayed.push(results);
                    renderFullResults(document.getElementById('assistant-results'), results, provider);
                };
                globalThis.showError = message => qa.errors.push(message);
                globalThis.showCodingLanguageChoice = message => qa.errors.push(message);
                globalThis.safeSendMessage = async request => request.action === 'codingEditor'
                    ? browserAssistantInspectEditor(request.selector)
                    : request.action === 'pasteEditorCode'
                        ? browserAssistantPasteEditor(request.code, request.targetFile, request.language)
                        : {dataUrl: 'data:image/png;base64,fixture'};
                globalThis.apiRequest = async (endpoint, _method, body) => {
                    qa.requests.push({endpoint, body});
                    return {
                        ok: true,
                        data: {
                            request_id: body.coding_context.request_id,
                            context_fingerprint: body.coding_context.context_fingerprint,
                            code_reviewed: true,
                            provider: 'fixture',
                            results: JSON.stringify([{
                                type: 'code',
                                language: body.language,
                                approach: 'Express + SQLite handlers.',
                                files: {
                                    'models/game.js': 'const mongoose = require("mongoose");',
                                    'routes/gameRoutes.js': 'const express = require("express");',
                                },
                            }]),
                        },
                    };
                };
            });
            await sandpackPage.addScriptTag({
                content: section('    async function visionScan(', '    function showCodingLanguageChoice(')
                    + section('    function renderFullResults(', '    function escapeHtml(')
                    + section('    function formatLanguageName(', '    async function copyToClipboard('),
            });
            const sandpackResult = await sandpackPage.evaluate(async () => {
                await scanPage();
                return qa;
            });
            assert.equal(sandpackResult.errors.length, 0, sandpackResult.errors.join(';'));
            assert.equal(sandpackResult.requests.length, 1);
            assert.equal(sandpackResult.requests[0].endpoint, '/solve');
            const sentCtx = sandpackResult.requests[0].body.coding_context;
            assert.equal(sentCtx.language, 'javascript');
            assert.equal(sentCtx.answer_format, 'multiple_files');
            assert.equal(sentCtx.active_file, 'app.js');
            assert.deepEqual(sentCtx.project_files, ['app.js', 'package.json']);
            assert.match(sentCtx.problem_text, /\{"book_id":1\}/);
            assert.equal(await sandpackPage.locator('.assistant-copy-btn').count(), 2);
            assert.equal(await sandpackPage.locator('.assistant-paste-btn').count(), 2);
            assert.equal(await sandpackPage.locator('.assistant-code-approach').count(), 1);
            await sandpackPage.locator('.assistant-copy-btn').nth(1).click();
            assert.deepEqual(await sandpackPage.evaluate(() => qa.copied), ['const express = require("express");']);
            await sandpackPage.locator('.assistant-paste-btn').nth(0).click();
            await sandpackPage.waitForFunction(() => (qa.pasted || []).length === 1);
            assert.equal(await sandpackPage.evaluate(() => qa.pasted[0].res.ok), false);
            assert.match(await sandpackPage.evaluate(() => qa.pasted[0].res.error), /not found/);

            // Also verify Scan (Vision) returns neat per-file cards and independent Copy controls.
            const visionResult = await sandpackPage.evaluate(async () => {
                qa.requests.length = 0; qa.copied.length = 0; qa.errors.length = 0;
                await visionScan();
                return qa;
            });
            assert.equal(visionResult.errors.length, 0, visionResult.errors.join(';'));
            assert.equal(visionResult.requests.length, 1);
            assert.equal(visionResult.requests[0].endpoint, '/solve-vision');
            assert.equal(visionResult.requests[0].body.coding_context.answer_format, 'multiple_files');
            assert.equal(await sandpackPage.locator('.assistant-copy-btn').count(), 2);
            assert.equal(await sandpackPage.locator('.assistant-code-approach').count(), 1);
            await sandpackPage.locator('.assistant-copy-btn').nth(0).click();
            assert.deepEqual(await sandpackPage.evaluate(() => qa.copied), ['const mongoose = require("mongoose");']);
        } finally {
            await sandpackPage.close();
        }
    } finally {await browser.close();}
});
