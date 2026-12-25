'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const test = require('node:test');
const { DEFAULT_PATTERNS, LIMITS, classify, compileRule, compileRules, computeMasks, decide, discoverSecrets, hiddenEntries, literalRule, markTracked } = require('../lib/masks');
const { samePath } = require('../lib/paths');

const rels = (found) => found.map((f) => path.relative(f.mountHost, f.host).split(path.sep).join('/')).sort();
const mk = (root, rel, content = 'x') => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

/** A project with secrets in the usual places, plus noise that must be skipped. */
function secretTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-mask-'));
  mk(root, '.env', 'SECRET=1');
  mk(root, '.env.local');
  mk(root, '.env.example'); // a template: must stay visible
  mk(root, 'packages/api/.env.production');
  mk(root, 'config/api.pem');
  mk(root, 'keys/id_rsa_github');
  mk(root, '.aws/credentials');
  mk(root, 'secrets/token.txt');
  mk(root, 'src/app.js');
  mk(root, 'README.md');
  // Dependencies, caches and build output are not scanned.
  mk(root, 'node_modules/dep/.env');
  mk(root, '.git/HEAD');
  mk(root, 'dist/.env');
  return root;
}

test('default rules hide secrets by name at any depth, but keep templates', () => {
  const rules = compileRules(DEFAULT_PATTERNS);
  const hidden = (rel) => !!decide(rules, rel, path.posix.basename(rel));
  for (const rel of ['.env', '.env.local', '.env.production', 'packages/api/.env', 'config/server.pem', 'keys/id_ed25519', 'id_rsa_github', 'deploy/app.pem', 'creds/service-account-prod.json', 'infra/prod.tfvars', 'vault.kdbx']) {
    assert.ok(hidden(rel), `${rel} should be hidden`);
  }
  for (const rel of ['.env.example', '.env.sample', '.env.template', '.env.dist', 'src/app.js', 'environment.ts', 'env-config.md', 'certs/server.crt', 'package.json']) {
    assert.ok(!hidden(rel), `${rel} should stay visible`);
  }
  assert.ok(hidden('.aws') && hidden('secrets') && hidden('.ssh') && hidden('.kube'), 'credential folders');
  assert.ok(!hidden('aws-sdk.ts') && !hidden('src/secrets-manager.ts'), 'only whole names, not fragments');
  assert.equal(decide(rules, '.env', '.env'), '.env', 'the rule that matched is reported');
  assert.equal(classify(rules, '.env.example', '.env.example'), null, 'a built-in exception: neither hidden nor an exposure');
  assert.deepEqual(classify(rules, 'src/app.js', 'app.js'), null, 'no rule mentions it');
  assert.deepEqual(classify(rules, '.env.local', '.env.local'), { rule: '.env.*', hidden: true, kept: false });
  assert.deepEqual(classify([...rules, compileRule('!.env', undefined, false)], '.env', '.env'), { rule: '!.env', hidden: false, kept: true }, 'a --keep rule: listed as readable');
  assert.equal(classify([compileRule('!notes.md', undefined, false)], 'notes.md', 'notes.md'), null, 'keeping something that is not a secret changes nothing');
});

