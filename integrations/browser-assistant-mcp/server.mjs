import { setTimeout as pause } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { chromium } from 'playwright';
import { z } from 'zod';
import { Stopped, analyzeScreenshot, checkHealth, fixture, isFixture, live, runPractice } from './workflow.mjs';

const allowed = new Set(['http://127.0.0.1:8000', 'https://browser-assistant.onrender.com']);
const origin = process.env.BROWSER_ASSISTANT_ORIGIN || 'http://127.0.0.1:8000';
const token = process.env.BROWSER_ASSISTANT_TOKEN || '';
const analysisEnabled = process.env.BROWSER_ASSISTANT_ENABLE_ANALYSIS === '1';
let ongoing = false;
if (!allowed.has(origin)) {
  process.stderr.write('Unsupported Browser Assistant origin.\n');
  process.exit(1);
}

async function request(path, {signal, body}) {
  live(signal);
  if (!/^[\x21-\x7e]{1,512}$/.test(token)) throw new Stopped('backend_auth_not_configured');
  let response;
  try {
    response = await fetch(origin + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', cache: 'no-store', signal,
      headers: {authorization: 'Bearer ' + token, ...(body && {'content-type': 'application/json'})},
      body: body && JSON.stringify(body)
    });
  } catch {
    live(signal);
    throw new Stopped('transport_failure');
  }
  if (!response.ok) {
    await response.body?.cancel();
    return {status: response.status};
  }
  // Bound successful response size without logging or returning backend error bodies.
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let length = 0;
  let json = '';
  if (reader) {
    try {
      for (;;) {
        live(signal);
        const {value, done} = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > 256_000) {
          await reader.cancel();
          throw new Stopped('backend_response_too_large');
        }
        json += decoder.decode(value, {stream: true});
      }
    } finally { reader.releaseLock(); }
  }
  live(signal);
  try { return {status: response.status, body: JSON.parse(json + decoder.decode())}; }
  catch { throw new Stopped('backend_response_invalid'); }
}

async function withFixture(signal, task) {
  live(signal);
  const browser = await chromium.launch({headless: true, chromiumSandbox: true, timeout: 12_000});
  const abort = () => { void browser.close().catch(() => {}); };
  signal.addEventListener('abort', abort, {once: true});
  try {
    live(signal);
    const context = await browser.newContext({serviceWorkers: 'block'});
    await context.route('**/*', route => route.abort());
    const page = await context.newPage();
    const session = randomUUID(), tab = randomUUID();
    let epoch = 0;
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) epoch++; });
    await page.setContent('<main><h1>Practice fixture</h1><pre id="fixture"></pre></main>',
      {timeout: 5_000});
    await page.locator('#fixture').evaluate((el, value) => { el.textContent = value; }, fixture.text);
    const observe = async () => {
      live(signal);
      if (page.isClosed() || !browser.isConnected() ||
          context.pages().length !== 1 || context.pages()[0] !== page ||
          page.url() !== fixture.url) throw new Stopped('browser_identity_mismatch');
      const before = epoch;
      const text = await page.locator('#fixture').textContent({timeout: 2_000});
      if (page.isClosed() || before !== epoch || page.url() !== fixture.url)
        throw new Stopped('stale_page');
      live(signal);
      return {session, tab, document: 'document-' + epoch, url: page.url(), text};
    };
    return await task(observe);
  } finally {
    signal.removeEventListener('abort', abort);
    await browser.close().catch(() => {});
  }
}

const mcp = new McpServer({name: 'browser-assistant-fixture', version: '0.1.0'});
function tool(name, description, schema, fn) {
  mcp.registerTool(name, {description, inputSchema: schema, annotations: {
    readOnlyHint: true, destructiveHint: false, openWorldHint: true
  }}, async (args, extra) => {
    const isAnalysis = name === 'verify_practice' || name === 'analyze_practice_screenshot';
    if (isAnalysis && ongoing)
      return {isError: true, content: [{type: 'text', text: '{"status":"stopped","reason":"analysis_busy"}'}]};
    if (isAnalysis) ongoing = true;
    const signal = AbortSignal.any([extra.signal, AbortSignal.timeout(isAnalysis ? 90_000 : 20_000)]);
    try {
      if (isAnalysis && !analysisEnabled) throw new Stopped('analysis_explicit_opt_in_required');
      let count = 0;
      const progress = async message => {
        const progressToken = extra._meta?.progressToken;
        if (progressToken === undefined) return;
        count++;
        await extra.sendNotification({method: 'notifications/progress', params: {
          progressToken, progress: count, total: 4, message
        }});
      };
      const value = await fn(args, signal, progress);
      if (value.status !== 'stopped') live(signal);
      return {isError: value.status === 'stopped', content: [{type: 'text', text: JSON.stringify(value)}]};
    } catch (error) {
      let reason = error instanceof Stopped ? error.code : 'tool_failed';
      if (signal.aborted) {
        try { live(signal); } catch (e) { reason = e.code; }
      }
      return {isError: true, content: [{type: 'text', text: JSON.stringify({status: 'stopped', reason})}]};
    } finally { if (isAnalysis) ongoing = false; }
  });
}

tool('backend_health', 'Check the fixed Browser Assistant backend using private process credentials.', {}, (_, signal) =>
  checkHealth(request, {signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    pause: (ms, s) => pause(ms, undefined, {signal: s})}));

tool('read_practice', 'Read the offline synthetic fixture in a fresh Chromium tab. Never reads your personal tabs.', {}, (_, signal) =>
  withFixture(signal, async observe => {
    const s = await observe();
    if (!isFixture(s)) throw new Stopped('fixture_not_verified');
    return {status: 'ok', text: s.text, browser: 'disposable Chromium', submissions: 0};
  }));

tool('verify_practice', 'Verify a synthetic answer end to end without submitting it. Optional provider charges may apply.', {}, (_, signal, progress) =>
  withFixture(signal, observe => runPractice({
    observe, analyze: (body, s) => request('/solve', {body, signal: s}), progress, signal
  })));

tool('analyze_practice_screenshot', 'Analyze a supplied screenshot of this synthetic fixture, never an assessment. Do not include personal data. Optional provider charges may apply.',
  {image: z.string().max(2_800_000)}, ({image}, signal) => analyzeScreenshot(request, image, signal));

await mcp.connect(new StdioServerTransport());
