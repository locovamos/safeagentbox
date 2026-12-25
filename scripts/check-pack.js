'use strict';

// Runs automatically before `npm publish` (see "prepublishOnly" in
// package.json): lists what would be published and refuses if anything
// private is in it — a real API key file, your config.json, or the record of
// previous runs. The "files" list in package.json already keeps them out;
// this is the second lock on that door.

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');

/** The npm that belongs to this node, run without a shell (npm.cmd needs one on Windows). */
function npmPackList() {
  const cli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const args = ['pack', '--dry-run', '--json', '--ignore-scripts'];
  const out = fs.existsSync(cli)
    ? execFileSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
    : execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { cwd: root, encoding: 'utf8', shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'inherit'] });
  return JSON.parse(out)[0].files.map((f) => f.path);
}

const PRIVATE = [
  [/^state\//, 'the record of previous runs'],
  [/(^|\/)config\.json$/, 'your own defaults'],
  [/\.env$/, 'a real key file (only *.env.example may be published)'],
  [/^test\//, 'the test suite'],
  [/^scripts\//, 'repository scripts'],
  [/(^|\/)\.git(\/|$)/, 'git data'],
];
const REQUIRED = [
  'bin/safeagentbox.js',
  'lib/cli.js',
  'docker-compose.yml',
  'Dockerfile',
  'egress/Dockerfile',
  'egress/squid.conf',
  'egress/allowlist.txt',
  'secrets/README.md',
  'config.example.json',
  'README.md',
  'LICENSE',
];

let files;
try {
  files = npmPackList();
} catch (err) {
  console.error('Could not list the package contents (`npm pack --dry-run`).');
  console.error(err.stderr ? String(err.stderr).trim() : err.message);
  process.exit(1);
}

const problems = [];
for (const f of files) {
  const hit = PRIVATE.find(([re]) => re.test(f));
  if (hit) problems.push(`  ${f}  — ${hit[1]}`);
}
for (const r of REQUIRED) if (!files.includes(r)) problems.push(`  missing: ${r}`);

console.log(`The package would contain ${files.length} files:`);
for (const f of files) console.log(`  ${f}`);
if (problems.length) {
  console.error('\nRefusing to publish:');
  for (const p of problems) console.error(p);
  process.exit(1);
}
console.log('\nNothing private in it: OK to publish.');
