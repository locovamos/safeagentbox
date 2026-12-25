'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { DATA_DIR, IMAGE, NET_DEFS, NETWORKS, PROXY_IMAGE, RESOURCES, SECRETS_DIR, STATE_DIR, UsageError, buildSession, pickDataDir, resourcesFor, runArgs, sessionId, splitArgs, renderSession, mountRows, planRows } = require('../lib/compose');
const { listAgents } = require('../lib/agents');
const { collectGitSettings } = require('../lib/hostgit');
const { DEFAULT_PATTERNS, compileRules, discoverSecrets } = require('../lib/masks');
const { cleanup, makeTree } = require('./helpers');

test('the data folder: the tool folder in a git checkout, your config folder as an installed package, or SAFEAGENTBOX_DATA', () => {
  const t = makeTree();
  try {
    const name = require('../package.json').name;
    const checkout = path.join(t.root, 'clone'); // what "git clone" gives you
    fs.mkdirSync(path.join(checkout, '.git'), { recursive: true });
    const installed = path.join(t.root, 'node_modules', name); // what "npm install -g" gives you: npm replaces it on every update
    fs.mkdirSync(installed, { recursive: true });

    assert.equal(pickDataDir({ toolDir: checkout, env: {}, platform: 'linux', home: '/home/x' }), checkout);
    assert.equal(pickDataDir({ toolDir: installed, env: {}, platform: 'linux', home: '/home/x' }), path.join('/home/x', '.config', name));
    assert.equal(pickDataDir({ toolDir: installed, env: { XDG_CONFIG_HOME: '/home/x/elsewhere' }, platform: 'linux', home: '/home/x' }), path.join('/home/x/elsewhere', name));
    assert.equal(pickDataDir({ toolDir: installed, env: {}, platform: 'darwin', home: '/Users/x' }), path.join('/Users/x', 'Library', 'Application Support', name));
    const roaming = path.join('/Users/x', 'AppData', 'Roaming');
    assert.equal(pickDataDir({ toolDir: installed, env: { APPDATA: roaming }, platform: 'win32', home: '/Users/x' }), path.join(roaming, name));
    assert.equal(pickDataDir({ toolDir: installed, env: {}, platform: 'win32', home: '/Users/x' }), path.join(roaming, name), 'even without APPDATA');
    const mine = path.join(t.root, 'mine');
    assert.equal(pickDataDir({ toolDir: checkout, env: { SAFEAGENTBOX_DATA: mine }, platform: 'linux', home: '/home/x' }), mine, 'the override wins, even for a checkout');
  } finally {
    cleanup(t.root);
  }
});

test('tests run with a data folder of their own, never the real one', () => {
  assert.match(DATA_DIR, /sab-test-data-/, 'set up by test/setup.js before anything is required');
  assert.ok(STATE_DIR.startsWith(DATA_DIR));
  assert.equal(process.env.SAFEAGENTBOX_DATA, DATA_DIR);
});

test('docker-compose.yml and the launcher agree on every Docker name', () => {
  // Images, networks, volumes and the label are spelled out in both places.
  const yaml = fs.readFileSync(path.join(__dirname, '..', 'docker-compose.yml'), 'utf8');
  const name = require('../package.json').name;
  assert.ok(IMAGE.startsWith(`${name}:`), 'the image is named after the package');
  assert.ok(yaml.includes(`image: ${IMAGE}`), IMAGE);
  assert.ok(PROXY_IMAGE.startsWith(`${name}-egress:`), 'and so is the proxy image');
  assert.ok(yaml.includes(`image: ${PROXY_IMAGE}`), PROXY_IMAGE);
  for (const def of Object.values(NET_DEFS)) assert.ok(yaml.includes(`name: ${def.name}`), `network ${def.name}`);
  for (const a of listAgents()) {
    assert.equal(a.homeVolume, `${name}-${a.id}-home`);
    assert.ok(yaml.includes(`name: ${a.homeVolume}`), `volume ${a.homeVolume}`);
  }
  assert.ok(yaml.includes(`${name}: "true"`), 'the label the launcher lists containers and volumes by');
});

