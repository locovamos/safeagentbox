'use strict';

// The launcher must never freeze: whatever a rule does, however long a disk
// takes to answer, the menus keep drawing and the keys keep working — and
// what could not be done is said, not waited for.

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const test = require('node:test');
const { main, secretRules } = require('../lib/cli');
const { DEFAULT_PATTERNS, LIMITS, compileRules, discoverSecrets } = require('../lib/masks');
const { buildJumps } = require('../lib/browser');
const { planInteractively } = require('../lib/flows');
const { IS_WIN, driveKnown, probeDrives } = require('../lib/paths');
const scanner = require('../lib/scanner');
const { Cancelled, IO } = require('../lib/ui');
const { cleanup, fakeTTY, makeTree, press, scanned, strip } = require('./helpers');

// These tests drive real key handlers: one wrong key would leave a menu
// waiting forever, so each test has a time limit.
const it = (name, fn) => test(name, { timeout: 30000 }, fn);

/** A folder with long file names: a rule that backtracks badly chokes on them. */
function longNames() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-test-long-'));
  for (let i = 0; i < 12; i++) {
    const dir = path.join(root, `package-${i}`, 'src');
    fs.mkdirSync(dir, { recursive: true });
    for (let j = 0; j < 8; j++) fs.writeFileSync(path.join(dir, `component-file-with-a-long-name-${j}.ts`), '');
  }
  fs.writeFileSync(path.join(root, '.env'), 'A=1');
  return root;
}

/** Wait until the open screen shows `re` (a rule test may take a moment before it is stopped). */
async function until(term, re, limit = 12000) {
  const start = Date.now();
  while (!re.test(term.frame())) {
    if (Date.now() - start > limit) throw new Error(`the screen never showed ${re}; it shows:\n${term.frame()}`);
    await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, 15));
}

function pipeIO() {
  const output = new PassThrough();
  let text = '';
  output.on('data', (d) => (text += d.toString()));
  return { io: new IO({ input: new PassThrough(), output }), text: () => text };
}

// ------------------------------------------------------------------- scan ---

it('a folder read that never comes back is given up on, and the scan says it stopped early', async () => {
  const t = makeTree();
  fs.writeFileSync(path.join(t.alpha, '.env'), 'S=1');
  const fsp = fs.promises;
  const real = fsp.readdir;
  fsp.readdir = () => new Promise(() => {}); // a disk that fell asleep
  try {
    const started = Date.now();
    const result = await discoverSecrets([{ host: t.alpha }], compileRules(DEFAULT_PATTERNS), { ...LIMITS, maxMs: 200 });
    assert.ok(Date.now() - started < 2000, `it took ${Date.now() - started} ms`);
    assert.equal(result.truncated, true, 'said, instead of waited for');
    assert.deepEqual(result.found, []);
  } finally {
    fsp.readdir = real;
    cleanup(t.root);
  }
});

it('the scan runs in another thread: a rule that never returns is stopped, named, and the next scan works', async () => {
  const root = longNames();
  try {
    const mounts = [{ host: root, target: '/workspace/root' }];
    const fine = await scanner.scan(mounts, compileRules(DEFAULT_PATTERNS));
    assert.equal(fine.error, undefined);
    assert.deepEqual(fine.found.map((f) => path.basename(f.host)), ['.env']);

    const started = Date.now();
    const stopped = await scanner.scan(mounts, compileRules([...DEFAULT_PATTERNS, 're:(.*)+Q']));
    assert.ok(Date.now() - started < 8000, `stopped after ${Date.now() - started} ms, not left running`);
    assert.equal(stopped.error, 'the scan stopped answering');
    assert.equal(stopped.slowRule, 're:(.*)+Q', 'the rule is named');
    assert.deepEqual(stopped.found, [], 'nothing is claimed to have been checked');

    const again = await scanner.scan(mounts, compileRules(DEFAULT_PATTERNS));
    assert.equal(again.found.length, 1, 'the thread is replaced, the launcher goes on');
  } finally {
    cleanup(root);
  }
});

it('without the menus, a rule that cannot be run stops the run with the rule named', async () => {
  const root = longNames();
  try {
    const p = pipeIO();
    const code = await main(['-n', '-y', '-a', 'claude', '--net', 'off', '--hide', 're:(.*)+Q', root], { io: p.io });
    assert.equal(code, 2);
    const out = strip(p.text());
    assert.match(out, /could not be checked/);
    assert.match(out, /Rule re:\(\.\*\)\+Q takes too long/);
    assert.doesNotMatch(out, /Hidden\s/, 'nothing started');
  } finally {
    cleanup(root);
  }
});

