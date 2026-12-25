'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const { pickFolders } = require('../lib/browser');
const { main } = require('../lib/cli');
const { TOOL_DIR } = require('../lib/compose');
const { Cancelled, form, select } = require('../lib/ui');
const { cleanup, fakeTTY, makeTree, press, strip } = require('./helpers');

// These tests drive real key handlers: one wrong key would leave a menu
// waiting forever, so each test has a time limit.
const it = (name, fn) => test(name, { timeout: 30000 }, fn);

const items = [
  { value: 'a', label: 'Alpha', detail: 'first' },
  { value: 'b', label: 'Beta', detail: 'second' },
  { value: 'c', label: 'Gamma', detail: 'third' },
];

it('select: arrows move, Enter picks, Esc backs out, Ctrl-C cancels', async () => {
  let term = fakeTTY();
  let p = select(term.io, { title: ' Pick', items });
  await press(term, 'down', 'down', 'enter');
  assert.equal(await p, 'c');

  term = fakeTTY();
  p = select(term.io, { title: ' Pick', items });
  await press(term, 'up', 'enter'); // wraps around to the last item
  assert.equal(await p, 'c');

  term = fakeTTY();
  p = select(term.io, { title: ' Pick', items });
  await press(term, 'escape');
  assert.equal(await p, null);

  term = fakeTTY();
  p = select(term.io, { title: ' Pick', items });
  const cancelled = assert.rejects(p, Cancelled);
  await press(term, 'ctrl-c');
  await cancelled;
  assert.equal(term.input.rawMode, false, 'raw mode is always restored');
  assert.ok(term.text.endsWith('\x1b[?25h'), 'the cursor is shown again');
});

it('select redraws in place instead of scrolling', async () => {
  const term = fakeTTY();
  const p = select(term.io, { title: ' Which one?', items });
  await press(term);
  assert.match(term.frame(), /Which one\?/);
  assert.match(term.frame(), /> Alpha/);
  assert.doesNotMatch(term.frame(), /> Beta/);
  await press(term, 'down');
  assert.match(term.frame(), /> Beta/);
  assert.doesNotMatch(term.frame(), /> Alpha/, 'exactly one cursor row');
  await press(term, 'enter');
  await p;
  assert.equal(term.frames().filter((f) => strip(f).trim()).length, 2, 'two draws for two states');
});

it('select never writes past the terminal width', async () => {
  const term = fakeTTY({ columns: 24 });
  const p = select(term.io, { title: ' A title that is far too long for this tiny terminal', items });
  await press(term);
  for (const line of strip(term.frame()).split('\n')) assert.ok([...line].length <= 24, JSON.stringify(line));
  await press(term, 'enter');
  await p;
});

const formRows = [
  { type: 'choice', key: 'net', label: 'Network', value: 'full', options: [{ value: 'full', label: 'Full' }, { value: 'off', label: 'Off' }] },
  { type: 'toggle', key: 'keep', label: 'Keep', value: true, trueLabel: 'yes', falseLabel: 'no' },
  { type: 'text', key: 'args', label: 'Args', value: '', placeholder: 'none' },
  { type: 'submit', action: 'start', label: 'Start' },
  { type: 'submit', action: 'other', label: 'Other' },
];

it('form: choices cycle, toggles flip, text is edited, actions fire', async () => {
  const term = fakeTTY();
  const p = form(term.io, { title: ' Settings', rows: formRows });
  await press(term);
  assert.match(term.frame(), /Network\s+< Full >/);
  await press(term, 'right', 'down', 'space', 'down', 'enter');
  assert.match(term.frame(), /Args\s+\[_\]/, 'Enter opens the text row for editing');
  await press(term, '--model', 'backspace', 'space', 'x', 'enter');
  assert.match(term.frame(), /Args\s+\[--mode x\]/);
  await press(term, 'down', 'enter');
  const res = await p;
  assert.equal(res.action, 'start');
  assert.equal(res.values.net, 'off');
  assert.equal(res.values.keep, false);
  assert.equal(res.values.args, '--mode x', 'backspace removed exactly one character');
  assert.equal(term.input.rawMode, false);
});

