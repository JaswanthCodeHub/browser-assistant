const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');

const practiceUrl = 'http://127.0.0.1:8000/practice';
const healthUrl = 'http://127.0.0.1:8000/health';

function createPaths(root) {
    const cache = path.join(root, '.cache');
    return {
        root, cache,
        extension: path.join(root, 'extension'),
        python: path.join(root, '.venv', 'Scripts', 'python.exe'),
        browsers: path.join(cache, 'browsers'),
        profile: path.join(cache, 'practice-browser'),
        temp: path.join(cache, 'practice-temp'),
        crashes: path.join(cache, 'practice-crashes'),
        artifacts: path.join(cache, 'practice-artifacts'),
        backendLog: path.join(cache, 'practice-backend.log'),
    };
}

function validateHealth(health, version) {
    if (health?.status !== 'ok' || health.version !== version || health.code_execution !== false) {
        throw new Error('The backend on port 8000 is outdated or incompatible. Restart the Browser Assistant backend manually, then open practice again. No running process was changed.');
    }
}

async function readHealth(fetchHealth = fetch) {
    let response;
    try {
        response = await fetchHealth(healthUrl, {signal: AbortSignal.timeout(2000), redirect: 'error'});
    } catch (error) {
        if (error.cause?.code === 'ECONNREFUSED') return null;
        throw new Error('Port 8000 is unresponsive or unavailable. Check the running backend manually, then open practice again.');
    }
    if (!response.ok) throw new Error(`Port 8000 returned HTTP ${response.status}. Check the running backend manually.`);
    try {
        const health = await response.json();
        if (health === null || typeof health !== 'object' || Array.isArray(health)) throw new Error('Unexpected health payload');
        return health;
    } catch {
        throw new Error('Port 8000 returned an unexpected response. Check the running backend manually.');
    }
}

function localEnvironment(paths, environment = process.env) {
    return {
        ...environment,
        TEMP: paths.temp,
        TMP: paths.temp,
        TMPDIR: paths.temp,
        PLAYWRIGHT_BROWSERS_PATH: paths.browsers,
        PYTHONDONTWRITEBYTECODE: '1',
    };
}

function startBackend(paths, overrides = {}) {
    const deps = {exists: fs.existsSync, open: fs.openSync, close: fs.closeSync, append: fs.appendFileSync, spawn, ...overrides};
    if (!deps.exists(paths.python)) {
        throw new Error(`Python environment is missing: ${paths.python}. Create .venv and install server/requirements.txt before opening practice.`);
    }
    const args = ['-m', 'uvicorn', 'main:app', '--app-dir', path.join(paths.root, 'server'), '--host', '127.0.0.1', '--port', '8000'];
    const envFile = path.join(paths.root, '.env');
    const envArgs = deps.exists(envFile) ? [...args, '--env-file', envFile] : args;
    const log = deps.open(paths.backendLog, 'a');
    let child;
    try {
        child = deps.spawn(paths.python, envArgs, {
            cwd: paths.root, env: localEnvironment(paths), windowsHide: true,
            detached: true, stdio: ['ignore', log, log],
        });
    } finally {
        deps.close(log);
    }
    // Keep launch errors observable, and allow the backend to outlive the browser.
    let launchFailed = false;
    child.on('error', error => {
        launchFailed = true;
        deps.append(paths.backendLog, `Backend launch failed: ${error.code || 'unknown error'}\n`);
    });
    child.unref();
    return {
        get exitCode() { return launchFailed ? 1 : child.exitCode; },
        get signalCode() { return child.signalCode; },
    };
}

async function ensureBackend(paths, version, overrides = {}) {
    const deps = {readHealth, startBackend, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), ...overrides};
    const existing = await deps.readHealth();
    if (existing !== null) {
        validateHealth(existing, version);
        return;
    }
    const child = deps.startBackend(paths);
    for (let attempt = 0; attempt < 30; attempt++) {
        if (child.exitCode !== null || child.signalCode) {
            throw new Error(`Backend exited during startup. See ${paths.backendLog}.`);
        }
        const health = await deps.readHealth();
        if (health !== null) {
            validateHealth(health, version);
            return;
        }
        await deps.sleep(500);
    }
    throw new Error(`Backend did not become ready. See ${paths.backendLog}; check it manually before retrying.`);
}

function prepare(paths) {
    for (const directory of [paths.cache, paths.profile, paths.temp, paths.crashes, paths.artifacts]) {
        fs.mkdirSync(directory, {recursive: true});
    }
}

function getExecutablePath(paths) {
    const manifest = path.join(path.dirname(require.resolve('playwright-core/package.json')), 'browsers.json');
    const browsers = JSON.parse(fs.readFileSync(manifest, 'utf8')).browsers;
    const chromium = browsers.find(browser => browser.name === 'chromium');
    return path.join(paths.browsers, `chromium-${chromium.revision}`, 'chrome-win64', 'chrome.exe');
}

async function launchPractice(paths, overrides = {}) {
    const deps = {
        prepare, exists: fs.existsSync, ensureBackend, getExecutablePath,
        getVersion: () => JSON.parse(fs.readFileSync(path.join(paths.extension, 'manifest.json'), 'utf8')).version,
        loadPlaywright: () => require('playwright'), env: process.env, ...overrides,
    };
    deps.prepare(paths);
    let chromium;
    try {
        ({chromium} = deps.loadPlaywright());
    } catch {
        throw new Error('Playwright is missing. Run npm ci in the project folder, then open practice again.');
    }
    const executablePath = deps.getExecutablePath(paths);
    if (!deps.exists(executablePath)) {
        throw new Error(`Chromium is missing. In PowerShell, run $env:PLAYWRIGHT_BROWSERS_PATH='${paths.browsers.replaceAll("'", "''")}'; npx playwright install chromium, then open practice again.`);
    }
    await deps.ensureBackend(paths, deps.getVersion());
    const context = await chromium.launchPersistentContext(paths.profile, {
        executablePath, headless: false, viewport: null,
        artifactsDir: paths.artifacts,
        downloadsPath: path.join(paths.artifacts, 'downloads'),
        tracesDir: path.join(paths.artifacts, 'traces'),
        env: localEnvironment(paths, deps.env),
        args: [
            `--disable-extensions-except=${paths.extension}`,
            `--load-extension=${paths.extension}`,
            `--disk-cache-dir=${path.join(paths.profile, 'cache')}`,
            `--crash-dumps-dir=${paths.crashes}`,
            '--disable-crash-reporter', '--no-first-run',
        ],
    });
    try {
        const page = context.pages()[0] || await context.newPage();
        await page.goto(practiceUrl, {waitUntil: 'domcontentloaded', timeout: 15000});
    } catch (error) {
        await context.close();
        throw error;
    }
    return context;
}

function reportError(paths, error) {
    const message = error.message || 'Practice could not open.';
    fs.mkdirSync(paths.cache, {recursive: true});
    fs.appendFileSync(path.join(paths.cache, 'practice-launch.log'), `${new Date().toISOString()} ${message}\n`);
    process.stderr.write(`${message}\n`);
}

if (require.main === module) {
    const paths = createPaths(path.resolve(__dirname, '..'));
    launchPractice(paths).catch(error => { reportError(paths, error); process.exitCode = 1; });
}

module.exports = {createPaths, ensureBackend, launchPractice, validateHealth, getExecutablePath, readHealth, startBackend};
