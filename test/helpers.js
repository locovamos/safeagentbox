'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const { IO } = require('../lib/ui');

const CLEAR = '\x1b[0J';

/** A scripted terminal: a TTY-looking stdin/stdout pair plus recorded frames. */
function fakeTTY({ columns = 110, rows = 40 } = {}) {
  const input = new PassThrough();
  input.isTTY = true;
  input.rawMode = false;
  input.setRawMode = (flag) => {
    input.rawMode = flag;
    return input;
  };
  const output = new PassThrough();
  output.isTTY = true;
  output.columns = columns;
  output.rows = rows;
  const rec = { text: '', input, output };
  output.on('data', (d) => {
    rec.text += d.toString();
  });
  rec.frames = () => rec.text.split(CLEAR).slice(1);
  rec.frame = () => strip(rec.frames().at(-1) || '');
  rec.io = new IO({ input, output });
  return rec;
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const strip = (s) => s.replace(ANSI, '');

const KEYS = {
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  enter: '\r',
  escape: '\x1b',
  space: ' ',
  backspace: '\x7f',
  'ctrl-c': '\x03',
  tab: '\t',
};

/** Send key sequences one at a time, giving the UI time to redraw (always waits once). */
async function press(term, ...keys) {
  await new Promise((r) => setTimeout(r, 15));
  for (const k of keys) {
    term.input.write(KEYS[k] ?? k);
    // A lone Esc byte is held briefly in case an escape sequence follows.
    await new Promise((r) => setTimeout(r, k === 'escape' ? 150 : 15));
  }
}

let tmpCounter = 0;
/** A throwaway directory tree for path and browser tests. */
function makeTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `sab-test-${process.pid}-${tmpCounter++}-`));
  const mk = (...p) => {
    const dir = path.join(root, ...p);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  try {
    fs.writeFileSync(path.join(mk('alpha', 'sub'), 'file.txt'), 'x');
    mk('beta', '.git'); // makes beta look like a git repository
    mk('beta', 'src');
    mk('gamma');
    fs.writeFileSync(path.join(mk('.ssh'), 'id_fake'), 'not a key');
    fs.writeFileSync(path.join(root, 'notes.txt'), 'x');
  } catch (err) {
    cleanup(root); // never leave a half-built tree behind on failure
    throw err;
  }
  return { root, alpha: path.join(root, 'alpha'), sub: path.join(root, 'alpha', 'sub'), beta: path.join(root, 'beta'), gamma: path.join(root, 'gamma') };
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

module.exports = { fakeTTY, press, strip, makeTree, cleanup, KEYS };