function plan(overrides = {}) {
  return {
    agent: 'claude',
    mode: 'run',
    mounts: [],
    network: 'full',
    resources: resourcesFor({}),
    ephemeralHome: false,
    agentArgs: [],
    ...overrides,
  };
}

test('sessionId is sortable and ends with the agent', () => {
  const id = sessionId('kimi', new Date(2026, 11, 25, 9, 5, 3));
  assert.equal(id, '20261225-090503-kimi');
});

test('splitArgs respects quotes like a shell', () => {
  assert.deepEqual(splitArgs('--continue --model "claude sonnet"'), ['--continue', '--model', 'claude sonnet']);
  assert.deepEqual(splitArgs("  "), []);
  assert.deepEqual(splitArgs(`-p 'say "hi"'`), ['-p', 'say "hi"']);
});

test('resourcesFor validates its inputs', () => {
  assert.equal(resourcesFor({ res: 'light' }).detail, '2 CPUs · 2 GB RAM · 256 processes');
  const custom = resourcesFor({ res: 'heavy', cpus: '3', memory: '6Gb', pids: '500' });
  assert.deepEqual([custom.cpus, custom.memory, custom.pids], [3, '6g', 500]);
  assert.throws(() => resourcesFor({ res: 'enormous' }), UsageError);
  assert.throws(() => resourcesFor({ cpus: 'lots' }), UsageError);
  assert.throws(() => resourcesFor({ memory: '4096' }), /needs? a size with a unit|expects a size with a unit/);
  for (const id of Object.keys(RESOURCES)) assert.ok(resourcesFor({ res: id }).detail.includes('GB'));
});

test('buildSession drops nested folders, picks the primary and names targets', () => {
  const t = makeTree();
  try {
    const s = buildSession(
      plan({
        mounts: [
          { host: t.gamma, ro: true },
          { host: t.sub, ro: false }, // nested inside alpha: adds nothing
          { host: t.alpha, ro: false },
        ],
      }),
      { date: new Date(2026, 11, 25, 17, 30, 0) },
    );
    assert.equal(s.id, '20261225-173000-claude');
    assert.equal(s.project, 'sab-20261225-173000-claude');
    assert.equal(s.mounts.length, 2, 'gamma (ro) and alpha (rw)');
    assert.equal(s.dropped.length, 1);
    assert.equal(s.primary, '/workspace/alpha', 'the first writable folder is where the agent starts');
    assert.equal(s.mounts.find((m) => m.target === '/workspace/gamma').ro, true);
    const rows = mountRows(s);
    assert.deepEqual(
      rows.map((r) => r.mode),
      ['ro', 'rw'],
    );
    assert.equal(rows.find((r) => r.target === '/workspace/alpha').marker, '*');
  } finally {
    cleanup(t.root);
  }
});

test('buildSession rejects an unknown agent, no folders, or a bad network mode', () => {
  assert.throws(() => buildSession(plan({ agent: 'hal' })), /Unknown agent/);
  assert.throws(() => buildSession(plan({ mounts: [] })), /at least one folder/);
  assert.throws(() => buildSession(plan({ mounts: [{ host: os.tmpdir(), ro: false }], network: 'maybe' })), /Network mode/);
});

