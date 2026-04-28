const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const failures = [];

function fail(message) {
  failures.push(message);
}

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

function runNodeCheck(relativePath) {
  const result = spawnSync(process.execPath, ['--check', path.join(root, relativePath)], {
    cwd: root,
    encoding: 'utf8',
  });
  if (result.status !== 0) fail(`${relativePath} has a syntax error:\n${result.stderr || result.stdout}`);
}

runNodeCheck('main.js');
runNodeCheck('preload.js');
runNodeCheck('renderer/renderer.js');

const indexHtml = read('renderer/index.html');
if (!indexHtml.includes('Content-Security-Policy')) fail('renderer/index.html is missing a Content Security Policy.');
if (/\son[a-z]+\s*=/i.test(indexHtml)) fail('renderer/index.html contains inline event handlers.');

const main = read('main.js');
const requiredMainHardening = [
  'contextIsolation: true',
  'nodeIntegration: false',
  'sandbox:',
  'no-sandbox',
  'setWindowOpenHandler',
  'setPermissionRequestHandler',
  'safeStorage',
];
for (const marker of requiredMainHardening) {
  if (!main.includes(marker)) fail(`main.js is missing hardening marker: ${marker}`);
}

const renderer = read('renderer/renderer.js');
if (!renderer.includes('sanitizeRenderedHtml')) fail('renderer markdown output is not sanitized.');
if (/onclick="copyCode\(this\)"/.test(renderer)) fail('renderer markdown copy buttons use inline handlers.');

if (failures.length) {
  console.error('Production check failed:');
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log('Production check passed.');
