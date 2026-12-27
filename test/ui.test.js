'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const { pickFolders } = require('../lib/browser');
const { main } = require('../lib/cli');
const { STATE_DIR } = require('../lib/compose');
const { TOOL_DIR } = require('../lib/compose');
const { DEFAULT_PATTERNS, compileRule, compileRules, classify } = require('../lib/masks');
const { Cancelled, KeyDecoder, askText, form, hintLines, keyId, select } = require('../lib/ui');
const { cleanup, fakeTTY, makeTree, press, scanned, strip } = require('./helpers');

// These tests drive real key handlers: one wrong key would leave a menu
// waiting forever, so each test has a time limit.
const it = (name, fn) => test(name, { timeout: 30000 }, fn);

const items = [
  { value: 'a', label: 'Alpha', detail: 'first' },
  { value: 'b', label: 'Beta', detail: 'second' },
  { value: 'c', label: 'Gamma', detail: 'third' },
];

it('select: arrows move, Enter picks, a number picks directly, Esc backs out, Ctrl-C cancels', async () => {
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
  await press(term);
  assert.match(strip(term.frame()), /^\s*2 Beta\s+second$/m, 'each row shows the number that picks it');
  await press(term, '3');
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

it('select: a status note ends the row, and a change in the background redraws the screen', async () => {
  const term = fakeTTY();
  let ready = false;
  const p = select(term.io, {
    title: ' Who?',
    items: [{ value: 'x', label: 'One', detail: 'd', get status() {
      return ready ? { text: 'login kept', codes: '32' } : { text: 'no login yet', codes: '33' };
    } }],
  });
  await press(term);
  assert.match(strip(term.frame()), /One\s+d\s+no login yet/);
  ready = true;
  term.io.wake(); // what chooseAgent() does once Docker has answered
  await press(term);
  assert.match(strip(term.frame()), /login kept/);
  await press(term, 'enter');
  assert.equal(await p, 'x');
});

it('select: the status notes stand in one column, whatever the length of the details', async () => {
  const term = fakeTTY();
  const p = select(term.io, {
    items: [
      { value: 'a', label: 'Alpha', detail: 'claude · @anthropic-ai/claude-code', status: { text: 'login kept', codes: '32' } },
      { value: 'b', label: 'Beta', detail: 'pi · @earendil-works/pi-coding-agent', status: { text: 'no login yet', codes: '33' } },
      { value: 'c', label: 'Gamma', detail: 'opencode · opencode-ai' }, // no status (yet): nothing to line up with
    ],
  });
  await press(term);
  const lines = strip(term.frame()).split('\n');
  const column = (word) => lines.find((line) => line.includes(word)).indexOf(word);
  assert.equal(column('login kept'), column('no login yet'));
  assert.ok(lines.some((line) => line.endsWith('opencode · opencode-ai')), 'a row without a status gets no trailing padding');
  await press(term, 'enter');
  assert.equal(await p, 'a');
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

it('key hints wrap instead of being cut off', () => {
  const parts = ['↑/↓ move', 'Enter open', 'Space mark', 'Esc back'];
  assert.deepEqual(hintLines(parts, 80), ['↑/↓ move · Enter open · Space mark · Esc back']);
  const wrapped = hintLines(parts, 26);
  assert.ok(wrapped.length > 1);
  for (const line of wrapped) assert.ok(line.length <= 26, line);
  assert.equal(wrapped.join(' · '), parts.join(' · '), 'nothing is lost');
});

const formRows = [
  { type: 'choice', key: 'net', label: 'Network', value: 'full', options: [{ value: 'full', label: 'Full' }, { value: 'off', label: 'Off' }] },
  { type: 'heading', text: 'Agent' },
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
  assert.match(strip(term.frame()), /^\s*Agent$/m, 'a heading is its own line');
  assert.match(strip(term.frame()), /\[ Start \]/, 'actions are buttons');
  await press(term, 'right', 'down', 'space', 'down', 'enter'); // the heading is skipped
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

it('form: ← cycles back, Esc goes back without validating, validation blocks the buttons', async () => {
  let term = fakeTTY();
  let p = form(term.io, { rows: formRows });
  await press(term, 'left');
  assert.match(term.frame(), /< Off >/);
  await press(term, 'escape');
  assert.deepEqual(await p, { values: { net: 'off', keep: true, args: '' }, action: 'back' }, 'Esc is "back", not "cancel"');

  term = fakeTTY();
  p = form(term.io, { rows: formRows, validate: () => 'Pick a folder first' });
  await press(term, 'down', 'down', 'down', 'enter');
  assert.match(term.frame(), /Pick a folder first/, 'the validation message is shown');
  await press(term, 'escape');
  assert.equal((await p).action, 'back', 'and it does not stop the user from going back');
});

it('a notice is shown when the form opens, until something is changed', async () => {
  const term = fakeTTY();
  const p = form(term.io, { rows: formRows, notice: 'Saved as your defaults.' });
  await press(term);
  assert.match(term.frame(), /Saved as your defaults\./);
  await press(term, 'escape');
  await p;
});

it('askText: typing, validation, Esc', async () => {
  let term = fakeTTY();
  let p = askText(term.io, { title: ' The pattern', label: 'Pattern', placeholder: '*.kdbx', validate: (s) => (s === 'bad' ? 'Not valid' : null) });
  await press(term);
  assert.match(term.frame(), /e\.g\. \*\.kdbx/, 'the example is shown while nothing is typed');
  await press(term, 'badx', 'backspace', 'enter'); // "bad"
  assert.match(term.frame(), /Not valid/);
  assert.match(term.frame(), /\[bad_\]/, 'the text is kept so it can be corrected');
  await press(term, 'backspace', 'x', 'enter'); // "bax"
  assert.equal(await p, 'bax');

  term = fakeTTY();
  p = askText(term.io, { label: 'Pattern', value: 'kept' });
  await press(term, 'escape');
  assert.equal(await p, null);
});

async function browser(term, ctx) {
  return pickFolders(term.io, { start: ctx.root, jumps: [{ label: 'start', path: ctx.root }], initial: [], allowProtected: false, toolDir: TOOL_DIR, ...ctx });
}

// Rows in makeTree()'s root:  "../", ".ssh", "alpha", "beta", "gamma", "[ Done ]"
const DONE_FROM_ALPHA = ['down', 'down', 'down', 'enter'];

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

    await press(term, 'down', 'enter'); // "[ Done ]"
    const result = await p;
    assert.equal(result.action, 'done');
    assert.deepEqual(
      result.mounts.map((m) => [path.basename(m.host), m.ro]),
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
    await press(term, 'down', 'enter'); // "[ Done ]"
    assert.deepEqual((await p).mounts.map((m) => path.basename(m.host)), ['alpha']);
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
    assert.deepEqual((await p).mounts.map((m) => m.host), [t.gamma]);
  } finally {
    cleanup(t.root);
  }
});

it('folder browser: Esc goes back one step and keeps the marks; it never mounts anything by itself', async () => {
  const t = makeTree();
  try {
    const term = fakeTTY();
    const p = browser(term, { root: t.root });
    await press(term, 'escape');
    assert.deepEqual(await p, { action: 'back', mounts: [] }, 'with nothing marked, nothing is chosen');

    const again = fakeTTY();
    const q = browser(again, { root: t.root });
    await press(again, 'down', 'down', 'space'); // mark alpha
    await press(again, 'escape');
    const back = await q;
    assert.equal(back.action, 'back');
    assert.deepEqual(back.mounts.map((m) => path.basename(m.host)), ['alpha'], 'the marks come along for the return');

    // And the marks are there again when the browser is reopened with them.
    const third = fakeTTY();
    const r = browser(third, { root: t.root, initial: back.mounts });
    await press(third);
    assert.match(third.frame(), /Marked \(1\)/);
    await press(third, 'escape');
    await r;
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
    await press(term, '.', 'down', 'down', 'enter'); // mark the folder itself, then "[ Done ]"
    assert.deepEqual((await p).mounts.map((m) => m.host), [t.beta]);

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

it('folder browser: the key legend fits, and a long list says how much is hidden', async () => {
  const t = makeTree();
  try {
    for (let i = 0; i < 12; i++) fs.mkdirSync(path.join(t.gamma, `folder-${String(i).padStart(2, '0')}`));
    const term = fakeTTY({ columns: 100, rows: 14 }); // room for one list row
    const p = browser(term, { root: t.gamma });
    await press(term);
    const lines = strip(term.frame()).split('\n');
    for (const line of lines) assert.ok([...line].length <= 100, JSON.stringify(line));
    assert.match(term.frame(), /… 12 more/, 'below the window');
    assert.doesNotMatch(term.frame(), /… \d+ more[\s\S]*… \d+ more/, 'nothing above while at the top');
    await press(term, 'down', 'down', 'down', 'down', 'down');
    assert.match(term.frame(), /… \d+ more[\s\S]*… \d+ more/, 'both sides once scrolled');
    const legend = lines.filter((l) => /Esc back|Ctrl-C quit/.test(l)).join(' ');
    assert.match(legend, /Esc back/);
    assert.match(legend, /Ctrl-C quit/, 'the end of the legend is no longer lost');
    await press(term, 'escape');
    await p;
  } finally {
    cleanup(t.root);
  }
});

it('folder browser: the secret-looking files are counted as soon as a folder is marked', async () => {
  const t = makeTree();
  try {
    fs.writeFileSync(path.join(t.alpha, '.env'), 'SECRET=1');
    fs.writeFileSync(path.join(t.alpha, 'notes.txt'), 'x');
    const { discoverSecrets } = require('../lib/masks');
    const term = fakeTTY({ columns: 160 });
    const p = browser(term, {
      root: t.root,
      rescan: async (mounts) => discoverSecrets(mounts, compileRules(DEFAULT_PATTERNS)),
    });
    await press(term, 'down', 'down', 'space'); // mark alpha
    await new Promise((r) => setTimeout(r, 250)); // the scan runs in the background
    await press(term);
    assert.match(term.frame(), /1 secret-looking file will be hidden/);
    assert.match(term.frame(), /Marked \(1\)/);
    await press(term, ...DONE_FROM_ALPHA);
    assert.deepEqual((await p).mounts.map((m) => path.basename(m.host)), ['alpha']);
  } finally {
    cleanup(t.root);
  }
});

it('folder browser: b bookmarks the folder being viewed', async () => {
  const t = makeTree();
  try {
    let bookmarks = [];
    const term = fakeTTY({ columns: 160 });
    const p = browser(term, {
      root: t.root,
      recents: [],
      toggleBookmark: (dir) => {
        bookmarks = [dir];
        return { bookmarks, message: `Bookmarked ${dir}.` };
      },
    });
    await press(term, 'b');
    assert.match(term.frame(), /Bookmarked /);
    assert.ok(term.frame().includes(path.basename(t.root)), 'it is in the jump row from now on');
    await press(term, 'escape');
    await p;
  } finally {
    cleanup(t.root);
  }
});

// ------------------------------------------------------ keys never hang up --

it('keys: a sequence, Esc followed by a key, and two quick Esc presses are told apart', async () => {
  const seen = [];
  const d = new KeyDecoder((key) => seen.push(keyId(key)));
  const settle = () => new Promise((r) => setTimeout(r, 150)); // past the Esc repeat window
  d.write('\x1b[B\x1bOP\r\x7f \t\x03');
  assert.deepEqual(seen, ['down', 'f1', 'enter', 'backspace', 'space', 'tab', 'abort'], 'sequences and control keys');
  await settle();
  d.write('\x1b'); // a lone Esc: no sequence follows, so it is a key of its own
  await settle();
  assert.deepEqual(seen.slice(7), ['escape']);
  d.write('\x1b'); // …and a key right after it (what Alt-x looks like on paper) is a second press
  await new Promise((r) => setTimeout(r, 20));
  d.write('x');
  assert.deepEqual(seen.slice(8), ['escape', 'x']);
  await settle();
  d.write('\x1b[1;3B'); // Alt-Down as terminals send it: Esc, then Down
  assert.deepEqual(seen.slice(10), ['escape', 'down']);
  await settle();
  d.write('\x1b\x1b[B'); // two quick Esc presses, then Down: back once (never twice by accident), then move
  assert.deepEqual(seen.slice(12), ['escape', 'down']);
});

it('a flow of screens takes the keyboard once; Ctrl-C between two screens still ends it, other keys are dropped', async () => {
  const term = fakeTTY();
  let toggles = 0;
  const set = term.input.setRawMode;
  term.input.setRawMode = (flag) => {
    toggles += 1;
    return set(flag);
  };
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  let secondDone = false;
  const run = term.io.withRaw(async () => {
    await select(term.io, { title: ' One', items });
    await gate; // no screen is open here
    const second = await select(term.io, { title: ' Two', items });
    secondDone = true;
    return second;
  });
  await press(term, 'enter'); // done with the first screen
  term.input.write('\r'); // typed between the screens: for nobody
  term.input.write('\x03'); // Ctrl-C between the screens: for the whole run
  release();
  await assert.rejects(run, Cancelled);
  assert.equal(secondDone, false, 'the Enter typed between the screens did not press anything');
  assert.equal(toggles, 2, 'raw mode is switched on once and off once for the whole flow');
  assert.equal(term.input.rawMode, false);
});

it('Backspace goes back like Esc, except in the first screen, and deletes a character while typing', async () => {
  let term = fakeTTY();
  let p = select(term.io, { title: ' Pick', items });
  await press(term, 'backspace');
  assert.equal(await p, null, 'a list');

  term = fakeTTY();
  p = select(term.io, { title: ' Agent', items, backspace: false }); // the first screen: Backspace would end the run by accident
  await press(term, 'backspace');
  await press(term, 'enter');
  assert.equal(await p, 'a', 'the first screen ignores it');

  term = fakeTTY();
  p = form(term.io, { rows: formRows });
  await press(term, 'down', 'down', 'enter'); // edit the text row
  await press(term, 'ab', 'backspace'); // deletes the "b", does not leave
  assert.match(term.frame(), /Args\s+\[a_\]/);
  await press(term, 'enter'); // done typing
  await press(term, 'backspace'); // not typing: back
  assert.equal((await p).action, 'back');
});

it('in a short window, the focused row and the key hints stay in view', async () => {
  const term = fakeTTY({ columns: 100, rows: 10 });
  const many = Array.from({ length: 40 }, (_, i) => ({ value: i, label: `Item ${i + 1}`, detail: 'detail' }));
  const p = select(term.io, { title: ' Pick', items: many, startIndex: 35 });
  await press(term);
  assert.match(term.frame(), /> Item 36/, 'the focused row is in view');
  assert.match(term.frame(), /Enter select/, 'the hints are in view');
  assert.match(term.frame(), /more/, 'and it says that the list continues');
  assert.ok(strip(term.frame()).split('\n').length <= 10, 'nothing is written below the last row');
  await press(term, 'up', 'up', 'enter');
  assert.equal(await p, 33);
});

it('folder browser: a folder that takes its time shows "reading…" and the keys keep working', async () => {
  const t = makeTree();
  const fsp = fs.promises;
  const real = fsp.readdir;
  fsp.readdir = (...args) => new Promise((resolve, reject) => setTimeout(() => real(...args).then(resolve, reject), 120));
  try {
    const term = fakeTTY({ columns: 160 });
    const p = browser(term, { root: t.root });
    await press(term);
    assert.match(term.frame(), /reading…/, 'said at once, instead of a frozen screen');
    await new Promise((r) => setTimeout(r, 200));
    assert.match(term.frame(), /> \.\.\//);
    assert.match(term.frame(), /\.ssh/, 'the listing is there once it is in');

    // Into a folder and straight back out, before the first listing arrives:
    // the older listing is dropped, the folder shown is the one navigated to last.
    await press(term, 'down', 'down', 'down', 'enter', 'backspace');
    await new Promise((r) => setTimeout(r, 400));
    assert.match(term.frame(), /\.ssh/, 'back in the starting folder, not inside the one entered');
    assert.match(term.frame(), /^ > beta/m, 'and on the folder just left');
    await press(term, 'escape');
    assert.equal((await p).action, 'back');
  } finally {
    fsp.readdir = real;
    cleanup(t.root);
  }
});

// ------------------------------------------------------------ whole flows --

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
    await press(term, 'down', 'down', 'space', ...DONE_FROM_ALPHA); // mark alpha, done
    await scanned(term); // the folders are read in the background

    await press(term);
    assert.match(term.frame(), /Hide secret files\s+\[x\] yes — 1 hidden/, 'on by default; the template is not counted');
    assert.match(term.frame(), /Review hidden files \(1\)/);
    assert.match(strip(term.frame()), /^\s*Secret files$/m, 'the rows are grouped');
    await press(term, 'down', 'down', 'down', 'enter'); // open the review
    assert.match(term.frame(), /Hidden files/);
    assert.match(term.frame(), /alpha\/\.env\s+\[x\] hidden/, 'each found file is listed with its state');
    await press(term, 'space', 'down', 'down', 'enter'); // make it visible, past "Add a rule", back to the settings

    await press(term);
    assert.match(term.frame(), /Hide secret files\s+\[x\] yes — 0 hidden/, 'the settings reflect the review');
    await press(term, 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'enter'); // Start Claude Code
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
    await press(term, 'down', 'down', 'space', ...DONE_FROM_ALPHA);
    await scanned(term);

    await press(term);
    assert.match(term.frame(), /Hide secret files\s+\[x\] yes — 1 hidden/, 'only .env.production matches a hiding rule');
    assert.match(term.frame(), /Review hidden files \(2\)/, 'the kept file is still listed');
    await press(term, 'down', 'down', 'down', 'enter'); // open the review
    assert.match(term.frame(), /alpha\/\.env\s+\[ \] visible/, 'kept on the command line: starts visible');
    assert.match(term.frame(), /alpha\/\.env\.production\s+\[x\] hidden/);
    await press(term, 'space', 'down', 'down', 'down', 'enter'); // hide .env again, past .env.production and "Add a rule", back to the settings

    await press(term);
    assert.match(term.frame(), /Hide secret files\s+\[x\] yes — 2 hidden/);
    await press(term, 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'enter'); // Start Claude Code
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

it('Esc goes back one step on every screen, keeps what was chosen, and quits from the first screen', async () => {
  const t = makeTree();
  fs.writeFileSync(path.join(t.alpha, '.env'), 'S=1');
  const cwd = process.cwd();
  process.chdir(t.root);
  try {
    const term = fakeTTY({ columns: 160 });
    const done = main(['--dry-run'], { io: term.io });

    // Settings → folders (still marked) → agent picker → gone.
    await press(term);
    await press(term, '2'); // the number picks Kimi Code directly
    await press(term, 'down', 'down', 'space', ...DONE_FROM_ALPHA);
    await scanned(term);
    await press(term, 'escape');
    assert.match(term.frame(), /Select folders/);
    assert.match(term.frame(), /Marked \(1\)/, 'the marks are still there');
    await press(term, ...DONE_FROM_ALPHA); // the cursor starts on the marked folder
    await scanned(term);
    await press(term, 'down', 'down', 'down', 'enter'); // open the review of hidden files
    await press(term, 'escape');
    assert.match(term.frame(), /Review, then start/);
    await press(term, 'escape', 'escape');
    assert.match(term.frame(), /Which agent should run in the sandbox\?/, 'back on the first screen');
    await press(term, 'escape');
    assert.equal(await done, 130);
    assert.equal(term.input.rawMode, false);
  } finally {
    process.chdir(cwd);
    cleanup(t.root);
  }
});

it('backing out of any menu with Ctrl-C cancels cleanly (exit 130), it never crashes', async () => {
  const t = makeTree();
  fs.writeFileSync(path.join(t.alpha, '.env'), 'S=1');
  const cwd = process.cwd();
  process.chdir(t.root);
  try {
    // Keys that lead to the menu, then the key that leaves it.
    const runs = [
      { name: 'the agent picker', lead: async () => {}, out: ['escape'] },
      { name: 'the folder browser', lead: (term) => press(term, 'enter'), out: ['ctrl-c'] },
      { name: 'the settings', lead: (term) => press(term, 'enter', 'down', 'down', 'space', ...DONE_FROM_ALPHA), out: ['ctrl-c'] }, // mark alpha, leave the browser
      {
        name: 'the review of hidden files',
        lead: async (term) => {
          await press(term, 'enter', 'down', 'down', 'space', ...DONE_FROM_ALPHA);
          await scanned(term); // the row of the review is there once the folders are read
          await press(term, 'down', 'down', 'down', 'enter');
        },
        out: ['ctrl-c'],
      },
    ];
    for (const { name, lead, out } of runs) {
      const term = fakeTTY({ columns: 160 });
      const done = main(['--dry-run'], { io: term.io });
      await press(term);
      await lead(term);
      await press(term, ...out);
      const text = strip(term.frames().join('\n'));
      assert.equal(await done, 130, `leaving ${name}`);
      assert.match(text, /Cancelled\./, `leaving ${name}`);
      assert.doesNotMatch(text, /Unexpected error|is not defined/, `leaving ${name}`);
      assert.equal(term.input.rawMode, false, 'raw mode is restored');
    }
  } finally {
    process.chdir(cwd);
    cleanup(t.root);
  }
});

it('the first screen offers the last run as it was; Enter on the settings is all it takes to repeat it', async () => {
  const t = makeTree();
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const lastRun = path.join(STATE_DIR, 'last-run.json');
  fs.writeFileSync(
    lastRun,
    JSON.stringify({
      agent: 'kimi',
      mode: 'run',
      network: 'allowlist',
      resources: { id: 'heavy' },
      ephemeralHome: true,
      agentArgs: ['--yolo'],
      primary: null,
      mounts: [
        { host: t.alpha, ro: false },
        { host: t.gamma, ro: true },
      ],
      hide: true,
      unhidden: [],
      enforced: [],
    }),
  );
  const cwd = process.cwd();
  process.chdir(t.root);
  try {
    const term = fakeTTY({ columns: 160 });
    const done = main(['--dry-run'], { io: term.io });
    await press(term);
    assert.match(term.frame(), /> Same as last time\s+Kimi Code/, 'first row, selected');
    await press(term, 'enter');
    await scanned(term);
    await press(term);
    assert.match(term.frame(), /Review, then start/, 'no folder browser: the folders come from the last run');
    assert.doesNotMatch(term.frame(), /Select folders/);
    await press(term, 'escape');
    assert.match(term.frame(), /Marked \(2\)/, 'going back shows the two folders, still marked');
    await press(term, ...DONE_FROM_ALPHA); // the cursor starts on alpha, the first marked folder
    await scanned(term);
    await press(term, 'down', 'down', 'down', 'down', 'down', 'enter'); // Start Kimi Code
    assert.equal(await done, 0);
    const out = strip(term.text);
    assert.match(out, /Agent\s+Kimi Code\s+\+\s+--yolo/);
    assert.match(out, /Network\s+Allowlist only/);
    assert.match(out, /Limits\s+8 CPUs · 8 GB RAM/);
    assert.match(out, /Home\s+temporary/);
    assert.match(out, /Starts in \/workspace\/alpha/);
    assert.match(out, /\/workspace\/gamma/, 'the read-only folder of the last run too');
  } finally {
    process.chdir(cwd);
    fs.rmSync(lastRun, { force: true });
    cleanup(t.root);
  }
});

it('Hide rules: write a rule in the menu, see what it does, use it for this run', async () => {
  const t = makeTree();
  fs.writeFileSync(path.join(t.alpha, 'db.backup'), 'dump');
  fs.writeFileSync(path.join(t.alpha, 'keep.backup.log'), 'log');
  const cwd = process.cwd();
  process.chdir(t.root);
  try {
    const term = fakeTTY({ columns: 160 });
    const done = main(['--dry-run', '--net', 'off'], { io: term.io });
    await press(term);
    await press(term, 'enter'); // Claude Code
    await press(term, 'down', 'down', 'space', ...DONE_FROM_ALPHA);
    await scanned(term);
    await press(term, 'down', 'down', 'enter'); // "Hide rules" (Network, Resources, then the rules button)
    await press(term);
    const empty = strip(term.frame());
    assert.match(empty, /Hide rules/);
    assert.match(empty, /For this run only\s*\n\s*none/, 'nothing but the built-in list so far');

    await press(term, 'enter'); // Add a rule
    await press(term, 'enter'); // Hide files
    await press(term, 'enter'); // By name, at any depth
    await press(term, '*.backup', 'enter');
    await press(term);
    assert.match(term.frame(), /Would hide 1 file:/);
    assert.match(term.frame(), /db\.backup/, 'the file the rule would hide');
    assert.doesNotMatch(term.frame(), /keep\.backup\.log/, 'and only that one');
    await press(term, 'enter'); // Use it for this run
    await scanned(term); // the folders are read again, with the rule
    await press(term);
    const listed = strip(term.frame());
    assert.match(listed, /From config\.json, for every run\s*\n\s*none/);
    assert.match(listed, /\*\.backup\s+hides 1 file/);
    assert.match(listed, /Add a rule/);
    await press(term, 'down', 'down', 'enter'); // Back to the settings
    await press(term);
    assert.match(term.frame(), /Hide rules \(1\)/);
    assert.match(term.frame(), /Review hidden files \(1\)/, 'the file is found now');
    await press(term, 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'enter'); // Start Claude Code
    assert.equal(await done, 0);
    const out = strip(term.text);
    assert.match(out, /hides\s+db\.backup/);
  } finally {
    process.chdir(cwd);
    cleanup(t.root);
  }
});

it('Hide rules: a regular expression saved for every run lands in config.json and can be removed there', async () => {
  const t = makeTree();
  fs.mkdirSync(path.join(t.alpha, 'deploy'));
  fs.writeFileSync(path.join(t.alpha, 'deploy', 'a.json'), '{}');
  const cwd = process.cwd();
  process.chdir(t.root);
  try {
    const term = fakeTTY({ columns: 160 });
    const done = main(['--dry-run', '--net', 'off'], { io: term.io });
    await press(term);
    await press(term, 'enter');
    await press(term, 'down', 'down', 'space', ...DONE_FROM_ALPHA);
    await scanned(term);
    await press(term, 'down', 'down', 'enter'); // Hide rules
    await press(term, 'enter', 'enter'); // Add a rule, Hide files
    await press(term, 'down', 'down', 'enter'); // By regular expression
    await press(term, '^deploy/', 'enter');
    await press(term);
    assert.match(term.frame(), /Would hide 1 file:/);
    await press(term, 'down', 'enter'); // Save it for every run
    await scanned(term);
    assert.match(strip(term.frame()), /re:\^deploy\/\s+hides 1 file/);
    const saved = JSON.parse(fs.readFileSync(path.join(STATE_DIR, '..', 'config.json'), 'utf8'));
    assert.deepEqual(saved.maskPatterns, ['re:^deploy/'], 'written where every run reads it');

    // Remove it again from the list.
    await press(term, 'down', 'enter'); // Remove a rule
    await press(term, 'enter'); // the one rule
    await press(term, 'enter'); // Yes, remove it
    await scanned(term);
    assert.match(strip(term.frame()), /From config\.json, for every run\s*\n\s*none/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(STATE_DIR, '..', 'config.json'), 'utf8')).maskPatterns, []);
    await press(term, 'down', 'enter'); // Back
    await press(term, 'down', 'down', 'down', 'down', 'down', 'enter'); // Start Claude Code (nothing is hidden now)
    assert.equal(await done, 0);
  } finally {
    process.chdir(cwd);
    fs.rmSync(path.join(STATE_DIR, '..', 'config.json'), { force: true });
    cleanup(t.root);
  }
});

it('a rule that is not a valid regular expression is refused with the reason', async () => {
  const t = makeTree();
  const cwd = process.cwd();
  process.chdir(t.root);
  try {
    const term = fakeTTY({ columns: 160 });
    const done = main(['--dry-run', '-y', '--net', 'off', '--hide', 're:(unclosed', t.alpha], { io: term.io });
    assert.equal(await done, 2);
    assert.match(strip(term.text), /--hide: re:\(unclosed: not a valid regular expression/);
  } finally {
    process.chdir(cwd);
    cleanup(t.root);
  }
});

it('Save as my defaults writes the agent, network and limits to config.json', async () => {
  const t = makeTree();
  const cwd = process.cwd();
  process.chdir(t.root);
  try {
    const term = fakeTTY({ columns: 160 });
    const done = main(['--dry-run'], { io: term.io });
    await press(term);
    await press(term, 'enter');
    await press(term, 'down', 'down', 'space', ...DONE_FROM_ALPHA);
    await scanned(term);
    await press(term, 'right', 'right'); // network → offline
    await press(term, 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'enter'); // Save as my defaults
    await press(term);
    assert.match(term.frame(), /Saved in config\.json as your defaults: Claude Code, offline, standard\./);
    const saved = JSON.parse(fs.readFileSync(path.join(STATE_DIR, '..', 'config.json'), 'utf8'));
    assert.deepEqual(
      { defaultAgent: saved.defaultAgent, network: saved.network, resources: saved.resources },
      { defaultAgent: 'claude', network: 'off', resources: 'standard' },
    );
    await press(term, 'down', 'down', 'down', 'down', 'down', 'enter'); // Start Claude Code
    assert.equal(await done, 0);
  } finally {
    process.chdir(cwd);
    fs.rmSync(path.join(STATE_DIR, '..', 'config.json'), { force: true });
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
    await press(term, ...DONE_FROM_ALPHA);
    await scanned(term);

    await press(term);
    assert.match(term.frame(), /Review, then start/);
    assert.match(term.frame(), /rw\s+.*alpha/, 'every mount is listed before the agent starts');
    await press(term, 'right', 'down', 'right', 'down', 'down', 'space', 'down', 'enter'); // network→allowlist, resources→heavy, past "Hide rules", home→temporary, edit args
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

// ----------------------------------------------------------- rule engine --

it('rules: "re:" is a regular expression for the path, with optional flags; a "!" in front keeps', () => {
  const hide = compileRule('re:\\.p12$');
  assert.equal(hide.basename, false);
  assert.equal(classify([hide], 'certs/server.p12', 'server.p12').hidden, true);
  assert.equal(classify([hide], 'certs/server.p12.bak', 'server.p12.bak'), null, 'anchored by the expression itself');
  const insensitive = compileRule('re:/^docs\\/.*\\.kdbx$/i');
  assert.equal(classify([insensitive], 'Docs/Keys.KDBX', 'Keys.KDBX').hidden, true);
  assert.equal(classify([insensitive], 'src/Docs/Keys.KDBX', 'Keys.KDBX'), null, 'anchored to the mounted folder');
  const keep = compileRule('!re:\\.env\\.(dev|test)$', undefined, false);
  const env = compileRule('.env.*');
  assert.equal(classify([env, keep], 'app/.env.dev', '.env.dev').kept, true, 'the later rule wins, and the file is reported as visible');
  assert.throws(() => compileRule('re:('), /not a valid regular expression/);
  assert.throws(() => compileRule('re:/x/g'), /unknown regular-expression flags/);
});