test('the session file only ever adds what was chosen', () => {
  const t = makeTree();
  try {
    const common = plan({ mounts: [{ host: t.alpha, ro: false }, { host: t.gamma, ro: true }], agentArgs: ['--continue'] });
    for (const network of ['full', 'allowlist', 'off']) {
      const yaml = renderSession(buildSession({ ...common, network }, { gitEnv: [['core.autocrlf', 'true']] }));
      const body = yaml.split('\n').filter((l) => !l.startsWith('#')).join('\n'); // the YAML, without its header comments
      assert.match(yaml, /^  claude:$/m);
      assert.match(yaml, /^        source: ".*alpha"$/m);
      assert.match(yaml, /target: "\/workspace\/alpha"$/m);
      assert.match(yaml, /target: "\/workspace\/gamma"\n\s+read_only: true/);
      assert.doesNotMatch(yaml, /sub|notes\.txt|\.ssh/, 'nothing but the chosen folders');
      assert.match(yaml, /GIT_CONFIG_COUNT: "1"/);
      if (network === 'off') {
        assert.doesNotMatch(body, /network|proxy|PROXY/, 'offline sessions open nothing');
      } else {
        assert.match(yaml, /network_mode: !reset null/);
        assert.match(yaml, network === 'allowlist' ? /- sandbox/ : /- egress/);
      }
      if (network === 'allowlist') {
        assert.match(yaml, /condition: service_healthy/);
        assert.match(yaml, /HTTPS_PROXY: "http:\/\/proxy:3128"/);
        assert.match(yaml, /NODE_USE_ENV_PROXY: "1"/);
      }
    }
    const eph = renderSession(buildSession({ ...common, ephemeralHome: true }));
    assert.match(eph, /- type: volume\n\s+target: "\/home\/agent"/, 'ephemeral home replaces the named volume');
  } finally {
    cleanup(t.root);
  }
});

test('every network mode needs the networks it uses', () => {
  assert.deepEqual(NETWORKS.off.uses, []);
  assert.deepEqual(NETWORKS.full.uses, ['egress']);
  assert.deepEqual(NETWORKS.allowlist.uses, ['egress', 'sandbox']);
});

test('runArgs puts the service first and the command after it', () => {
  const t = makeTree();
  try {
    const s = buildSession(plan({ mounts: [{ host: t.alpha, ro: false }], agentArgs: ['--continue', '--model', 'x'] }));
    const args = runArgs(s);
    const sep = args.indexOf('--');
    assert.ok(sep > args.indexOf('run'), 'the separator comes after `run`');
    assert.deepEqual(
      args.slice(sep + 1),
      ['claude', 'claude', '--continue', '--model', 'x'],
      'service first, then the container command (agent + its arguments)',
    );
    const shell = buildSession(plan({ mode: 'shell', mounts: [{ host: t.alpha, ro: false }], agentArgs: ['-c', 'echo hi'] }));
    const sh = runArgs(shell);
    assert.deepEqual(sh.slice(sh.indexOf('--') + 1), ['claude', 'bash', '-c', 'echo hi']);
  } finally {
    cleanup(t.root);
  }
});

test('planRows describes what is about to happen', () => {
  const t = makeTree();
  try {
    const s = buildSession(plan({ mounts: [{ host: t.alpha, ro: false }] }));
    const rows = Object.fromEntries(planRows(s));
    assert.equal(rows.Agent, 'Claude Code');
    assert.match(rows.Network, /^Full internet/);
    assert.match(rows.Limits, /4 CPUs/);
    assert.match(rows.Home, /safeagentbox-claude-home/);
    assert.equal(rows['API keys'], undefined, 'no key file, no row');
    const eph = buildSession(plan({ mounts: [{ host: t.alpha, ro: false }], ephemeralHome: true }));
    assert.match(Object.fromEntries(planRows(eph)).Home, /temporary|wiped/);
  } finally {
    cleanup(t.root);
  }
});

test('the plan names a key file by its place in the data folder, not by a long path back from the package', () => {
  const t = makeTree();
  try {
    // In the tests the data folder is far from the package, as after "npm install -g".
    fs.mkdirSync(SECRETS_DIR, { recursive: true });
    const file = path.join(SECRETS_DIR, 'claude.env');
    fs.writeFileSync(file, 'ANTHROPIC_API_KEY=fake\n');
    try {
      const rows = Object.fromEntries(planRows(buildSession(plan({ mounts: [{ host: t.alpha, ro: false }] }))));
      assert.equal(rows['API keys'], `${path.join('secrets', 'claude.env')}  (passed to Claude Code only)`);
    } finally {
      fs.rmSync(SECRETS_DIR, { recursive: true, force: true });
    }
  } finally {
    cleanup(t.root);
  }
});