it('form: ← cycles back, Esc cancels, validation blocks Start', async () => {
  let term = fakeTTY();
  let p = form(term.io, { rows: formRows });
  await press(term, 'left');
  assert.match(term.frame(), /< Off >/);
  await press(term, 'escape');
  assert.equal((await p).action, 'cancel');

  term = fakeTTY();
  p = form(term.io, { rows: formRows, validate: () => 'Pick a folder first' });
  await press(term, 'down', 'down', 'down', 'enter');
  assert.match(term.frame(), /Pick a folder first/, 'the validation message is shown');
  await press(term, 'escape');
  assert.equal((await p).action, 'cancel');
});

async function browser(term, ctx) {
  return pickFolders(term.io, { start: ctx.root, jumps: [{ label: 'start', path: ctx.root }], initial: [], allowProtected: false, toolDir: TOOL_DIR, ...ctx });
}

// Rows in makeTree()'s root:  "../", ".ssh", "alpha", "beta", "gamma", "[ Done ]"
it('folder browser: mark several folders, switch rw/ro, refuse a credentials folder', async () => {
  const t = makeTree();
  try {
    const term = fakeTTY();
    const p = browser(term, { root: t.root });
    await press(term);
    assert.match(term.frame(), /> \.\.\//);
    assert.match(term.frame(), /Marked \(none\)/, 'nothing is exposed until it is marked');

    await press(term, 'down');
    assert.match(term.frame(), /> \.ssh/, 'dot-folders are listed');
    await press(term, 'space');
    assert.match(term.frame(), /Refused: "\.ssh" looks like a credentials folder/, 'a credentials folder is never mounted by default');
    assert.match(term.frame(), /Marked \(none\)/);

    await press(term, 'down', 'space'); // alpha
    assert.match(term.frame(), /Marked \(1\)/);
    assert.match(term.frame(), /\* rw/, 'alpha is writable and is the start folder');

    await press(term, 'down', 'down', 'space'); // gamma, writable
    assert.match(term.frame(), /Marked \(2\)/);
    await press(term, 'm');
    assert.match(term.frame(), /gamma is now read-only/, 'm switches the marked folder under the cursor');
    assert.match(term.frame(), /\bro\b/);

    await press(term, 'escape');
    assert.deepEqual(
      (await p).map((m) => [path.basename(m.host), m.ro]),
      [
        ['alpha', false],
        ['gamma', true],
      ],
    );
  } finally {
    cleanup(t.root);
  }
});

it('folder browser: a folder inside a marked one is reported as skipped', async () => {
  const t = makeTree();
  try {
    const term = fakeTTY();
    const p = browser(term, { root: t.root });
    await press(term, 'down', 'down', 'space'); // mark alpha
    await press(term, 'enter', 'down', 'space'); // open alpha, mark "sub"
    assert.match(term.frame(), /Skipped: sub \(inside alpha \(rw\)\)/);
    await press(term, 'escape');
    assert.deepEqual((await p).map((m) => path.basename(m.host)), ['alpha']);
  } finally {
    cleanup(t.root);
  }
});

it('folder browser: Done with nothing marked uses the folder being viewed', async () => {
  const t = makeTree();
  try {
    const term = fakeTTY();
    const p = browser(term, { root: t.gamma }); // empty folder: rows are "../" and "[ Done ]"
    await press(term, 'down', 'enter');
    assert.deepEqual((await p).map((m) => m.host), [t.gamma]);
  } finally {
    cleanup(t.root);
  }
});

it('folder browser: typed paths navigate; Ctrl-C cancels', async () => {
  const t = makeTree();
  try {
    const term = fakeTTY({ columns: 160 });
    const p = browser(term, { root: t.root });
    await press(term, 't', t.beta, 'enter');
    assert.ok(term.frame().includes(t.beta), 'now viewing the typed folder');
    await press(term, '.', 'escape'); // mark the folder itself, done
    assert.deepEqual((await p).map((m) => m.host), [t.beta]);

    const again = fakeTTY({ columns: 160 });
    const q = browser(again, { root: t.root });
    const cancelled = assert.rejects(q, Cancelled);
    await press(again, 'ctrl-c');
    await cancelled;
    assert.equal(again.input.rawMode, false);
  } finally {
    cleanup(t.root);
  }
});

it('settings: secret files are hidden by default and can be reviewed one by one', async () => {
  const t = makeTree();
  fs.writeFileSync(path.join(t.alpha, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(t.alpha, '.env.example'), 'A=1');
  const cwd = process.cwd();
  process.chdir(t.root);
  try {
    const term = fakeTTY({ columns: 160 });
    const done = main(['--dry-run', '--net', 'off'], { io: term.io });
    await press(term);
    await press(term, 'enter'); // Claude Code
    await press(term, 'down', 'down', 'space', 'escape'); // mark alpha (after "../" and ".ssh"), done

    await press(term);
    assert.match(term.frame(), /Hide secret files\s+\[x\] yes — 1 hidden/, 'on by default; the template is not counted');
    assert.match(term.frame(), /Review hidden files \(1\)/);
    await press(term, 'down', 'down', 'down', 'enter'); // open the review
    assert.match(term.frame(), /Hidden files/);
    assert.match(term.frame(), /alpha\/\.env\s+\[x\] hidden/, 'each found file is listed with its state');
    await press(term, 'space', 'down', 'enter'); // make it visible, back to the settings

    await press(term);
    assert.match(term.frame(), /Hide secret files\s+\[x\] yes — 0 hidden/, 'the settings reflect the review');
    await press(term, 'down', 'down', 'down', 'down', 'down', 'down', 'enter'); // Start Claude Code
    assert.equal(await done, 0);
    const out = strip(term.text);
    assert.match(out, /Hidden\s+none — 1 secret-looking file is readable/);
    assert.match(out, /Readable\s+\.env — kept visible on purpose/, 'the plan says which secret stays readable');
    assert.match(out, /shows\s+\.env/, '…and where');
    assert.doesNotMatch(out, /masks\/empty/, 'no cover is generated for a file made visible');
  } finally {
    process.chdir(cwd);
    cleanup(t.root);
  }
});

it('settings: a file kept with --keep starts visible in the review and can be hidden again', async () => {
  const t = makeTree();
  fs.writeFileSync(path.join(t.alpha, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(t.alpha, '.env.production'), 'SECRET=2');
  const cwd = process.cwd();
  process.chdir(t.root);
  try {
    const term = fakeTTY({ columns: 160 });
    const done = main(['--dry-run', '--net', 'off', '--keep', '.env'], { io: term.io });
    await press(term);
    await press(term, 'enter'); // Claude Code
    await press(term, 'down', 'down', 'space', 'escape'); // mark alpha, done

    await press(term);
    assert.match(term.frame(), /Hide secret files\s+\[x\] yes — 1 hidden/, 'only .env.production matches a hiding rule');
    assert.match(term.frame(), /Review hidden files \(2\)/, 'the kept file is still listed');
    await press(term, 'down', 'down', 'down', 'enter'); // open the review
    assert.match(term.frame(), /alpha\/\.env\s+\[ \] visible/, 'kept on the command line: starts visible');
    assert.match(term.frame(), /alpha\/\.env\.production\s+\[x\] hidden/);
    await press(term, 'space', 'down', 'down', 'enter'); // hide .env again, past .env.production, back to the settings

    await press(term);
    assert.match(term.frame(), /Hide secret files\s+\[x\] yes — 2 hidden/);
    await press(term, 'down', 'down', 'down', 'down', 'down', 'down', 'enter'); // Start Claude Code
    assert.equal(await done, 0);
    const out = strip(term.text);
    assert.match(out, /Hidden\s+2 files, e\.g\. \.env, \.env\.production/);
    assert.match(out, /target: "\/workspace\/alpha\/\.env"\n\s+read_only: true/, 'the review wins over --keep');
    assert.doesNotMatch(out, /Readable/, 'nothing stays readable');
  } finally {
    process.chdir(cwd);
    cleanup(t.root);
  }
});

it('backing out of any menu cancels cleanly (exit 130), it never crashes', async () => {
  const t = makeTree();
  const cwd = process.cwd();
  process.chdir(t.root);
  try {
    // Keys that lead to the menu, then the key that backs out of it.
    const runs = [
      { name: 'the agent picker', lead: [], out: ['escape'] },
      // In the folder browser Esc means "use this folder", so Ctrl-C is what cancels.
      { name: 'the folder browser', lead: ['enter'], out: ['ctrl-c'] },
      { name: 'the settings', lead: ['enter', 'down', 'down', 'space', 'escape'], out: ['escape'] }, // mark alpha, leave the browser
      { name: 'the review of hidden files', lead: ['enter', 'down', 'down', 'space', 'escape', 'down', 'down', 'down', 'enter'], out: ['escape', 'escape'] }, // …and back out of both
    ];
    for (const { name, lead, out } of runs) {
      const term = fakeTTY({ columns: 160 });
      const done = main(['--dry-run'], { io: term.io });
      await press(term);
      await press(term, ...lead);
      await press(term, ...out);
      const text = strip(term.frames().join('\n'));
      assert.equal(await done, 130, `backing out of ${name}`);
      assert.match(text, /Cancelled\./, `backing out of ${name}`);
      assert.doesNotMatch(text, /Unexpected error|is not defined/, `backing out of ${name}`);
      assert.equal(term.input.rawMode, false, 'raw mode is restored');
    }
  } finally {
    process.chdir(cwd);
    cleanup(t.root);
  }
});

it('the whole interactive flow: agent → folders → settings → session (--dry-run)', async () => {
  const t = makeTree();
  const cwd = process.cwd();
  process.chdir(t.root);
  try {
    const term = fakeTTY({ columns: 160 });
    const done = main(['--dry-run'], { io: term.io });

    await press(term);
    assert.match(term.frame(), /Which agent should run in the sandbox\?/);
    await press(term, 'down', 'enter'); // Kimi Code
    await press(term);
    assert.match(term.frame(), /Select folders/, 'the browser starts in the current folder');
    await press(term, 'down', 'down', 'space'); // alpha (after "../" and ".ssh")
    assert.match(term.frame(), /Marked \(1\)/);
    await press(term, 'escape');

    await press(term);
    assert.match(term.frame(), /Review, then start/);
    assert.match(term.frame(), /rw\s+.*alpha/, 'every mount is listed before the agent starts');
    await press(term, 'right', 'down', 'right', 'down', 'space', 'down', 'enter'); // network→allowlist, resources→heavy, home→temporary, edit args
    await press(term, '--continue', 'enter', 'down', 'enter'); // commit args, then "Start Kimi Code"

    assert.equal(await done, 0);
    const out = strip(term.text);
    assert.match(out, /Agent\s+Kimi Code\s+\+\s+--continue/);
    assert.match(out, /Network\s+Allowlist only/);
    assert.match(out, /Limits\s+8 CPUs · 8 GB RAM/);
    assert.match(out, /Home\s+temporary/);
    assert.match(out, /Starts in \/workspace\/alpha/);
    assert.match(out, /run --rm -- kimi kimi --continue/, 'service name, then the kimi command and its arguments');
    assert.match(out, /network_mode: !reset null/);
    assert.match(out, /- sandbox/);
    assert.match(out, /mem_limit: 8g/);
    assert.match(out, /target: "\/home\/agent"/, 'a temporary home replaces the named volume');
    assert.equal(term.input.rawMode, false);
  } finally {
    process.chdir(cwd);
    cleanup(t.root);
  }
});
