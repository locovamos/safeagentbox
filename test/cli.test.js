'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const test = require('node:test');
const { HELP, main, parseArgs, secretRules } = require('../lib/cli');
const { CONFIG_FILE, SECRETS_DIR, STATE_DIR } = require('../lib/compose');
const { classify } = require('../lib/masks');
const { IO } = require('../lib/ui');
const { cleanup, makeTree, strip } = require('./helpers');

test('the command and the help text carry the package name', () => {
  const pkg = require('../package.json');
  assert.deepEqual(Object.keys(pkg.bin), [pkg.name], 'one command, named after the package');
  assert.ok(fs.existsSync(path.join(__dirname, '..', pkg.bin[pkg.name])), 'and its file exists');
  const first = HELP.trimStart().split('\n')[0];
  assert.match(first, new RegExp(`^${pkg.name} \\d+\\.\\d+\\.\\d+ `), 'the first line of the help');
});

test('secretRules: built-in list + config.json + --hide, and only --keep is reported as an exposure', () => {
  const t = makeTree();
  try {
    const mounts = [{ host: t.alpha, ro: false }];
    const literal = path.join(t.alpha, 'sub', 'file.txt');
    const rules = secretRules(
      { hide: ['*.kdbx', literal], keep: ['.env', path.join(t.alpha, 'sub')] },
      { maskPatterns: ['deploy/*.json', '!*.pem'] },
      mounts,
    );
    const of = (rel, name = path.basename(rel)) => classify(rules, rel, name);
    assert.equal(of('.env.local').hidden, true, 'built-in');
    assert.equal(of('.env.example'), null, 'a built-in exception is neither hidden nor reported');
    assert.equal(of('deploy/a.json').hidden, true, 'from config.json');
    assert.equal(of('config/a.pem'), null, 'a "!pattern" in config.json means "not a secret": silent');
    assert.equal(of('other/a.json'), null, 'a slash anchors the pattern to the mounted folder');
    assert.equal(of('db.kdbx').hidden, true, '--hide');
    assert.equal(of('sub/file.txt').hidden, true, 'an existing path given to --hide is taken literally');
    assert.equal(of('file.txt'), null, '…and only that path');
    assert.deepEqual(of('.env'), { rule: '!.env', hidden: false, kept: true }, '--keep: still listed, as readable');
    assert.equal(of('sub'), null, '…and the folder is not reported');
  } finally {
    cleanup(t.root);
  }
});

test('secretRules refuses a --keep/--hide path that is not inside a mounted folder', () => {
  const t = makeTree();
  try {
    const mounts = [{ host: t.alpha, ro: false }];
    assert.throws(() => secretRules({ hide: [], keep: [t.beta] }, {}, mounts), /--keep: .* is not inside one of the mounted folders\./);
    assert.throws(() => secretRules({ hide: [t.alpha], keep: [] }, {}, mounts), /--hide: .* is a whole mounted folder\. Name a file or folder inside it\./);
    assert.throws(() => secretRules({ hide: [path.join(t.alpha, 'nope.txt')], keep: [] }, {}, mounts), /--hide: not found/);
  } finally {
    cleanup(t.root);
  }
});

function pipeIO() {
  const output = new PassThrough();
  let text = '';
  output.on('data', (d) => (text += d.toString()));
  return { io: new IO({ input: new PassThrough(), output }), text: () => text };
}

test('parseArgs: commands, options, values and passthrough', () => {
  const o = parseArgs(['shell', '-a', 'kimi', '--ro', 'D:\\b', '--net=off', 'D:\\a', '--', 'git', 'status']);
  assert.equal(o.command, 'shell');
  assert.equal(o.agent, 'kimi');
  assert.deepEqual(o.ro, ['D:\\b']);
  assert.equal(o.network, 'off');
  assert.deepEqual(o.folders, ['D:\\a']);
  assert.deepEqual(o.agentArgs, ['git', 'status'], 'everything after -- goes to the agent untouched');

  assert.throws(() => parseArgs(['--bogus']), /Unknown option/);
  assert.throws(() => parseArgs(['--agent']), /needs a value/);
  assert.equal(parseArgs(['run', 'D:\\a']).command, 'run');
  assert.equal(parseArgs(['D:\\a']).command, null, 'a path is a folder, not a command');
  assert.equal(parseArgs(['.\\build']).command, null, 'a folder named like a command takes a path prefix');
  assert.equal(parseArgs(['-n', '-y']).dryRun && parseArgs(['-n', '-y']).yes, true);
  const hiding = parseArgs(['--hide', '*.kdbx', '--hide', '/config/*.pem', '--keep', '.env', '--no-hide', '.']);
  assert.deepEqual(hiding.hide, ['*.kdbx', '/config/*.pem'], 'repeatable');
  assert.deepEqual(hiding.keep, ['.env']);
  assert.equal(hiding.noHide, true);
});

