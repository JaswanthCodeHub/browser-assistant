const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');

const root = path.resolve(__dirname, '..');
const content = fs.readFileSync(path.join(root, 'extension/content.js'), 'utf8');
function section(start, end) {
    const from = content.indexOf(start);
    const to = content.indexOf(end, from);
    assert.ok(from >= 0 && to > from, `Missing built function: ${start}`);
    return content.slice(from, to);
}

const cases = [
    {name: 'disagreement', status: 422, reason: 'disagreement',
        message: 'The visual solves disagreed. Review the question and options before retrying.'},
    {name: 'unreadable', status: 422, reason: 'unreadable',
        message: 'The image evidence could not be read clearly. Include the complete question and options.'},
    {name: 'ambiguous question', status: 422, reason: 'ambiguous_question',
        message: 'This question needs clarification: different unstated conditions can change the correct option. Include the relevant code or context; no unconfirmed answer was returned.'},
    {name: 'recovered and verified', agreement: true},
    {name: 'fractional math answer', agreement: true, fractions: true},
    {name: 'unconfirmed successful response', agreement: false},
];

test('popup restores and saves the hosted backend without exposing its password in status text', {timeout: 30_000}, async () => {
    const browser = await chromium.launch({headless: true,
        executablePath: process.env.ASSISTANT_TEST_CHROME || (fs.existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
            ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined)});
    try {
        const page = await browser.newPage();
        await page.setContent(fs.readFileSync(path.join(root, 'extension/popup.html'), 'utf8')
            .replace(/<link[^>]*>/g, '').replace(/<script[^>]*><\/script>/g, ''));
        await page.evaluate(() => {
            globalThis.saved = {assistantBackendUrl: 'https://browser-assistant.onrender.com/', assistantBackendToken: 'fixture-password'};
            globalThis.chrome = {runtime: {sendMessage(message, callback) {
                if (callback) callback({ok:true,data:{groq_configured:true}});
                return Promise.resolve([]);
            }}, storage: {local: {get: async () => saved, set: async value => Object.assign(saved, value),
                onChanged: {addListener() {}}}}};
        });
        await page.addScriptTag({path: path.join(root, 'extension/popup.js')});
        await page.waitForFunction(() => document.querySelector('#backend-url').value.includes('onrender.com'));
        assert.equal(await page.locator('#backend-token').getAttribute('type'), 'password');
        await page.locator('#save-backend').click();
        await page.waitForFunction(() => document.querySelector('#backend-settings-status').textContent.startsWith('Saved:'));
        assert.ok(!(await page.locator('body').innerText()).includes('fixture-password'));
        await page.locator('#backend-url').fill('http://unsafe.example');
        await page.locator('#save-backend').click();
        await page.waitForFunction(() => document.querySelector('#backend-settings-status').textContent.includes('plain HTTPS'));
        assert.equal(await page.evaluate(() => saved.assistantBackendUrl), 'https://browser-assistant.onrender.com/');
        console.log(`Hosted popup browser QA: Chrome ${browser.version()}; settings restored, saved and invalid URL rejected.`);
    } finally {await browser.close();}
});

