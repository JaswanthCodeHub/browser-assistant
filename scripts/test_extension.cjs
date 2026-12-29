const {readdirSync} = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

// Pass explicit paths so Node versions without test glob support work in
// Windows shells as well as shells that expand wildcards themselves.
const extension = path.resolve(__dirname, '..', 'extension');
const tests = readdirSync(extension, {withFileTypes: true})
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.cts'))
    .map(entry => path.join(extension, entry.name))
    .sort();
if (!tests.length) {
    console.error('No extension tests were found.');
    process.exitCode = 1;
} else {
    const result = spawnSync(process.execPath, ['--test', ...tests], {stdio: 'inherit'});
    if (result.error) console.error(`Could not run extension tests: ${result.error.message}`);
    process.exitCode = result.status ?? 1;
}