// ------------------------------------------------------------------ rules ---

it('a rule written in the menus is a pattern, never a path that happens to exist next to the launcher', () => {
  const t = makeTree();
  const cwd = process.cwd();
  process.chdir(t.root);
  try {
    const mounts = [{ host: t.alpha, ro: false }];
    // "notes.txt" exists in the launcher's folder: for --hide that is a path.
    assert.throws(() => secretRules({ hide: ['notes.txt'], keep: [] }, {}, mounts), /--hide: notes\.txt is not inside one of the mounted folders\./);
    // Written in the menus, it is a rule for a file name, wherever it is.
    const rules = secretRules({ hide: [], keep: [] }, {}, mounts, { hide: ['notes.txt'], keep: ['*.old'] });
    const [hide, keep] = rules.slice(-2);
    assert.equal(hide.basename, true);
    assert.equal(hide.re.test('notes.txt'), true);
    assert.equal(keep.negate, true);
    assert.equal(keep.quiet, false, 'a "keep" rule written in the menus reports what it keeps, like --keep');
  } finally {
    process.chdir(cwd);
    cleanup(t.root);
  }
});

// ---------------------------------------------------------------- screens ---

/** The launcher's menus with the folder browser and the rule book replaced by stubs. */
function flow(mounts, scan, rules = []) {
  const book = {
    compiled: () => rules,
    list: () => rules.map((r) => ({ input: r.raw, source: 'run', negate: r.negate, quiet: r.quiet })),
    add: (raw) => {
      rules = [...rules, { raw, negate: false, quiet: true, basename: true, regex: false, re: /^$/ }];
    },
    remove: () => {},
  };
  const ctx = { config: { network: 'off', resources: 'standard' }, lastAgent: 'claude', scan, rules: book };
  const base = { agent: 'claude', mode: 'run', mounts };
  return { ctx, base };
}

it('settings: the screen comes up at once, Start waits for the folders to be checked, the result fills in', async () => {
  const t = makeTree();
  fs.writeFileSync(path.join(t.alpha, '.env'), 'S=1');
  const term = fakeTTY({ columns: 160 });
  let finish;
  const { ctx, base } = flow([{ host: t.alpha, ro: false }], () => new Promise((resolve) => (finish = resolve)));
  try {
    const run = planInteractively(term.io, ctx, base);
    await press(term);
    assert.match(term.frame(), /Review, then start/, 'drawn while the folders are still being read');
    assert.match(term.frame(), /Looking for secret-looking files…/);

    // Start while the check runs: refused, with the reason.
    await press(term, 'down', 'down', 'down', 'down', 'down', 'enter'); // Network, Resources, Hide rules, Keep login, Extra arguments, Start
    await press(term);
    assert.match(term.frame(), /still being checked/);

    // The result arrives: the open screen shows it without a key.
    finish({ found: [{ host: path.join(t.alpha, '.env'), kind: 'file', rule: '.env', hidden: true, mountHost: t.alpha }], links: [], truncated: false });
    await scanned(term);
    assert.match(term.frame(), /Hide secret files\s+\[x\] yes — 1 hidden/);
    assert.doesNotMatch(term.frame(), /Looking for secret-looking/);
    const cancelled = assert.rejects(run, Cancelled); // asked before the key, or the rejection is nobody's
    await press(term, 'ctrl-c');
    await cancelled;
  } finally {
    cleanup(t.root);
  }
});

it('settings: when the folders could not be checked, it is said and Start stays refused', async () => {
  const t = makeTree();
  const term = fakeTTY({ columns: 160 });
  const failed = { found: [], links: [], truncated: true, error: 'the scan stopped answering', slowRule: 're:(.*)+Q' };
  const { ctx, base } = flow([{ host: t.alpha, ro: false }], async () => failed);
  try {
    const run = planInteractively(term.io, ctx, base);
    await press(term);
    await scanned(term);
    assert.match(term.frame(), /The rule re:\(\.\*\)\+Q takes too long/);
    assert.match(term.frame(), /Start is refused/);
    await press(term, 'down', 'down', 'down', 'down', 'down', 'enter'); // Network, Resources, Hide rules, Keep login, Extra arguments, Start
    await press(term);
    assert.match(term.frame(), /Start is refused: the marked folders could not be checked\./);
    const cancelled = assert.rejects(run, Cancelled); // asked before the key, or the rejection is nobody's
    await press(term, 'ctrl-c');
    await cancelled;
  } finally {
    cleanup(t.root);
  }
});

