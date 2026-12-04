const assert = require('node:assert/strict');
const path = require('node:path');
const {test} = require('node:test');
const {EventEmitter} = require('node:events');
const {createPaths, ensureBackend, launchPractice, validateHealth, readHealth, startBackend} = require('./open_practice.cjs');

const root = path.resolve(__dirname, '..');
const paths = createPaths(root);
const health = {status: 'ok', version: '2.9.22', code_execution: false};

test('only connection refusal means offline; unexpected services never count as offline', async () => {
    assert.deepEqual(await readHealth(async () => Response.json(health)), health);
    assert.equal(await readHealth(async () => { throw new Error('refused', {cause: {code: 'ECONNREFUSED'}}); }), null);
    await assert.rejects(readHealth(async () => { throw new Error('timeout'); }), /unresponsive/);
    await assert.rejects(readHealth(async () => new Response('no', {status: 503})), /HTTP 503/);
    for (const body of ['null', '[]', 'true', '"hello"', 'not-json']) {
        await assert.rejects(readHealth(async () => new Response(body)), /unexpected response/);
    }
});

test('backend spawn stays local, appends logs, preserves env files, and reports spawn failure', () => {
    let command;
    let argumentsList;
    let options;
    let closed = 0;
    let logMessage;
    const child = Object.assign(new EventEmitter(), {exitCode: null, signalCode: null, unref() {}});
    const result = startBackend(paths, {
        exists: () => true,
        open: (file, mode) => { assert.equal(file, paths.backendLog); assert.equal(mode, 'a'); return 42; },
        close: handle => { assert.equal(handle, 42); closed++; },
        append: (file, message) => { assert.equal(file, paths.backendLog); logMessage = message; },
        spawn: (file, args, settings) => { command = file; argumentsList = args; options = settings; return child; },
    });
    assert.equal(command, paths.python);
    assert.deepEqual(argumentsList, ['-m', 'uvicorn', 'main:app', '--app-dir', path.join(root, 'server'), '--host', '127.0.0.1', '--port', '8000', '--env-file', path.join(root, '.env')]);
    assert.equal(options.windowsHide, true);
    assert.equal(options.cwd, root);
    assert.equal(options.env.TEMP, paths.temp);
    assert.deepEqual(options.stdio, ['ignore', 42, 42]);
    assert.equal(closed, 1);
    assert.equal(result.exitCode, null);
    assert.equal(result.signalCode, null);
    child.emit('error', {code: 'ENOENT'});
    assert.equal(result.exitCode, 1);
    assert.match(logMessage, /ENOENT/);
});

test('missing Python fails before attempting any process start', () => {
    assert.throws(() => startBackend(paths, {
        exists: () => false,
        spawn: () => assert.fail('Missing dependency must not launch'),
    }), /Python environment is missing/);
});

test('health must match the extension and explicitly disable code execution', () => {
    assert.doesNotThrow(() => validateHealth(health, health.version));
    for (const update of [{version: 'old'}, {status: 'error'}, {code_execution: true}, {code_execution: undefined}]) {
        assert.throws(() => validateHealth({...health, ...update}, health.version), /restart.*manually/i);
    }
});

test('healthy backend is reused without starting a process', async () => {
    let started = false;
    await ensureBackend(paths, health.version, {
        readHealth: async () => health,
        startBackend: () => { started = true; },
    });
    assert.equal(started, false);
});

test('stale or unsafe running backend exits without changing any process', async () => {
    let started = false;
    await assert.rejects(ensureBackend(paths, health.version, {
        readHealth: async () => ({...health, code_execution: undefined}),
        startBackend: () => { started = true; },
    }), /restart.*manually/i);
    assert.equal(started, false);
});

test('offline backend starts once and waits for readiness', async () => {
    let probes = 0;
    let starts = 0;
    let sleeps = 0;
    await ensureBackend(paths, health.version, {
        readHealth: async () => (++probes === 3 ? health : null),
        startBackend: () => { starts++; return {exitCode: null}; },
        sleep: async () => { sleeps++; },
    });
    assert.equal(starts, 1);
    assert.equal(probes, 3);
    assert.equal(sleeps, 1);
});

test('offline startup has a bounded wait and a useful log path', async () => {
    let probes = 0;
    await assert.rejects(ensureBackend(paths, health.version, {
        readHealth: async () => { probes++; return null; },
        startBackend: () => ({exitCode: null}),
        sleep: async () => {},
    }), /practice-backend/i);
    assert.equal(probes, 31);
});

test('early backend failure is reported without waiting or stopping processes', async () => {
    await assert.rejects(ensureBackend(paths, health.version, {
        readHealth: async () => null,
        startBackend: () => ({exitCode: 1}),
        sleep: async () => assert.fail('Exited backend must not wait'),
    }), /exited.*practice-backend/i);
});

test('unresponsive or unrelated health service is not replaced', async () => {
    await assert.rejects(ensureBackend(paths, health.version, {
        readHealth: async () => { throw new Error('Port 8000 is unresponsive'); },
        startBackend: () => assert.fail('Must preserve existing service'),
    }), /unresponsive/);
});

test('practice uses a separate visible profile with local cache and extension', async () => {
    let options;
    let profile;
    let destination;
    const page = {goto: async url => { destination = url; }};
    const context = {pages: () => [page], close: async () => {}};
    const chromium = {
        executablePath: () => path.join(paths.browsers, 'chromium', 'chrome.exe'),
        launchPersistentContext: async (directory, settings) => { profile = directory; options = settings; return context; },
    };
    const result = await launchPractice(paths, {
        exists: () => true,
        prepare: () => {},
        getVersion: () => health.version,
        loadPlaywright: () => ({chromium}),
        ensureBackend: async () => {},
        env: {TEMP: 'outside', TMP: 'outside'},
    });
    assert.equal(result, context);
    assert.equal(profile, path.join(root, '.cache', 'practice-browser'));
    assert.equal(options.headless, false);
    assert.equal(options.env.TEMP, paths.temp);
    assert.equal(options.env.TMP, paths.temp);
    assert.equal(options.artifactsDir, paths.artifacts);
    assert.equal(options.downloadsPath, path.join(paths.artifacts, 'downloads'));
    assert.equal(options.tracesDir, path.join(paths.artifacts, 'traces'));
    assert.ok(options.args.includes(`--load-extension=${paths.extension}`));
    assert.ok(options.args.includes(`--crash-dumps-dir=${paths.crashes}`));
    assert.equal(destination, 'http://127.0.0.1:8000/practice');
});

test('missing Playwright and Chromium report concrete installation commands', async () => {
    const base = {prepare: () => {}, getVersion: () => health.version};
    await assert.rejects(launchPractice(paths, {
        ...base, loadPlaywright: () => { throw new Error('missing'); },
    }), /npm ci/);
    await assert.rejects(launchPractice(paths, {
        ...base,
        exists: () => false,
        loadPlaywright: () => ({chromium: {executablePath: () => 'missing'}}),
    }), /playwright install chromium/);
});

test('navigation errors close only the practice context and retain a clear error', async () => {
    let closed = 0;
    const chromium = {
        executablePath: () => 'chromium.exe',
        launchPersistentContext: async () => ({
            pages: () => [{goto: async () => { throw new Error('unreachable'); }}],
            close: async () => { closed++; },
        }),
    };
    await assert.rejects(launchPractice(paths, {
        prepare: () => {}, exists: () => true, getVersion: () => health.version,
        loadPlaywright: () => ({chromium}), ensureBackend: async () => {},
    }), /unreachable/);
    assert.equal(closed, 1);
});
