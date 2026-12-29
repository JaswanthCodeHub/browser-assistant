const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

function loadExtensionModules(url, html) {
    const { document, window } = parseHTML(html);
    window.HTMLElement.prototype.getClientRects = function () {
        if (this.hasAttribute?.('hidden') || this.style?.display === 'none' || this.style?.visibility === 'hidden') return [];
        return [{ left: 0, top: 0, width: 100, height: 24 }];
    };
    const location = new URL(url);
    Object.defineProperty(window, 'location', { value: location, configurable: true });
    Object.defineProperty(document, 'location', { value: location, configurable: true });
    const ctx = vm.createContext({
        window,
        document,
        location,
        URL,
        crypto: { randomUUID: () => 'topin-uuid-1' },
        console,
        Element: window.Element,
        HTMLElement: window.HTMLElement,
        HTMLInputElement: window.HTMLInputElement,
        HTMLTextAreaElement: window.HTMLTextAreaElement,
        HTMLSelectElement: window.HTMLSelectElement,
        Event: window.Event,
        InputEvent: window.InputEvent || window.Event,
    });
    for (const file of ['automation-policy.js', 'coding-automation.js', 'coding-context.js']) {
        vm.runInContext(fs.readFileSync(`${__dirname}/${file}`, 'utf8'), ctx);
    }
    return { window, document, location, ctx };
}

test('topin.tech targets authorize assessment.topin.tech and assignment.topin.tech across practice, quiz, and code', () => {
    for (const url of [
        'https://assessment.topin.tech/assessment/?org_id=81a85f2e-3ee1-4b7c-9287-dcfc7b0f4193',
        'https://assignment.topin.tech/modules/123/problems/456',
        'https://www.topin.tech/practice',
    ]) {
        const { window, document, location } = loadExtensionModules(url, '<html><body><main><p>Question?</p></main></body></html>');
        const policy = window.BrowserAssistantAutomationPolicy;
        const target = policy.resolveTarget(location, document);
        assert.equal(target.id, 'topin-tech');
        assert.ok(target.pageTypes.includes('code'));
        assert.equal(policy.determineMode({ authorizationVerified: true, target: { ...target, authorized: true }, page: { type: 'code', authorized: true } }), 'FULL');
    }
});

test('topin.tech split-pane coding extraction handles CM6, combined language labels, Submit Answer, and X/Y test cases', () => {
    const html = `<html><body>
        <div class="split-workspace">
            <div class="left-pane">
                <h2>Sum of Two Arrays</h2>
                <p>Given two integer arrays of length n, print the element-wise sum. Read n from stdin and output space-separated integers.</p>
                <pre>Sample Input 1\n3\n1 2 3\n4 5 6\nSample Output 1\n5 7 9</pre>
            </div>
            <div class="right-pane">
                <div class="toolbar">
                    <select aria-label="Language"><option selected>Python 3 (3.10)</option><option>C++ 17 (GCC 11)</option></select>
                    <button type="button">Compile &amp; Run</button>
                    <button type="button">Submit Answer</button>
                </div>
                <div class="cm-editor" data-language="Python 3 (3.10)">
                    <div class="cm-scroller"><div class="cm-content" contenteditable="true" role="textbox"><div class="cm-line">def solve():</div><div class="cm-line">    pass</div></div></div>
                </div>
                <div role="status">5 / 5 test cases passed</div>
            </div>
        </div>
    </body></html>`;
    const { window, document } = loadExtensionModules('https://assignment.topin.tech/coding/42', html);
    const coding = window.BrowserAssistantCoding;
    const contextHelper = window.BrowserAssistantCodingContext;
    const q = coding.getQuestion(document);
    assert.ok(q, 'Expected coding question on Topin split-pane layout');
    assert.equal(q.language, 'python');
    assert.equal(q.title, 'Sum of Two Arrays');
    assert.match(q.text, /element-wise sum/i);
    assert.ok(coding.getSubmit(document), 'Expected Submit Answer button');
    assert.equal(coding.getResult(document), 'passed');

    assert.equal(contextHelper.normalize('Python 3 (3.10)')?.language, 'python');
    assert.equal(contextHelper.normalize('C++ 17 (GCC 11)')?.language, 'cpp');
    assert.equal(contextHelper.normalize('c_cpp')?.language, 'cpp');
    assert.equal(contextHelper.normalize('sqlite3')?.language, 'sql');

    // Also test failing X / Y test case detection
    document.querySelector('[role="status"]').textContent = '3 / 5 test cases passed';
    assert.equal(coding.getResult(document), 'failed');
});

test('assignment.topin.tech MCQ supports Save & Continue and Assignment Submitted completion', () => {
    const html = `<html><body><main>
        <div class="question-box">
            <p>Which HTTP status code indicates Created?</p>
            <label><input type="radio" name="q1" value="200"> 200 OK</label>
            <label><input type="radio" name="q1" value="201"> 201 Created</label>
            <button type="button">Save &amp; Continue</button>
        </div>
    </main></body></html>`;
    const { window, document } = loadExtensionModules('https://assessment.topin.tech/assessment/?org_id=81a85f2e-3ee1-4b7c-9287-dcfc7b0f4193', html);
    const adapter = window.BrowserAssistantAutomationPolicy.getAdapter('semantic-mcq');
    const q = adapter.getQuestion(document);
    assert.ok(q);
    assert.equal(q.options.length, 2);
    const submit = adapter.getSubmit(document, q);
    assert.ok(submit);
    assert.match(submit.textContent, /Save & Continue/i);
    assert.equal(adapter.isComplete(document), false);

    document.querySelector('main').innerHTML = '<h2>Assignment Submitted Successfully!</h2>';
    assert.equal(adapter.isComplete(document), true);
});