it('the marked folders are read again only when the folders or the rules change', async () => {
  const t = makeTree();
  fs.writeFileSync(path.join(t.alpha, '.env'), 'S=1');
  const term = fakeTTY({ columns: 160 });
  let scans = 0;
  const found = { found: [{ host: path.join(t.alpha, '.env'), kind: 'file', rule: '.env', hidden: true, mountHost: t.alpha }], links: [], truncated: false };
  const { ctx, base } = flow([{ host: t.alpha, ro: false }], async () => {
    scans += 1;
    return found;
  });
  try {
    const run = planInteractively(term.io, ctx, base);
    await press(term);
    await scanned(term);
    assert.equal(scans, 1);
    await press(term, 'down', 'down', 'down', 'enter'); // open the review of hidden files
    assert.match(term.frame(), /Hidden files/);
    await press(term, 'escape'); // back to the settings
    await press(term);
    assert.match(term.frame(), /Review, then start/);
    assert.equal(scans, 1, 'nothing changed: nothing is read again, and no blank screen on the way');

    // A rule added: tested (one read), then the folders are read with it (one more).
    await press(term, 'down', 'down', 'down', 'down', 'enter'); // Network, Resources, Hide secret files, Review hidden files, Hide rules
    await press(term, 'enter', 'enter', 'enter'); // Add a rule, Hide files, By name
    await press(term, '*.txt', 'enter');
    await scanned(term);
    assert.match(term.frame(), /Would hide 1 file/);
    await press(term, 'enter'); // Use it for this run
    await scanned(term);
    assert.equal(scans, 3);
    assert.match(term.frame(), /\*\.txt\s+hides \w+/, 'the new rule is listed with what it does');
    await press(term, 'down', 'down', 'enter'); // Back to the settings
    await press(term);
    assert.equal(scans, 3, 'the rules screen has read them already');
    assert.doesNotMatch(term.frame(), /Looking for secret-looking/);
    const cancelled = assert.rejects(run, Cancelled); // asked before the key, or the rejection is nobody's
    await press(term, 'ctrl-c');
    await cancelled;
  } finally {
    cleanup(t.root);
  }
});

it('a rule that cannot be tested is said to take too long, and is not kept', async () => {
  const root = longNames();
  const term = fakeTTY({ columns: 160 });
  const { ctx, base } = flow([{ host: root, ro: false }], (mounts, rules) => scanner.scan(mounts, rules));
  try {
    const run = planInteractively(term.io, ctx, base);
    await press(term);
    await scanned(term);
    await press(term, 'down', 'down', 'enter'); // Network, Resources, Hide rules
    await press(term, 'enter', 'enter', 'down', 'down', 'enter'); // Add a rule, Hide files, By regular expression
    await press(term, '(.*)+Q', 'enter');
    await until(term, /takes too long|Would hide|Nothing in the marked/);
    assert.match(term.frame(), /takes too long on the marked folders: the check was stopped/);
    assert.doesNotMatch(term.frame(), /Use it for this run/, 'a rule that could not be checked is not offered');
    await press(term, 'down', 'enter'); // Discard it
    await press(term);
    assert.match(term.frame(), /For this run only\s*\n\s*none/, 'nothing was added');
    const cancelled = assert.rejects(run, Cancelled); // asked before the key, or the rejection is nobody's
    await press(term, 'ctrl-c');
    await cancelled;
  } finally {
    cleanup(root);
  }
});

// ----------------------------------------------------------------- drives ---

it('the drives are asked once, and the ones that answer are jump targets', async () => {
  await probeDrives();
  const here = path.parse(process.cwd()).root[0];
  if (IS_WIN) assert.equal(driveKnown(here), true, 'the drive the launcher runs on answers');
  for (const state of [driveKnown('Q')]) assert.ok(state === true || state === false || state === null);
  const jumps = buildJumps({ start: os.homedir() });
  if (IS_WIN) assert.ok(jumps.some((j) => j.path === `${here}:\\`), 'it is offered to the number keys');
  assert.ok(jumps.every((j) => driveKnown(j.path[0]) !== false), 'no drive known to be absent is offered');
});
