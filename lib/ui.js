'use strict';

// Minimal, dependency-free terminal UI.
//
//   interactive (stdin and stdout are a real terminal) → arrow-key screens
//   otherwise                                        → no prompts at all;
//                                                      the CLI takes flags only
//
// Screens redraw in place, never write past the terminal width, and always
// restore the cursor and cooked mode when they exit.
//
// Esc means the same thing on every screen: back one step. The first screen
// has nowhere to go back to, so there it quits. Ctrl-C quits from anywhere.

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

// Faded text asks for a fixed grey, not for the terminal's "dim" attribute:
// that attribute is ignored by some terminals and nearly invisible in others.
const FADED = '38;5;245';

function makeTheme(enabled) {
  if (!enabled) return { paint: (text) => String(text ?? '') };
  return {
    paint: (text, codes) => (text ? paint(text, codes === '2' ? FADED : codes) : ''),
  };
}

/**
 * Key hints joined with " · ", wrapped to the terminal width: a long legend
 * takes a second line instead of losing its end.
 */
function hintLines(parts, width) {
  const lines = [];
  let line = '';
  for (const part of parts) {
    if (line && visibleWidth(line) + 3 + visibleWidth(part) > width) {
      lines.push(line);
      line = part;
    } else line += `${line ? ' · ' : ''}${part}`;
  }
  if (line) lines.push(line);
  return lines;
}
const faded = (t, lines) => lines.map((line) => t.paint(line, '2'));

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
   * Wake a menu that is waiting for a key, so that it redraws what changed
   * meanwhile. No key is given: menus ignore it.
   */
  wake() {
    const waiter = this._waiters.shift();
    if (waiter) waiter({ name: 'refresh', sequence: '' });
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

const DEFAULT_HINT = ['↑/↓ move', 'Enter select', '1-9 pick', 'Esc back', 'Ctrl-C quit'];

/**
 * Single choice. items: [{ value, label, detail, status: { text, codes } }]
 * (label and detail are plain text; status is a short note at the end of the
 * row, such as "no login yet"). Resolves to the chosen value, or null on Esc.
 * `hint` is a list of key hints, or one string.
 */
async function select(io, { title, intro = [], items, hint, startIndex = 0 }) {
  if (items.length === 0) return null;
  if (!io.interactive) return items[Math.min(Math.max(startIndex, 0), items.length - 1)].value;
  const t = io.t;
  const hints = Array.isArray(hint) ? hint : hint ? [hint] : DEFAULT_HINT;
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
          // The statuses stand in one column: details are padded to the widest of them.
          const detailWidth = Math.max(0, ...items.filter((it) => it.status).map((it) => (it.detail || '').length));
          const detail = it.detail ? `   ${t.paint(it.status ? it.detail.padEnd(detailWidth) : it.detail, cur ? '36' : '2')}` : '';
          const status = it.status ? `   ${t.paint(it.status.text, it.status.codes || '2')}` : '';
          const lead = cur ? t.paint('>', '1;36') : i < 9 ? t.paint(String(i + 1), '2') : ' ';
          rows.push(`  ${lead} ${label}${detail}${status}`);
        });
        rows.push('', ...faded(t, hintLines(hints, io.width)));
        screen.draw(rows);
        const k = keyId(await io.nextKey());
        if (k === 'abort') throw new Cancelled();
        if (k === 'escape') return null;
        if (k === 'enter' || k === 'space') return items[index].value;
        if (/^[1-9]$/.test(k) && items[Number(k) - 1]) return items[Number(k) - 1].value;
        if (k === 'up' || k === 'k') index = (index - 1 + items.length) % items.length;
        if (k === 'down' || k === 'j') index = (index + 1) % items.length;
      }
    } finally {
      screen.clear();
    }
  });
}

// -------------------------------------------------------------------- form --

const FORM_HINT = ['↑/↓ move', 'Enter change', '←/→ switch', 'Esc back', 'Ctrl-C quit'];

/**
 * Settings list plus actions.
 * rows: { type: 'info', text }                   a line that is not a setting
 *       { type: 'heading', text }                a group heading; groups are separated by a blank line
 *       { type: 'choice', key, label, value, options: [{ value, label, detail }] }
 *       { type: 'toggle', key, label, value, trueLabel, falseLabel, trueDetail, falseDetail }
 *       { type: 'text', key, label, value, placeholder }
 *       { type: 'submit', action, label }        a button
 * `notice` is a line shown above the hints (what just happened).
 * `validate(values)` may return an error string.
 * Resolves to { values, action }: the action of the button that was pressed,
 * or 'back' for Esc.
 */
