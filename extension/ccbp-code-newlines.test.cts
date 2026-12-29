const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('CCBP MCQ extraction preserves newlines inside pre/code blocks for Python/NumPy questions', () => {
    const { parseHTML } = require('linkedom');
    const { document, window } = parseHTML(`
        <html><body>
            <div id="generic-question-container">
                <div id="generic-question-wrapper-id">
                    <p>What will this code print?</p>
                    <div>PYTHON</div>
                    <pre><code>import numpy as np
u = np.array([9, 2, 6])
print(u[-1] + u[0])</code></pre>
                </div>
                <div role="radiogroup">
                    <label><input type="radio" name="ans" value="0"><span>11</span></label>
                    <label><input type="radio" name="ans" value="1"><span>15</span></label>
                    <label><input type="radio" name="ans" value="2"><span>8</span></label>
                </div>
            </div>
        </body></html>
    `);
    window.HTMLElement.prototype.getClientRects = () => [{}];
    vm.runInContext(fs.readFileSync(`${__dirname}/automation-policy.js`, 'utf8'), vm.createContext({ window, URL }));
    const adapter = window.BrowserAssistantAutomationPolicy.getAdapter('semantic-mcq');
    const question = adapter.getQuestion(document);
    assert.ok(question, 'Expected question to be detected');
    assert.match(question.text, /import numpy as np\nu = np\.array\(\[9, 2, 6\]\)\nprint\(u\[-1\] \+ u\[0\]\)/);
    assert.deepEqual(Array.from(question.options, option => option.text), ['11', '15', '8']);
});