test('collectGitSettings mirrors the host and forces filemode=false on Windows', () => {
  const t = makeTree();
  try {
    const pairs = collectGitSettings(t.root);
    if (process.platform === 'win32') assert.ok(pairs.some(([k, v]) => k === 'core.filemode' && v === 'false'));
    assert.ok(pairs.every(([k]) => /^(core\.|user\.)/.test(k)), 'only non-secret git settings');
  } finally {
    cleanup(t.root);
  }
});

test('secret files found in a mount are covered in the session file', async () => {
  const t = makeTree();
  try {
    fs.mkdirSync(path.join(t.alpha, 'config'));
    fs.writeFileSync(path.join(t.alpha, '.env'), 'SECRET=1');
    fs.writeFileSync(path.join(t.alpha, 'config', 'api.pem'), 'key');
    fs.writeFileSync(path.join(t.gamma, '.env'), 'SECRET=2');
    const mounts = [
      { host: t.alpha, ro: false },
      { host: t.gamma, ro: true },
    ];
    const found = await discoverSecrets(mounts, compileRules(DEFAULT_PATTERNS));
    const s = buildSession(plan({ mounts }), { found });
    assert.deepEqual(
      s.masks.map((m) => m.target),
      ['/workspace/alpha/.env', '/workspace/alpha/config/api.pem', '/workspace/gamma/.env'],
      'found in both the writable and the read-only folder',
    );
    const yaml = renderSession(s);
    assert.match(yaml, /source: ".*state\/masks\/empty"\n\s+target: "\/workspace\/alpha\/\.env"\n\s+read_only: true/);
    assert.match(yaml, /target: "\/workspace\/gamma\/\.env"\n\s+read_only: true/, 'read-only folders get covers too');
    assert.doesNotMatch(yaml, /SECRET/, 'the content never appears');
    assert.match(Object.fromEntries(planRows(s)).Hidden, /^3 files, e\.g\./);

    // Keeping one file visible (by its host path, so the other folder's .env
    // is unaffected), or switching hiding off, removes its cover.
    const kept = buildSession(plan({ mounts, unhidden: [path.join(t.alpha, '.env')] }), { found });
    assert.ok(!kept.masks.some((m) => m.target === '/workspace/alpha/.env'));
    assert.ok(kept.masks.some((m) => m.target === '/workspace/gamma/.env'), 'the same name in another folder stays hidden');
    const off = buildSession(plan({ mounts, hide: false }), { found });
    assert.deepEqual(off.masks, []);
    assert.doesNotMatch(renderSession(off), /masks\/empty|tmpfs:\n\s+- "\/workspace/, 'nothing is covered');
    assert.match(Object.fromEntries(planRows(off)).Hidden, /^none — 3 secret-looking files are readable/);
    assert.match(Object.fromEntries(planRows(off)).Readable, /^\.env, config\/api\.pem, \.env — kept visible/);

    // A file a rule keeps (hidden: false) gets no cover, is reported as
    // readable, and is covered again when enforced by hand.
    const keptList = found.found.map((f) => (f.mountHost === t.alpha && path.basename(f.host) === '.env' ? { ...f, hidden: false } : f));
    const partial = buildSession(plan({ mounts }), { found: { found: keptList } });
    assert.ok(!partial.masks.some((m) => m.target === '/workspace/alpha/.env'));
    assert.equal(partial.masks.length, 2, 'the other files are still covered');
    assert.match(Object.fromEntries(planRows(partial)).Readable, /^\.env — kept visible on purpose/);
    const forced = buildSession(plan({ mounts, enforced: [path.join(t.alpha, '.env')] }), { found: { found: keptList } });
    assert.ok(forced.masks.some((m) => m.target === '/workspace/alpha/.env'), 'hidden again by hand');
  } finally {
    cleanup(t.root);
  }
});