test('a file exposed with --keep stays listed as readable, can be hidden again by hand, and its folder is still scanned', async () => {
  const root = secretTree();
  try {
    mk(root, 'secrets/db.pem');
    // The way secretRules() adds a --keep pattern: a loud negation.
    const keep = (pattern) => compileRule(`!${pattern}`, undefined, false);
    const { found: onlyRoot } = await discoverSecrets([{ host: root, ro: false }], [...compileRules(DEFAULT_PATTERNS), keep('/.env')]);
    const env = onlyRoot.find((f) => path.relative(root, f.host) === '.env');
    assert.equal(env.hidden, false, 'listed, with the rule that keeps it');
    assert.equal(env.rule, '!/.env');
    assert.ok(!onlyRoot.some((f) => path.basename(f.host) === '.env.example'), 'a built-in exception is not a secret: not listed');
    assert.ok(onlyRoot.some((f) => f.hidden && path.basename(f.host) === '.env.local'), 'the other .env files are unaffected');

    // "!secrets" keeps the folder visible, so what is inside it is scanned and hidden on its own.
    const { found } = await discoverSecrets([{ host: root, ro: false }], [...compileRules(DEFAULT_PATTERNS), keep('/.env'), keep('secrets')]);
    const secrets = found.find((f) => path.relative(root, f.host) === 'secrets');
    assert.equal(secrets.hidden, false);
    const pem = found.find((f) => path.relative(root, f.host).split(path.sep).join('/') === 'secrets/db.pem');
    assert.equal(pem.hidden, true, 'a secret inside a kept folder is found');

    const byName = (list) => list.map((f) => path.basename(f.host)).sort();
    assert.deepEqual(byName(hiddenEntries(found)), ['.aws', '.env.local', '.env.production', 'api.pem', 'db.pem', 'id_rsa_github'], 'by default the rules decide');
    const local = found.find((f) => path.basename(f.host) === '.env.local');
    assert.ok(!hiddenEntries(found, { unhidden: [local.host] }).includes(local), 'made visible by hand');
    assert.ok(hiddenEntries(found, { unhidden: [local.host] }).includes(pem), 'the others stay hidden');
    assert.ok(hiddenEntries(found, { enforced: [env.host] }).some((f) => samePath(f.host, env.host)), 'a kept file, hidden again by hand');

    // The same negation inside a pattern list (built-in, or config.json) is
    // quiet: "not a secret", so it is neither hidden nor reported as an exposure.
    const quiet = await discoverSecrets([{ host: root, ro: false }], compileRules([...DEFAULT_PATTERNS, '!*.pem']));
    assert.ok(!quiet.found.some((f) => path.basename(f.host) === 'api.pem'), 'not reported');
    assert.ok(quiet.found.some((f) => f.hidden), 'everything else is still hidden');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a pattern with a slash is anchored to the mounted folder; ** crosses folders', () => {
  const onlyAtRoot = [compileRule('/.env')];
  assert.ok(decide(onlyAtRoot, '.env', '.env'));
  assert.ok(!decide(onlyAtRoot, 'packages/api/.env', '.env'), 'the same name deeper down is left alone');
  assert.ok(decide([compileRule('./config/*.pem')], 'config/a.pem', 'a.pem'));
  assert.ok(!decide([compileRule('./config/*.pem')], 'config/sub/a.pem', 'a.pem'), '* stays within one segment');
  assert.ok(!decide([compileRule('config/*.pem')], 'other/a.pem', 'a.pem'), 'a slash anywhere anchors it');
  const deep = [compileRule('**/secrets.json')];
  assert.ok(decide(deep, 'secrets.json', 'secrets.json') && decide(deep, 'a/b/secrets.json', 'secrets.json'));
  const middle = [compileRule('a/**/b')];
  assert.ok(decide(middle, 'a/b', 'b') && decide(middle, 'a/x/y/b', 'b'));
  assert.ok(!decide(middle, 'a/xb', 'xb'));
  const exact = [literalRule('config/a.key')];
  assert.ok(decide(exact, 'config/a.key', 'a.key') && !decide(exact, 'config/b.key', 'b.key'));
});

test('the last matching rule wins, so "!x" keeps a file visible', () => {
  const keepTestKey = compileRules(['*.key', '!test.key']);
  assert.ok(!decide(keepTestKey, 'test.key', 'test.key'));
  assert.ok(decide(keepTestKey, 'prod.key', 'prod.key'));
  const reversed = compileRules(['!test.key', '*.key']);
  assert.ok(decide(reversed, 'test.key', 'test.key'));
  // Names compare case-insensitively on Windows, where file names are too.
  const any = compileRules(['*.key']);
  assert.equal(!!decide(any, 'A.KEY', 'A.KEY'), process.platform === 'win32');
});

test('discovery finds secrets inside a folder and skips dependencies, VCS internals and build output', async () => {
  const root = secretTree();
  try {
    const { found, links, truncated } = await discoverSecrets([{ host: root, ro: false }], compileRules(DEFAULT_PATTERNS));
    assert.equal(truncated, false);
    assert.deepEqual(links, []);
    assert.deepEqual(rels(found), ['.aws', '.env', '.env.local', 'config/api.pem', 'keys/id_rsa_github', 'packages/api/.env.production', 'secrets']);
    const kind = Object.fromEntries(found.map((f) => [path.relative(f.mountHost, f.host), f.kind]));
    assert.equal(kind['.aws'], 'dir');
    assert.equal(kind['secrets'], 'dir');
    assert.equal(kind['.env'], 'file');
    assert.ok(!rels(found).some((r) => r.includes('token.txt')), 'a hidden folder is covered as a whole, not file by file');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('discovery stops at its limits and says so', async () => {
  const root = secretTree();
  try {
    const rules = compileRules(DEFAULT_PATTERNS);
    assert.equal((await discoverSecrets([{ host: root }], rules, { ...LIMITS, maxEntries: 3 })).truncated, true);
    assert.equal((await discoverSecrets([{ host: root }], rules, { ...LIMITS, maxDepth: 0 })).truncated, true);
    assert.equal((await discoverSecrets([{ host: root }], rules, { ...LIMITS, maxMs: -1 })).truncated, true);
    assert.equal((await discoverSecrets([{ host: path.join(root, 'missing') }], rules)).found.length, 0, 'an unreadable folder is not an error');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a sub-folder mounted on its own is scanned once, through its own mount', async () => {
  const root = secretTree();
  try {
    const mounts = [{ host: root, ro: false }, { host: path.join(root, 'packages'), ro: false }];
    const { found } = await discoverSecrets(mounts, compileRules(DEFAULT_PATTERNS));
    const hit = found.find((f) => f.host.endsWith('.env.production'));
    assert.ok(hit, 'the nested .env is found');
    assert.equal(hit.mountHost, path.join(root, 'packages'), 'reported under the mount it belongs to');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('covers are created for every path a secret is reachable through, never for a mounted folder itself', async () => {
  const root = secretTree();
  try {
    const mounts = [
      { host: root, ro: false, target: '/workspace/app' },
      { host: path.join(root, 'packages'), ro: false, target: '/workspace/packages' },
      { host: path.join(root, 'secrets'), ro: true, target: '/workspace/secrets-only' },
    ];
    const { found } = await discoverSecrets(mounts, compileRules(DEFAULT_PATTERNS));
    const targets = computeMasks(mounts, found).map((m) => m.target).sort();
    assert.ok(targets.includes('/workspace/app/packages/api/.env.production'), '…through the parent folder');
    assert.ok(targets.includes('/workspace/packages/api/.env.production'), '…and through the sub-folder mounted on its own');
    assert.ok(!targets.includes('/workspace/secrets-only'), 'a folder the user mounted on purpose is never covered');
    assert.ok(targets.includes('/workspace/app/secrets'), '…but it is still covered inside its parent');

    const kept = computeMasks(mounts, found, [path.join(root, '.env')]);
    assert.ok(!kept.some((m) => m.rel === '.env'), 'a file kept visible is not covered');
    assert.ok(kept.some((m) => m.rel === '.env.local'), 'the others still are');
    assert.deepEqual(computeMasks(mounts, found, found.map((f) => f.host)), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('links that look like secrets are reported, not covered', async () => {
  const root = secretTree();
  try {
    const link = path.join(root, 'id_rsa_link');
    try {
      fs.symlinkSync(path.join(root, 'src', 'app.js'), link, 'file');
    } catch (err) {
      if (['EPERM', 'EACCES', 'ENOENT'].includes(err.code)) return; // creating file links needs a privilege here
      throw err;
    }
    const { found, links } = await discoverSecrets([{ host: root }], compileRules(DEFAULT_PATTERNS));
    assert.equal(links.length, 1);
    assert.equal(path.basename(links[0].host), 'id_rsa_link');
    assert.ok(!rels(found).includes('id_rsa_link'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('hidden files that git tracks are marked, so the user can be warned', async () => {
  const root = secretTree();
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' }).toString();
  try {
    // The fixture plants a fake ".git" to check it is skipped; make room for a real one.
    fs.rmSync(path.join(root, '.git'), { recursive: true, force: true });
    git('init', '-q');
    git('config', 'user.name', 'T');
    git('config', 'user.email', 't@example.com');
    git('add', 'config/api.pem', 'src/app.js');
    git('commit', '-qm', 'init');
    const mounts = [{ host: root, ro: false, target: '/workspace/app' }];
    const { found } = await discoverSecrets(mounts, compileRules(DEFAULT_PATTERNS));
    const masks = await markTracked(computeMasks(mounts, found));
    assert.equal(masks.find((m) => m.rel === 'config/api.pem').tracked, true, 'committed to git');
    assert.equal(masks.find((m) => m.rel === '.env').tracked, false, 'only on disk');
    assert.equal(masks.find((m) => m.rel === 'secrets').tracked, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
