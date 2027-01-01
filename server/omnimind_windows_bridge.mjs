// Process-local compatibility adapter. Never edits the installed OmniMind files.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const [bridge, python, helper, mode] = process.argv.slice(2);
if (!['read-only', 'read-write'].includes(mode) || ![bridge, python, helper].every(p => p && path.isAbsolute(p) && fs.statSync(p).isFile())) {
  throw new Error('Invalid bridge runtime');
}
const folder = path.dirname(bridge);
const metadata = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'));
if (metadata.version !== '1.0.0') throw new Error('Unsupported OmniMind bridge version; review compatibility before enabling writes');
const { Brain, dispatch, toolDefinitions } = await import(pathToFileURL(path.join(folder, 'brain.mjs')).href);
if (process.platform === 'win32') Brain.prototype.atomic = function(target, text, exclusive = false) {
  if (this.readOnly) throw new Error('OmniMind audit instance is read-only');
  // Internal workflow projections may live in .omnimind; validate containment
  // without changing the bridge's existing visible-note path restrictions.
  const relative = path.relative(this.root, target);
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) throw new Error('Atomic target escapes vault');
  let ancestor = path.dirname(target);
  while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor);
  const realRoot = fs.realpathSync(this.root);
  const realRelative = path.relative(realRoot, fs.realpathSync(ancestor));
  if (path.isAbsolute(realRelative) || realRelative === '..' || realRelative.startsWith(`..${path.sep}`)) throw new Error('Atomic target escapes vault through a link');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temp, 'wx');
    try { fs.writeFileSync(fd, text, 'utf8'); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    if (!exclusive) fs.renameSync(temp, target);
    else {
      try { fs.linkSync(temp, target); fs.unlinkSync(temp); }
      catch (err) {
        if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP'].includes(err.code)) throw err;
        try {
          execFileSync(python, [helper, temp, target], {
            windowsHide: true, shell: false, timeout: 5000,
            stdio: ['ignore', 'ignore', 'pipe'],
          });
        } catch (failure) {
          const error = new Error(failure.status === 17 ? 'Destination already exists' : 'Atomic exclusive move failed');
          error.code = failure.status === 17 ? 'EEXIST' : 'EPERM';
          throw error;
        }
      }
    }
  } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
};
if (mode === 'read-only') {
  // The installed server normally opens Brain in writable mode, even for
  // read tools. Use its existing read-only option and the installed MCP SDK.
  // No directory creation, database migration or live write fallback.
  const require = createRequire(bridge);
  const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
  const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
  const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
  const brain = new Brain(process.env.OMNIMIND_VAULT, {readOnly: true});
  const server = new Server({name: 'omnimind', version: metadata.version}, {capabilities: {tools: {}}});
  server.setRequestHandler(ListToolsRequestSchema, async () => ({tools: toolDefinitions.map(t => ({...t,
    annotations: {readOnlyHint: !['brain_capture', 'brain_task'].includes(t.name), destructiveHint: t.name === 'brain_task', openWorldHint: false}
  }))}));
  const allowed = new Set(['brain_health','brain_context','brain_search','brain_read','brain_tasks']);
  server.setRequestHandler(CallToolRequestSchema, async ({params}) => {
    const args = params.arguments ?? {};
    if (!allowed.has(params.name) && !(params.name === 'brain_task' && args.action === 'get')) {
      return {isError: true, content: [{type: 'text', text: 'Read-only OmniMind bridge rejects writes'}]};
    }
    try { return {content: [{type: 'text', text: JSON.stringify(dispatch(brain, params.name, args))}]}; }
    catch { return {isError: true, content: [{type: 'text', text: 'Read-only OmniMind query failed'}]}; }
  });
  let closed = false;
  function close() { if (!closed) { closed = true; brain.close(); } }
  await server.connect(new StdioServerTransport());
  server.onclose = close;
  process.on('SIGINT', () => { close(); process.exit(0); });
  process.on('SIGTERM', () => { close(); process.exit(0); });
} else await import(pathToFileURL(bridge).href);