test('secret-looking files are hidden by default; --keep, --no-hide and --hide change that', async () => {
  const t = makeTree();
  try {
    fs.writeFileSync(path.join(t.alpha, '.env'), 'SECRET=1');
    const run = (args) => {
      const p = pipeIO();
      return main(['-n', '-y', '-a', 'claude', '--net', 'off', t.alpha, ...args], { io: p.io }).then((code) => ({ code, out: strip(p.text()) }));
    };
    let r = await run([]);
    assert.equal(r.code, 0);
    assert.match(r.out, /Hidden\s+1 file, e\.g\. \.env/);
    assert.match(r.out, /hides\s+\.env$/m);
    assert.match(r.out, /target: "\/workspace\/alpha\/\.env"\n\s+read_only: true/, 'the cover is in the session file');
    assert.doesNotMatch(r.out, /SECRET/, 'the content never appears in the plan or the session file');

    r = await run(['--keep', '.env']);
    assert.doesNotMatch(r.out, /target: "\/workspace\/alpha\/\.env"/);
    assert.match(r.out, /Hidden\s+none — 1 secret-looking file is readable/);
    assert.match(r.out, /Readable\s+\.env — kept visible on purpose/, 'a kept file is still reported, as an exposure');
    assert.match(r.out, /shows\s+\.env$/m);

    fs.writeFileSync(path.join(t.alpha, 'notes.kdbx'), 'k'); // not a secret by default: shown as a test for --hide
    fs.unlinkSync(path.join(t.alpha, 'notes.kdbx'));
    fs.writeFileSync(path.join(t.alpha, 'app.kdbx'), 'k');
    r = await run(['--hide', '*.kdbx', '--keep', '.env']);
    assert.match(r.out, /Hidden\s+1 file, e\.g\. app\.kdbx/, '--hide adds a pattern, --keep removes the other');
    assert.match(r.out, /target: "\/workspace\/alpha\/app\.kdbx"\n\s+read_only: true/);
    assert.match(r.out, /Readable\s+\.env — kept visible on purpose/, 'both states are shown together');
    fs.unlinkSync(path.join(t.alpha, 'app.kdbx'));

    r = await run(['--keep', path.join(t.alpha, '.env')]);
    assert.doesNotMatch(r.out, /masks\/empty/, 'an existing path is taken literally');
    assert.match(r.out, /Hidden\s+none — 1 secret-looking file is readable/);

    r = await run(['--no-hide']);
    assert.doesNotMatch(r.out, /masks\/empty/);
    assert.match(r.out, /Hidden\s+none — 1 secret-looking file is readable/);

    r = await run(['--keep', path.join(t.beta, 'nope.pem')]);
    assert.equal(r.code, 2, 'a path that is not inside a mounted folder is refused');
    assert.match(r.out, /--keep: not found/);
    assert.equal(fs.readFileSync(path.join(t.alpha, '.env'), 'utf8'), 'SECRET=1', 'nothing on disk is touched by a dry run');
  } finally {
    cleanup(t.root);
  }
});

test('non-interactive terminal: flags only, dry run touches nothing on disk', async () => {
  const t = makeTree();
  const before = fs.existsSync(STATE_DIR) ? fs.readdirSync(path.join(STATE_DIR, 'sessions') || STATE_DIR).length : 0;
  try {
    const p = pipeIO();
    const code = await main(['-n', '-y', '-a', 'pi', '--net', 'off', t.alpha, '--ro', t.gamma], { io: p.io });
    assert.equal(code, 0);
    const out = strip(p.text());
    assert.match(out, /Agent\s+pi$/m);
    assert.match(out, /read_only: true/);
    assert.match(out, /run --rm -- pi$/m);
    assert.ok(!p.io.interactive);
  } finally {
    cleanup(t.root);
  }
  const after = fs.existsSync(path.join(STATE_DIR, 'sessions')) ? fs.readdirSync(path.join(STATE_DIR, 'sessions')).length : 0;
  assert.equal(after, before, 'a dry run must not write a session file');
});

test('non-interactive terminal without folders explains how to give them (exit 2)', async () => {
  const p = pipeIO();
  const code = await main(['-y', '-a', 'claude'], { io: p.io });
  assert.equal(code, 2);
  assert.match(strip(p.text()), /No folders given\./);
});

test('sensitive folders are refused before Docker is involved (exit 2)', async () => {
  const p = pipeIO();
  const code = await main(['-n', '-y', os.homedir()], { io: p.io });
  assert.equal(code, 2);
  assert.match(strip(p.text()), /Refusing to mount:\s+.*home folder/s);

  const q = pipeIO();
  assert.equal(await main(['-n', '-y', '--net', 'sometimes', '.'], { io: q.io }), 2);
  assert.match(strip(q.text()), /Network mode must be one of/);
});

test('doctor lists the files in the data folder: config.json and the key files that exist', async () => {
  const saved = process.env.SAFEAGENTBOX_DOCKER;
  process.env.SAFEAGENTBOX_DOCKER = path.join(os.tmpdir(), 'sab-no-such-docker'); // the Docker checks fail at once; the file listing is what is tested
  const doctor = async () => {
    const p = pipeIO();
    await main(['doctor'], { io: p.io });
    return strip(p.text());
  };
  try {
    const none = await doctor();
    assert.match(none, /Your files\s+\(/);
    assert.match(none, /config\.json — none \(defaults\)/);
    assert.match(none, /Claude Code\s+secrets[\\/]claude\.env — none/);

    fs.mkdirSync(SECRETS_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, '{}');
    fs.writeFileSync(path.join(SECRETS_DIR, 'claude.env'), 'ANTHROPIC_API_KEY=fake\n');
    const some = await doctor();
    assert.match(some, /OK\s+config\.json/, 'a config.json in the data folder is seen');
    assert.doesNotMatch(some, /config\.json — none/);
    assert.match(some, /OK\s+Claude Code\s+secrets[\\/]claude\.env/, 'and so is a key file, named by its place in that folder');
    assert.match(some, /Kimi Code\s+secrets[\\/]kimi\.env — none/);
    assert.doesNotMatch(some, /ANTHROPIC_API_KEY/, 'the key itself never shows');
  } finally {
    fs.rmSync(SECRETS_DIR, { recursive: true, force: true });
    fs.rmSync(CONFIG_FILE, { force: true });
    if (saved === undefined) delete process.env.SAFEAGENTBOX_DOCKER;
    else process.env.SAFEAGENTBOX_DOCKER = saved;
  }
});
