'use strict';

// Minimal, dependency-free terminal UI.
//
//   interactive (stdin and stdout are a real terminal) → arrow-key screens
//   otherwise                                        → no prompts at all;
//                                                      the CLI takes flags only
//
// Screens redraw in place, never write past the terminal width, and always
// restore the cursor and cooked mode when they exit.

const readline = require('readline');

const ESC = '\x1b';
// How long to wait for the rest of an escape sequence before treating a lone
// ESC byte as the Esc key (Node's default is 500 ms, which feels laggy).
const ESCAPE_CODE_TIMEOUT = 80;
const ansi = {
  hide: `${ESC}[?25l`,
  show: `${ESC}[?25h`,
  up: (n) => (n > 0 ? `${ESC}[${n}A` : ''),
  clearDown: `${ESC}[0J`,
};

class Cancelled extends Error {
  constructor(message = 'Cancelled.') {
    super(message);
    this.name = 'Cancelled';
    this.exitCode = 130;
  }
}

const TOKENS = new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]|[^${ESC}]`, 'gu');
const visibleWidth = (s) => [...String(s).replace(new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, 'g'), '')].length;

/** Trim a (possibly styled) line to `width` cells without splitting escape codes. */
function clipLine(line, width) {
  line = String(line);
  if (visibleWidth(line) <= width) return line;
  let out = '';
  let vis = 0;
  for (const tok of line.match(TOKENS) || []) {
    if (tok[0] === ESC) {
      out += tok;
      continue;
    }
    if (vis >= width - 1) break;
    out += tok;
    vis += 1;
  }
  return `${out}…${ESC}[0m`;
}

/** Shorten in the middle so both the start and the end of a path stay visible. */
function middle(s, width) {
  s = String(s);
  if ([...s].length <= width) return s;
  const keep = Math.max(1, width - 1);
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  const chars = [...s];
  return `${chars.slice(0, head).join('')}…${chars.slice(chars.length - tail).join('')}`;
}

const paint = (text, codes) => (text ? `${ESC}[${codes}m${text}${ESC}[0m` : '');

function makeTheme(enabled) {
  if (!enabled) return { paint: (text) => String(text ?? '') };
  return {
    paint: (text, codes) => (text ? paint(text, codes) : ''),
  };
}

/** Normalise readline's keypress events into a small set of names. */
function keyId(key) {
  if (!key) return '';
  const { name } = key;
  if (key.ctrl && name === 'c') return 'abort';
  if (name === 'return' || name === 'enter') return 'enter';
  if (name === 'escape' || name === 'esc') return 'escape';
  if (name === 'backspace' || (key.ctrl && name === 'h')) return 'backspace';
  if (name === 'tab') return key.shift ? 'shift+tab' : 'tab';
  if (key.ctrl && name === 'u') return 'clear';
  return name || key.sequence || '';
}

/** The character a printable keypress stands for (handles Shift and non-ASCII). */
function keyChar(key) {
  const seq = key.sequence ?? key.name;
  const ch = Array.isArray(seq) ? String.fromCodePoint(...seq) : String(seq);
  const code = ch.codePointAt(0);
  return ch.length >= 1 && code >= 32 && code !== 127 ? ch : '';
}

class IO {
  constructor({ input = process.stdin, output = process.stdout } = {}) {
    this.input = input;
    this.output = output;
    this.interactive = !!(input.isTTY && output.isTTY && typeof input.setRawMode === 'function');
    this.t = makeTheme(!!output.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb');
    this._queue = [];
    this._waiters = [];
    this._decoderReady = false;
  }

  get width() {
    return this.output.columns || 100;
  }

  get height() {
    return this.output.rows || 40;
  }

  write(s) {
    this.output.write(s);
  }

  line(s = '') {
    this.output.write(`${s}\n`);
  }

  _onKeypress = (str, key) => {
    const k = key && (key.name || key.sequence) ? key : { name: str };
    const waiter = this._waiters.shift();
    if (waiter) waiter(k);
    else this._queue.push(k);
  };

  nextKey() {
    if (this._queue.length) return Promise.resolve(this._queue.shift());
    return new Promise((resolve) => this._waiters.push(resolve));
  }

  /**
   * Run `fn` with the terminal in raw mode; always restores it afterwards.
   * Node's key decoder holds a lone Esc byte for 500 ms by default (in case an
   * escape sequence follows); arrow keys arrive within a few milliseconds, so
   * a short timeout keeps Esc responsive without splitting key sequences.
   */
  async withRaw(fn, { escapeCodeTimeout = ESCAPE_CODE_TIMEOUT } = {}) {
    const input = this.input;
    if (!this._decoderReady) {
      readline.emitKeypressEvents(input, { escapeCodeTimeout });
      this._decoderReady = true;
    }
    input.setRawMode(true);
    input.resume();
    this.write(ansi.hide);
    input.on('keypress', this._onKeypress);
    try {
      return await fn();
    } finally {
      input.removeListener('keypress', this._onKeypress);
      input.setRawMode(false);
      input.pause();
      this.write(ansi.show);
      this._queue = [];
    }
  }
}

/** Redraws a block of lines in place. */
class Screen {
  constructor(io) {
    this.io = io;
    this.drawn = 0;
  }

  draw(lines) {
    const { io } = this;
    const rows = lines.slice(0, Math.max(1, io.height - 1)).map((l) => clipLine(l, io.width));
    io.write(`${this.drawn > 0 ? `\r${ansi.up(this.drawn)}` : '\r'}${ansi.clearDown}${rows.join('\n')}`);
    this.drawn = rows.length - 1;
  }

  clear() {
    if (this.drawn > 0) this.io.write(`\r${ansi.up(this.drawn)}`);
    this.io.write(ansi.clearDown);
    this.drawn = 0;
  }
}

// ------------------------------------------------------------------ select --

const DEFAULT_HINT = '↑/↓ move · Enter select · Esc back · Ctrl-C quit';

/**
 * Single choice. items: [{ value, label, detail }] (label is plain text).
 * Resolves to the chosen value, or null on Esc.
 */
async function select(io, { title, intro = [], items, hint, startIndex = 0 }) {
  if (items.length === 0) return null;
  if (!io.interactive) return items[Math.min(Math.max(startIndex, 0), items.length - 1)].value;
  const t = io.t;
  return io.withRaw(async () => {
    const screen = new Screen(io);
    let index = Math.min(Math.max(startIndex, 0), items.length - 1);
    const labelWidth = Math.max(...items.map((i) => i.label.length));
    try {
      for (;;) {
        const rows = [];
        if (title) rows.push(t.paint(title, '1'));
        rows.push(...intro, '');
        items.forEach((it, i) => {
          const cur = i === index;
          const label = cur ? `${t.paint(it.label, '1')}${' '.repeat(labelWidth - it.label.length)}` : it.label.padEnd(labelWidth);
          const detail = it.detail ? `   ${t.paint(it.detail, cur ? '36' : '2')}` : '';
          rows.push(`  ${cur ? t.paint('>', '1;36') : ' '} ${label}${detail}`);
        });
        rows.push('', t.paint(hint || DEFAULT_HINT, '2'));
        screen.draw(rows);
        const k = keyId(await io.nextKey());
        if (k === 'abort') throw new Cancelled();
        if (k === 'escape') return null;
        if (k === 'enter' || k === 'space') return items[index].value;
        if (k === 'up' || k === 'k') index = (index - 1 + items.length) % items.length;
        if (k === 'down' || k === 'j') index = (index + 1) % items.length;
      }
    } finally {
      screen.clear();
    }
  });
}

// -------------------------------------------------------------------- form --

const FORM_HINT = '↑/↓ move · Enter change · ←/→ switch · Esc cancel · Ctrl-C quit';

/**
 * Settings list plus actions.
 * rows: { type: 'info', text }
 *       { type: 'choice', key, label, value, options: [{ value, label, detail }] }
 *       { type: 'toggle', key, label, value, trueLabel, falseLabel, trueDetail, falseDetail }
 *       { type: 'text', key, label, value, placeholder }
 *       { type: 'submit', action, label }
 * Resolves to { values, action }. `validate(values)` may return an error string.
 */
async function form(io, { title, intro = [], rows, validate }) {
  const t = io.t;
  const editable = rows.filter((r) => r.type !== 'info');
  const values = {};
  for (const r of editable) values[r.key] = r.value;
  if (!io.interactive) return { values, action: editable.find((r) => r.type === 'submit').action };

  return io.withRaw(async () => {
    const screen = new Screen(io);
    const labelWidth = Math.max(...editable.map((r) => r.label.length));
    let cur = 0;
    let editing = false;
    let buffer = '';
    let message = null;
    let failed = false;

    const detailOf = (r) => {
      if (r.type === 'choice') {
        const on = r.options.find((o) => o.value === values[r.key]);
        return on ? on.detail : '';
      }
      if (r.type === 'toggle') return values[r.key] ? r.trueDetail : r.falseDetail;
      return r.detail || '';
    };

    const finish = (action) => {
      const err = action !== 'cancel' && validate ? validate(values) : null;
      if (err) {
        message = err;
        failed = true;
        return null;
      }
      return { values, action };
    };

    try {
      for (;;) {
        const out = [];
        if (title) out.push(t.paint(title, '1'));
        out.push(...intro, '');
        editable.forEach((r, i) => {
          const on = i === cur;
          const lead = `  ${on ? t.paint('>', '1;36') : ' '} `;
          const label = on ? `${t.paint(r.label, '1')}${' '.repeat(labelWidth - r.label.length)}` : r.label.padEnd(labelWidth);
          let value = '';
          if (r.type === 'choice') {
            const opt = r.options.find((o) => o.value === values[r.key]) || r.options[0];
            value = t.paint(`< ${opt.label} >`, on ? '36' : '0');
          } else if (r.type === 'toggle') {
            value = `[${values[r.key] ? 'x' : ' '}] ${values[r.key] ? r.trueLabel : r.falseLabel}`;
          } else if (r.type === 'text') {
            value = editing ? `[${buffer}_]` : values[r.key] ? `[${values[r.key]}]` : t.paint(r.placeholder || '(none)', '2');
          } else if (r.type === 'submit') {
            // Actions have no label column: the button is the whole row.
            out.push(on ? `${lead}${t.paint(`[ ${r.label} ]`, '1')}` : `${lead}${r.label}`);
            return;
          }
          out.push(`${lead}${label}   ${value}`);
          const detail = detailOf(r);
          if (detail) out.push(`        ${t.paint(detail, '2')}`);
        });
        out.push('', message ? t.paint(message, failed ? '31' : '2') : '', t.paint(FORM_HINT, '2'));
        screen.draw(out);

        const key = await io.nextKey();
        const k = keyId(key);
        if (k === 'abort') throw new Cancelled();

        if (editing) {
          if (k === 'enter') {
            values[editable[cur].key] = buffer.trim();
            editing = false;
          } else if (k === 'escape') {
            editing = false;
          } else if (k === 'backspace') {
            buffer = [...buffer].slice(0, -1).join('');
          } else if (k === 'clear') {
            buffer = '';
          } else {
            buffer += keyChar(key);
          }
          continue;
        }

        if (k === 'escape') return finish('cancel');
        if (k === 'up' || k === 'k') cur = (cur - 1 + editable.length) % editable.length;
        else if (k === 'down' || k === 'j') cur = (cur + 1) % editable.length;
        else if (k === 'tab' || k === 'shift+tab') cur = (cur + (k === 'tab' ? 1 : -1) + editable.length) % editable.length;
        else {
          const r = editable[cur];
          const step = k === 'left' ? -1 : k === 'right' || k === 'enter' || k === 'space' ? 1 : 0;
          if (step && r.type === 'choice') {
            const at = r.options.findIndex((o) => o.value === values[r.key]);
            values[r.key] = r.options[(at + step + r.options.length) % r.options.length].value;
            message = null;
          } else if (step && r.type === 'toggle') {
            values[r.key] = !values[r.key];
            message = null;
          } else if (step && r.type === 'text') {
            editing = true;
            buffer = values[r.key] || '';
          } else if (step && r.type === 'submit') {
            const res = finish(r.action);
            if (res) return res;
          }
        }
      }
    } finally {
      screen.clear();
    }
  });
}

module.exports = { IO, Screen, Cancelled, clipLine, middle, visibleWidth, keyId, keyChar, select, form };
