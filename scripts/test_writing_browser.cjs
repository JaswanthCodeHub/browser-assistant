const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{chromium}=require('playwright');
test('word-limited essay and review keep full notes and fill one field',async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.ASSISTANT_TEST_CHROME||(fs.existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')?'C:/Program Files/Google/Chrome/Application/chrome.exe':undefined)});
 try {console.log('Chrome '+browser.version()+'; synthetic writing fixtures only.');for(const kind of ['essay','review']){
 const page=await browser.newPage();try{
 await page.route('**/*',r=>r.fulfill({contentType:'text/html; charset=utf-8',body:`<main><div id="generic-question-wrapper-id"><p>Write your answer in 100–140 words in an appropriate style.</p><p>Write your ${kind}.</p><ul><li>Explain the first point.</li><li>Explain teamwork and reasons.</li></ul></div><textarea placeholder="Enter your answer"></textarea><button>Submit</button></main>`}));await page.goto('https://learning.ccbp.in/default-question/practice/writing/test');
 await page.addScriptTag({path:path.resolve(__dirname,'../extension/automation-policy.js')});
 const source=fs.readFileSync(path.resolve(__dirname,'../extension/content.js'),'utf8');await page.addScriptTag({content:source.slice(source.indexOf('    function shortAnswerInstruction('),source.indexOf('    async function readMcqSnippetSnapshot('))+source.slice(source.indexOf('    function fillPracticeField('),source.indexOf('    async function waitForPracticeTransition('))});
 const data=await page.evaluate(()=>{const q=BrowserAssistantAutomationPolicy.getAdapter('semantic-mcq').getQuestion(document);const format=shortAnswerInstruction(q);const value=Array(120).fill('word').join(' ');fillPracticeField(q.input,value);return {type:q.type,text:q.text,format,value:q.input.value};});
 assert.equal(data.type,'short-answer');assert.match(data.text,/teamwork/);assert.match(data.format,/Extended writing/);assert.equal(data.value.split(' ').length,120);
 }finally{await page.close();}}}finally{await browser.close();}
});