test('QA Control C++ preference auto-switches multi-language dropdowns, skips 3-tab Web IDEs, and scopes coding actions', () => {
    const html = `<html><body>
        <header><button type="button" id="header-submit">Submit Test</button></header>
        <div class="split-workspace">
            <div class="left-pane">
                <h2>Shortest Path</h2>
                <p>Find the shortest path in a weighted directed graph with N vertices and M edges.</p>
            </div>
            <div class="right-pane">
                <select id="lang-select" aria-label="Language"><option value="python" selected>Python 3 (3.10)</option><option value="cpp">C++ 17 (GCC 11)</option></select>
                <div class="cm-editor"><div class="cm-scroller"><div class="cm-content" contenteditable="true" role="textbox"><div class="cm-line">pass</div></div></div></div>
                <button type="button" id="run-btn">Compile &amp; Run</button>
                <button type="button" id="code-submit">Submit Code</button>
            </div>
        </div>
    </body></html>`;
    const { window, document } = loadExtensionModules('https://assignment.topin.tech/coding/99', html);
    const coding = window.BrowserAssistantCoding;

    const switched = coding.setPreferredLanguage(document, 'cpp');
    assert.equal(switched, true);
    assert.equal(document.getElementById('lang-select').value, 'cpp');
    assert.equal(coding.setPreferredLanguage(document, 'cpp'), false);

    // Submit and Run buttons should be scoped to the enclosing coding editor pane, not the header button
    assert.equal(coding.getSubmit(document).id, 'code-submit');
    assert.equal(coding.getRun(document).id, 'run-btn');

    // Bare editor without language selector uses passed QA preference ('cpp') while 1-arg calls return null
    const bare = loadExtensionModules('https://learning.ccbp.in/coding/1', `<html><body><main>
        <div class="left-pane"><h2>Matrix Diagonal Sum</h2><p>Given an N x N matrix of integers, output the sum of both primary and secondary diagonals.</p></div>
        <div class="right-pane"><textarea data-code-editor></textarea></div>
    </main></body></html>`);
    assert.equal(bare.window.BrowserAssistantCoding.getQuestion(bare.document), null);
    assert.equal(bare.window.BrowserAssistantCoding.getQuestion(bare.document, 'cpp')?.language, 'cpp');

    // 3-tab Web IDE projects must never be switched to C++
    const web = loadExtensionModules('https://learning.ccbp.in/web/1', `<html><body><main>
        <h2>Portfolio Card</h2>
        <p>Style the portfolio card using HTML, CSS, and JS.</p>
        <div id="htmlEditor" class="ace_editor"></div>
        <div id="cssEditor" class="ace_editor"></div>
        <div id="javascriptEditor" class="ace_editor"></div>
    </main></body></html>`);
    assert.equal(web.window.BrowserAssistantCoding.setPreferredLanguage(web.document, 'cpp'), false);
});

test('Topin coding exam UUID route and accounts login redirect authorize cleanly with GNU C++ aliases', () => {
    const examUrl = 'https://assessment.topin.tech/coding/exam/ea206c6a-9051-47a0-95b1-e1b956f4cea9/d59bee21-1a53-45a5-9816-e38756f4cea9?org_id=81a85f2e-3ee1-4b7c-9287-dcfc7b0f4193';
    const examHtml = `<html><body>
        <div class="split-workspace">
            <div class="left-pane">
                <h2>Next Greater Element</h2>
                <p>Given a vector of N integers, find the next greater element for each position in O(N) time using a monotonic stack.</p>
            </div>
            <div class="right-pane">
                <select id="lang-select" aria-label="Language"><option value="py" selected>Python 3</option><option value="gpp">GNU C++17</option></select>
                <div class="cm-editor"><div class="cm-scroller"><div class="cm-content" contenteditable="true" role="textbox"><div class="cm-line">pass</div></div></div></div>
                <button type="button">Compile &amp; Run</button>
                <button type="button">Submit Code</button>
            </div>
        </div>
    </body></html>`;
    const { window, document, location } = loadExtensionModules(examUrl, examHtml);
    const target = window.BrowserAssistantAutomationPolicy.resolveTarget(location, document);
    assert.equal(target.id, 'topin-tech');
    assert.ok(target.pageTypes.includes('code'));
    assert.equal(window.BrowserAssistantCodingContext.normalize('GNU C++17')?.language, 'cpp');
    assert.equal(window.BrowserAssistantCodingContext.normalize('GCC C++ 20')?.language, 'cpp');
    assert.equal(window.BrowserAssistantCodingContext.normalize('G++')?.language, 'cpp');
    assert.equal(window.BrowserAssistantCoding.setPreferredLanguage(document, 'cpp'), true);
    assert.equal(document.getElementById('lang-select').value, 'gpp');
    const q = window.BrowserAssistantCoding.getQuestion(document, 'cpp');
    assert.equal(q?.language, 'cpp');

    const loginUrl = 'https://accounts.topin.tech/login?client_id=topin&call_back_url=https%3A%2F%2Fassessment.topin.tech%2Fcoding%2Fexam%2Fea206c6a-9051-47a0-95b1-e1b956f4cea9%2Fd59bee21-1a53-45a5-9816-e38756f4cea9%3Forg_id%3D81a85f2e-3ee1-4b7c-9287-dcfc7b0f4193';
    const login = loadExtensionModules(loginUrl, '<html><body><form><input type="password" name="pw"></form></body></html>');
    assert.equal(login.window.BrowserAssistantAutomationPolicy.resolveTarget(login.location, login.document).id, 'topin-tech');
    assert.equal(login.window.BrowserAssistantAutomationPolicy.getAdapter('semantic-mcq').getQuestion(login.document), null);
});