test('answer requests survive equivalent matrix rendering but reject a changed cell', {timeout: 30_000}, async () => {
    const browser = await chromium.launch({headless: true,
        executablePath: process.env.ASSISTANT_TEST_CHROME || (fs.existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
            ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined)});
    const a=[[4,-1],[2,5]], b=[[1,2],[0,-3]], answers=[[[3,-3],[2,8]],[[5,1],[2,2]]];
    const tex=rows=>'\\begin{bmatrix}'+rows.map(row=>row.join('&')).join('\\\\')+'\\end{bmatrix}';
    const mml=rows=>'<mrow><mo>[</mo><mtable>'+rows.map(row=>'<mtr>'+row.map(n=>`<mtd><mn>${n}</mn></mtd>`).join('')+'</mtr>').join('')+'</mtable><mo>]</mo></mrow>';
    const render=source=>`<mjx-container><mjx-math>duplicate display</mjx-math><mjx-assistive-mml><math>${source}</math></mjx-assistive-mml></mjx-container>`;
    const html=(raw,changed)=>`<main><div id="exam-question-wrapper-id">If ${raw ? '\\(A='+tex(a)+',B='+tex(b)+'\\)'
        : render('<mrow><mi>A</mi><mo>=</mo>'+mml(changed?[[4,1],[2,5]]:a)+'<mo>,</mo><mi>B</mi><mo>=</mo>'+mml(b)+'</mrow>')} Find A - B.</div>
        ${answers.map(rows=>`<label><input type="radio" name="matrix">${raw?'\\['+tex(rows)+'\\]':render(mml(rows))}</label>`).join('')}<button>Submit</button></main>`;
    try {
        for (const changed of [false,true]) {
            const page=await browser.newPage();
            await page.setContent(html(true,false));
            await page.addScriptTag({path:path.join(root,'extension/automation-policy.js')});
            await page.addScriptTag({path:path.join(root,'extension/answer-requests.js')});
            await page.evaluate(({replacement})=>{
                globalThis.automation={running:true,runId:1};
                globalThis.waitWhilePaused=async()=>true;
                globalThis.getAuthorizedQuestion=()=>window.BrowserAssistantAutomationPolicy.getAdapter('semantic-mcq').getQuestion(document);
                globalThis.updateAutomationUI=()=>{};
                globalThis.qa={requests:0};
                globalThis.apiRequest=async()=>{
                    qa.requests++;
                    document.body.innerHTML=replacement;
                    return {ok:true,data:{answer_verified:true,answer_agreement:true,results:'[{"type":"mcq","answer":"Option A: [[3,-3],[2,8]]"}]'}};
                };
            },{replacement:html(false,changed)});
            await page.addScriptTag({content:section('    function normalizeAutomationText(', '    function getAuthorizedQuestion(')
                + section('    async function requestPracticeAnswer(', '    /**')});
            const result=await page.evaluate(async()=>{
                const question=getAuthorizedQuestion();
                try {
                    const response=await requestPracticeAnswer(question,1,'/solve',{url:location.href,text:question.text});
                    return {ok:response?.ok,requests:qa.requests,selected:document.querySelectorAll('input:checked').length};
                } catch(error) {return {error:error.message,requests:qa.requests,selected:document.querySelectorAll('input:checked').length};}
            });
            assert.equal(result.requests,1);
            assert.equal(result.selected,0);
            if(changed)assert.match(result.error,/Question changed/);else assert.equal(result.ok,true);
            console.log(`Matrix render changed=${changed}: ${changed?'stale answer blocked':'same answer retained'}; selections=0; submissions=0`);
            await page.close();
        }
    } finally {await browser.close();}
});

