import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fixture } from './workflow.mjs';

const backendOnly = process.argv.includes('--backend-only');
const token = 'test-fixture-not-a-real-credential';
let solves = 0;
const backend = createServer(async (req, res) => {
  const send = (status, body) => {
    res.writeHead(status, {'content-type': 'application/json'});
    res.end(JSON.stringify(body));
  };
  if (req.headers.authorization !== 'Bearer ' + token) return send(401, {detail: 'Unauthorized'});
  if (req.method === 'GET' && req.url === '/health') return send(200, {status: 'ok', version: 'mock'});
  if (req.method !== 'POST' || req.url !== '/solve') return send(404, {});
  try {
    let data = '';
    for await (const part of req) {
      data += part.toString();
      if (data.length > 20_000) return send(413, {});
    }
    const body = JSON.parse(data);
    if (body.text !== fixture.text || !body.verify_answer || !body.require_answer_agreement)
      return send(422, {});
    solves++;
    send(200, {answer_verified: true, answer_agreement: true,
      results: JSON.stringify([{type: 'mcq', question: fixture.question, answer: fixture.answer}])});
  } catch { send(400, {}); }
});
await new Promise((resolve, reject) => {
  backend.once('error', reject);
  backend.listen(8000, '127.0.0.1', resolve);
});
async function withClient(testToken, fn) {
  const client = new Client({name: 'browser-assistant-smoke', version: '0.1.0'});
  const transport = new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('./server.mjs', import.meta.url))],
    env: {BROWSER_ASSISTANT_ORIGIN: 'http://127.0.0.1:8000',
      BROWSER_ASSISTANT_ENABLE_ANALYSIS: '1', BROWSER_ASSISTANT_TOKEN: testToken}
  });
  try {
    await client.connect(transport);
    const call = async name => {
      const r = await client.callTool({name, arguments: {}});
      return {error: Boolean(r.isError), data: JSON.parse(r.content[0].text)};
    };
    await fn(call, client);
  } finally { await transport.close(); }
}
try {
  await withClient('wrong-test-token', async call => {
    const r = await call('backend_health');
    assert.equal(r.error, true);
    assert.equal(r.data.reason, 'backend_auth_rejected');
  });
  await withClient(token, async (call, client) => {
    assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(),
      ['analyze_practice_screenshot', 'backend_health', 'read_practice', 'verify_practice']);
    assert.equal((await call('backend_health')).data.version, 'mock');
    if (backendOnly) return;
    assert.equal((await call('read_practice')).data.text, fixture.text);
    const r = await call('verify_practice');
    assert.equal(r.error, false);
    assert.equal(r.data.status, 'verified');
    assert.equal(r.data.result.answer, fixture.answer);
    assert.equal(r.data.submissions, 0);
    assert.equal(solves, 1);
  });
  console.log(backendOnly ? 'MCP handshake, tool discovery, and mock backend authentication passed; browser skipped.' :
    'MCP handshake, authentication, Chromium observation, and mock backend verification passed.');
} finally { await new Promise(resolve => backend.close(resolve)); }