async function form(io, { title, intro = [], rows, validate, notice = null }) {
  const t = io.t;
  const fields = rows.filter((r) => r.type !== 'info' && r.type !== 'heading');
  const values = {};
  for (const r of fields) if (r.key !== undefined) values[r.key] = r.value;
  if (!io.interactive) return { values, action: fields.find((r) => r.type === 'submit').action };

  return io.withRaw(async () => {
    const screen = new Screen(io);
    const labelWidth = Math.max(...fields.map((r) => r.label.length));
    let cur = 0;
    let editing = false;
    let buffer = '';
    let message = notice;
    let failed = false;

    const detailOf = (r) => {
      if (r.type === 'choice') {
        const on = r.options.find((o) => o.value === values[r.key]);
        return on ? on.detail : '';
      }
      if (r.type === 'toggle') return values[r.key] ? r.trueDetail : r.falseDetail;
      return r.detail || '';
    };

    // Backing out never validates: there is nothing to save.
    const finish = (action) => {
      const err = action !== 'cancel' && action !== 'back' && validate ? validate(values) : null;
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
        out.push(...intro);
        let at = 0;
        let afterHeading = false;
        for (const r of rows) {
          if (r.type === 'info') {
            out.push(r.text);
            continue;
          }
          if (r.type === 'heading') {
            if (afterHeading) out.push('');
            out.push(t.paint(r.text, '1'));
            afterHeading = true;
            continue;
          }
          afterHeading = true;
          const on = at === cur;
          at += 1;
          const lead = `  ${on ? t.paint('>', '1;36') : ' '} `;
          const label = on ? `${t.paint(r.label, '1')}${' '.repeat(labelWidth - r.label.length)}` : r.label.padEnd(labelWidth);
          let value = '';
          if (r.type === 'choice') {
            const opt = r.options.find((o) => o.value === values[r.key]) || r.options[0];
            value = t.paint(`< ${opt.label} >`, on ? '36' : '0');
          } else if (r.type === 'toggle') {
            value = `[${values[r.key] ? 'x' : ' '}] ${values[r.key] ? r.trueLabel : r.falseLabel}`;
          } else if (r.type === 'text') {
            value = editing && on ? `[${buffer}_]` : values[r.key] ? `[${values[r.key]}]` : t.paint(r.placeholder || '(none)', '2');
          } else if (r.type === 'submit') {
            // Actions are buttons: the brackets say "press me", focused or not.
            const button = on ? t.paint(`[ ${r.label} ]`, '1') : `${t.paint('[ ', '2')}${r.label}${t.paint(' ]', '2')}`;
            out.push(`${lead}${button}`);
            continue;
          }
          out.push(`${lead}${label}   ${value}`);
          const detail = detailOf(r);
          if (detail) out.push(`        ${t.paint(detail, '2')}`);
        }
        out.push('', message ? t.paint(message, failed ? '31' : '2') : '', ...faded(t, hintLines(FORM_HINT, io.width)));
        screen.draw(out);

        const key = await io.nextKey();
        const k = keyId(key);
        if (k === 'abort') throw new Cancelled();

        if (editing) {
          if (k === 'enter') {
            values[fields[cur].key] = buffer.trim();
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

        if (k === 'escape') return finish('back');
        if (k === 'up' || k === 'k') cur = (cur - 1 + fields.length) % fields.length;
        else if (k === 'down' || k === 'j') cur = (cur + 1) % fields.length;
        else if (k === 'tab' || k === 'shift+tab') cur = (cur + (k === 'tab' ? 1 : -1) + fields.length) % fields.length;
        else {
          const r = fields[cur];
          const step = k === 'left' ? -1 : k === 'right' || k === 'enter' || k === 'space' ? 1 : 0;
          if (step && r.type === 'choice') {
            const at2 = r.options.findIndex((o) => o.value === values[r.key]);
            values[r.key] = r.options[(at2 + step + r.options.length) % r.options.length].value;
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

// -------------------------------------------------------------------- text --

/**
 * One line of text, typed right away. Resolves to the trimmed text, or null
 * on Esc. `validate(text)` may return an error for what was typed.
 */
async function askText(io, { title, intro = [], label, value = '', placeholder = '', validate, hint }) {
  if (!io.interactive) return value || null;
  const t = io.t;
  return io.withRaw(async () => {
    const screen = new Screen(io);
    let buffer = value;
    let error = null;
    try {
      for (;;) {
        const example = !buffer && placeholder ? `   ${t.paint(`e.g. ${placeholder}`, '2')}` : '';
        screen.draw([
          ...(title ? [t.paint(title, '1')] : []),
          ...intro,
          '',
          `  ${t.paint(label, '1')}  [${buffer}_]${example}`,
          '',
          error ? t.paint(error, '31') : '',
          ...faded(t, hintLines(hint || ['Enter save', 'Esc back', 'Ctrl-C quit'], io.width)),
        ]);
        const key = await io.nextKey();
        const k = keyId(key);
        if (k === 'abort') throw new Cancelled();
        if (k === 'escape') return null;
        if (k === 'enter') {
          const err = validate ? validate(buffer.trim()) : null;
          if (err) error = err;
          else return buffer.trim();
        } else if (k === 'backspace') buffer = [...buffer].slice(0, -1).join('');
        else if (k === 'clear') buffer = '';
        else {
          const ch = keyChar(key);
          if (ch) {
            buffer += ch;
            error = null;
          }
        }
      }
    } finally {
      screen.clear();
    }
  });
}

module.exports = { IO, Screen, Cancelled, clipLine, middle, visibleWidth, keyId, keyChar, hintLines, select, form, askText };