test('manual Vision preserves useful failure reasons and only displays independently confirmed recovery', {timeout: 60_000}, async () => {
    const browser = await chromium.launch({
        executablePath: process.env.ASSISTANT_TEST_CHROME || (fs.existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
            ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined),
        headless: true,
    });
    try {
        console.log(`Vision recovery browser QA: ${browser.version()}; local HTML, fixture image and mocked API only.`);
        for (const scenario of cases) {
            const page = await browser.newPage();
            const network = [];
            try {
                await page.route('**/*', route => {
                    network.push(route.request().url());
                    const prompt = scenario.fractions ? 'Find the volume from the supplied vectors.'
                        : 'How many equal regions are shown in the supplied illustration?';
                    const fraction = (top,bottom) => `<span class="katex"><math><semantics><mfrac><mn>${top}</mn><mn>${bottom}</mn></mfrac>
                        <annotation encoding="application/x-tex">\\frac{${top}}{${bottom}}</annotation></semantics></math>
                        <span class="katex-html" aria-hidden="true">duplicate display</span></span> cubic units`;
                    return route.fulfill({contentType: 'text/html; charset=utf-8', body: `<!doctype html><html><body><main>
                        <div id="exam-question-wrapper-id"><p>${prompt}</p></div>
                        <fieldset><legend>${prompt}</legend>
                        <label><input type="radio" name="answer" value="four">${scenario.fractions ? fraction(-56,6) : '4'}</label>
                        <label><input type="radio" name="answer" value="five">${scenario.fractions ? fraction(59,6) : '5'}</label></fieldset>
                        <button id="submit">Submit</button></main></body></html>`});
                });
                const url = 'https://learning.ccbp.in/primitive-coding/practice/synthetic/vision-recovery';
                await page.goto(url);
                await page.addScriptTag({path: path.join(root, 'extension/automation-policy.js')});
                await page.addScriptTag({path: path.join(root, 'extension/answer-requests.js')});
                await page.evaluate(scenario => {
                    globalThis.chrome = {runtime: {id: 'mock-vision-recovery-browser-test'}};
                    globalThis.automationPolicy = window.BrowserAssistantAutomationPolicy;
                    globalThis.qa = {scenario, displayed: [], errors: [], requests: [], captures: 0, submissions: 0};
                    globalThis.getAutomationContext = () => ({mode: 'FULL', authorizationVerified: true,
                        target: {id: 'ccbp-learning-practice', authorized: true, capabilities: {detect: true, read: true}},
                        page: {authorized: true}});
                    globalThis.getAutomationAdapter = () => automationPolicy.getAdapter('semantic-mcq');
                    // A static screenshot fixture supplies visual evidence. No real screen is captured.
                    window.BrowserAssistantQuestionVisuals = {nodes: () => []};
                    globalThis.root = document.createElement('div'); root.id = 'assistant-root'; document.body.append(root);
                    globalThis.journalCountdownBadge = null;
                    globalThis.panelToken = 'synthetic-vision-recovery';
                    globalThis.selectedMode = scenario.fractions ? 'math' : 'mcq';
                    globalThis.isScanning = false; globalThis.isCollapsed = false;
                    globalThis.render = () => {};
                    globalThis.setLoading = () => {};
                    globalThis.updateScanControls = () => {};
                    globalThis.displayResults = results => qa.displayed.push(results);
                    globalThis.showError = message => qa.errors.push(message);
                    document.querySelector('#submit').addEventListener('click', event => {event.preventDefault(); qa.submissions++;});
                    globalThis.safeSendMessage = async message => {
                        if (message.action !== 'captureVisibleTab') throw Error('Unexpected browser action');
                        qa.captures++;
                        return {dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP1sAAAAASUVORK5CYII='};
                    };
                    globalThis.apiRequest = async (requestPath, _method, body) => {
                        qa.requests.push({path: requestPath, body});
                        if (qa.scenario.status) return {ok: false, status: qa.scenario.status,
                            data: {detail: {code: 'vision_unconfirmed', reason: qa.scenario.reason, message: qa.scenario.message}}};
                        return {ok: true, data: {answer_verified: true, answer_agreement: qa.scenario.agreement,
                            results: JSON.stringify([{type: 'mcq', answer: qa.scenario.fractions
                                ? 'Option B: $\\frac{59}{6}$ cubic units' : 'Option A: 4'}]), provider: 'mock [cross-checked]'}};
                    };
                }, scenario);
                await page.addScriptTag({content: [
                    section('    function normalizeAutomationText(', '    const AUTO_RESUME_KEY'),
                    section('    function answerIndexesFromResult(', '    function updateAutomationUI('),
                    section('    function mcqTextWithFullSnippets(', '    async function readMcqSnippetSnapshot('),
                    section('    async function visionScan(', '    // ── Page text scan'),
                ].join('\n')});
                const result = await page.evaluate(async () => {
                    await visionScan();
                    return {displayed: qa.displayed, errors: qa.errors, requests: qa.requests,
                        captures: qa.captures, submissions: qa.submissions,
                        selected: [...document.querySelectorAll('input[type="radio"]')].some(node => node.checked)};
                });
                assert.equal(result.requests.length, 1);
                assert.equal(result.requests[0].path, '/solve-vision');
                assert.equal(result.requests[0].body.verify_answer, true);
                assert.equal(result.requests[0].body.require_answer_agreement, true);
                if (scenario.fractions) {
                    assert.ok(result.requests[0].body.text.includes('B. $\\frac{59}{6}$ cubic units'));
                    assert.ok(!result.requests[0].body.text.includes('duplicate display'));
                } else assert.match(result.requests[0].body.text, /A\. 4\nB\. 5/);
                assert.equal(result.captures, 1);
                assert.equal(result.submissions, 0);
                assert.equal(result.selected, false);
                if (scenario.status) {
                    assert.equal(result.displayed.length, 0);
                    assert.equal(result.errors.length, 1);
                    assert.ok(result.errors[0].includes(scenario.message));
                } else if (scenario.agreement) {
                    assert.equal(result.displayed.length, 1);
                    assert.equal(result.displayed[0][0].answer, scenario.fractions
                        ? 'Option B: $\\frac{59}{6}$ cubic units' : 'Option A: 4');
                    assert.deepEqual(result.errors, []);
                } else {
                    assert.equal(result.displayed.length, 0);
                    assert.match(result.errors[0], /independent.*agreement|agreement.*required/i);
                }
                assert.deepEqual(network, [url]);
                console.log(`${scenario.name}: displayed=${result.displayed.length}; selections=0; submissions=0`);
            } finally {await page.close();}
        }
    } finally {await browser.close();}
});

test('manual Vision auto-retries short 429 vision_rate_limited cooldowns and stops on long cooldowns', {timeout: 30_000}, async () => {
    const browser = await chromium.launch({
        executablePath: process.env.ASSISTANT_TEST_CHROME || (fs.existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
            ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined),
        headless: true,
    });
    try {
        for (const retrySeconds of [0.2, 61]) {
            const page = await browser.newPage();
            try {
                await page.route('**/*', route => route.fulfill({contentType: 'text/html; charset=utf-8', body: `<!doctype html><html><body><main>
                    <div id="exam-question-wrapper-id"><p>How many equal regions are shown?</p></div>
                    <fieldset><label><input type="radio" name="answer" value="four">4</label>
                    <label><input type="radio" name="answer" value="five">5</label></fieldset></main></body></html>`}));
                await page.goto('https://learning.ccbp.in/primitive-coding/practice/synthetic/vision-rate-limit');
                await page.addScriptTag({path: path.join(root, 'extension/automation-policy.js')});
                await page.addScriptTag({path: path.join(root, 'extension/answer-requests.js')});
                await page.evaluate(retrySeconds => {
                    globalThis.chrome = {runtime: {id: 'mock-vision-rate-limit-test'}};
                    globalThis.automationPolicy = window.BrowserAssistantAutomationPolicy;
                    globalThis.qa = {retrySeconds, calls: 0, displayed: [], errors: [], statuses: []};
                    globalThis.getAutomationContext = () => ({mode: 'FULL', authorizationVerified: true,
                        target: {id: 'ccbp-learning-practice', authorized: true, capabilities: {detect: true, read: true}},
                        page: {authorized: true}});
                    globalThis.getAutomationAdapter = () => automationPolicy.getAdapter('semantic-mcq');
                    window.BrowserAssistantQuestionVisuals = {nodes: () => []};
                    globalThis.root = document.createElement('div'); root.id = 'assistant-root'; document.body.append(root);
                    globalThis.journalCountdownBadge = null;
                    globalThis.panelToken = 'synthetic-vision-rate-limit';
                    globalThis.selectedMode = 'mcq';
                    globalThis.isScanning = false; globalThis.isCollapsed = false;
                    globalThis.render = () => {};
                    globalThis.setLoading = message => qa.statuses.push(message);
                    globalThis.updateScanControls = () => {};
                    globalThis.displayResults = results => qa.displayed.push(results);
                    globalThis.showError = message => qa.errors.push(message);
                    globalThis.safeSendMessage = async () => ({dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP1sAAAAASUVORK5CYII='});
                    globalThis.apiRequest = async () => {
                        qa.calls++;
                        if (qa.calls === 1) {
                            return {ok: false, status: 429, data: {detail: {
                                code: 'vision_rate_limited',
                                message: `Vision is temporarily rate-limited. Try again in ${Math.ceil(qa.retrySeconds)} seconds.`,
                                retry_after_seconds: qa.retrySeconds,
                            }}};
                        }
                        return {ok: true, data: {answer_verified: true, answer_agreement: true,
                            results: JSON.stringify([{type: 'mcq', answer: 'Option A: 4'}]), provider: 'mock [cross-checked]'}};
                    };
                }, retrySeconds);
                await page.addScriptTag({content: [
                    section('    function normalizeAutomationText(', '    const AUTO_RESUME_KEY'),
                    section('    function answerIndexesFromResult(', '    function updateAutomationUI('),
                    section('    function mcqTextWithFullSnippets(', '    async function readMcqSnippetSnapshot('),
                    section('    async function visionScan(', '    // ── Page text scan'),
                ].join('\n')});
                const result = await page.evaluate(async () => {
                    await visionScan();
                    return {calls: qa.calls, displayed: qa.displayed, errors: qa.errors, statuses: qa.statuses};
                });
                if (retrySeconds <= 60) {
                    assert.equal(result.calls, 2);
                    assert.equal(result.displayed.length, 1);
                    assert.deepEqual(result.errors, []);
                    assert.ok(result.statuses.some(s => /retrying in/i.test(s)));
                } else {
                    assert.equal(result.calls, 1);
                    assert.equal(result.displayed.length, 0);
                    assert.match(result.errors[0], /HTTP 429:.*Try again in 61 seconds/);
                }
            } finally {await page.close();}
        }
    } finally {await browser.close();}
});
