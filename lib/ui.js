'use strict';

// Minimal, dependency-free terminal UI.
//
//   interactive (stdin and stdout are a real terminal) → arrow-key screens
//   otherwise                                        → no prompts at all;
//                                                      the CLI takes flags only
//
// Screens redraw in place, never write past the terminal width, keep the
// focused row in view when they are taller than the window, and always give
// the keyboard back and show the cursor again when they are done.
//
// Esc means the same thing on every screen: back one step (Backspace does
// too, except where it edits text). The first screen has nowhere to go back
// to, so there it quits. Ctrl-C quits from anywhere.
//
// Nothing here may leave the terminal blank and silent, or waiting without an
// end: the keyboard is held once for a whole run of screens instead of being
// switched for every screen, work between two screens shows a line of its own,
// and the folders are read away from this thread (see masks.js).

const ESC = '\x1b';
// How long to wait for the rest of an escape sequence before treating a lone
// ESC byte as the Esc key. Arrow keys arrive whole, within milliseconds.
const ESCAPE_TIMEOUT = 80;
// Two Esc bytes that arrive in one burst are one press: a key that repeats,
// or a second impatient press that the terminal delivered together with the
// first. Measured between their arrivals, so two presses a person makes
// (never that fast) are still two steps back.
const ESCAPE_REPEAT = 40;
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

// -------------------------------------------------------------------- keys --

const BY_LETTER = { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end', P: 'f1', Q: 'f2', R: 'f3', S: 'f4' };
const BY_NUMBER = { 1: 'home', 2: 'insert', 3: 'delete', 4: 'end', 5: 'pgup', 6: 'pgdn', 7: 'home', 8: 'end', 11: 'f1', 12: 'f2', 13: 'f3', 14: 'f4', 15: 'f5', 17: 'f6', 18: 'f7', 19: 'f8', 20: 'f9', 21: 'f10', 23: 'f11', 24: 'f12' };

/**
 * Turns what the terminal sends into keys: { name, sequence, ctrl, shift }.
 *
 * Written here rather than taken from Node's readline because the menus need
 * it exact. On the Git Bash bridge (winpty), Esc and the key typed right
 * after it can arrive glued together as Alt+key, and a lone Esc is only
 * released once the bridge has made sure that nothing follows it; Node's
 * decoder also turns two quick Esc presses followed by an arrow key into
 * loose characters — which, in the folder browser, are live shortcuts. So:
 * Alt+key is read as the two presses it nearly always is (no menu uses Alt),
 * a lone Esc is settled by a short timer, and nothing else is guessed.
 */
class KeyDecoder {
  constructor(press) {
    this.press = press;
    this.state = 'start'; // 'start' | 'esc' | 'csi' | 'ss3'
    this.params = '';
    this.timer = null;
    this.escAt = 0; // when the Esc byte being handled arrived
    this.lastEscape = -Infinity; // when the last Esc press arrived
  }

  /** More input. What is left unfinished at the end (a lone Esc) is settled by a timer. */
  write(text) {
    clearTimeout(this.timer);
    this.timer = null;
    for (const ch of text) this.feed(ch);
    if (this.state !== 'start') {
      this.timer = setTimeout(() => this.expire(), ESCAPE_TIMEOUT);
      if (this.timer.unref) this.timer.unref(); // it must not keep the launcher alive
    }
  }

  expire() {
    this.timer = null;
    const unfinished = this.state;
    this.state = 'start';
    if (unfinished === 'esc') this.escape();
  }

  /** One press of Esc (see ESCAPE_REPEAT for when two bytes are one press). */
  escape() {
    if (this.escAt - this.lastEscape < ESCAPE_REPEAT) return;
    this.lastEscape = this.escAt;
    this.press({ name: 'escape', sequence: ESC });
  }

  feed(ch) {
    const code = ch.charCodeAt(0);
    if (this.state === 'esc') {
      if (ch === '[') {
        this.state = 'csi';
        this.params = '';
        return;
      }
      if (ch === 'O') {
        this.state = 'ss3';
        return;
      }
      this.state = ch === ESC ? 'esc' : 'start';
      this.escape();
      if (this.state === 'esc') this.escAt = Date.now(); // a second Esc byte: counted from its own arrival
      if (this.state === 'start') this.feed(ch); // Esc, then a key
      return;
    }
    if (this.state === 'csi') {
      if (code >= 0x30 && code <= 0x3f) {
        this.params += ch; // digits and separators
        return;
      }
      this.state = 'start';
      if (code >= 0x40 && code <= 0x7e) this.sequence(ch, this.params);
      else this.feed(ch); // the sequence was cut short: this character is a key of its own
      return;
    }
    if (this.state === 'ss3') {
      this.state = 'start';
      if (code >= 0x40 && code <= 0x7e) this.sequence(ch, '');
      return;
    }
    if (ch === ESC) {
      this.escAt = Date.now();
      this.state = 'esc';
      return;
    }
    if (ch === '\r' || ch === '\n') return this.press({ name: 'enter', sequence: ch });
    if (ch === '\x7f' || ch === '\x08') return this.press({ name: 'backspace', sequence: ch });
    if (ch === '\t') return this.press({ name: 'tab', sequence: ch });
    if (ch === ' ') return this.press({ name: 'space', sequence: ch });
    if (code < 0x20) return this.press({ name: String.fromCharCode(code + 96), sequence: ch, ctrl: true });
    this.press({ name: /^[a-z]$/i.test(ch) ? ch.toLowerCase() : ch, sequence: ch, shift: ch !== ch.toLowerCase() });
  }

  /** The last character of an escape sequence: arrows and the like, with their modifiers. */
  sequence(final, params) {
    const bits = Number(params.split(';')[1] || 1) - 1; // 1 shift, 2 alt, 4 ctrl, 8 meta
    const shift = !!(bits & 1);
    const ctrl = !!(bits & 4);
    if (bits & 2) this.escape();
    const named = BY_LETTER[final];
    if (named) return this.press({ name: named, shift, ctrl });
    if (final === 'Z') return this.press({ name: 'tab', shift: true });
    if (final === '~') {
      const name = BY_NUMBER[params.split(';')[0]];
      if (name) this.press({ name, shift, ctrl });
    }
  }
}

/** Normalise a key into a small set of names; '' for one no menu knows. */
function keyId(key) {
  if (!key) return '';
  const { name } = key;
  if (key.ctrl && name === 'c') return 'abort';
  if (name === 'return' || name === 'enter') return 'enter';
  if (name === 'escape' || name === 'esc') return 'escape';
  if (name === 'backspace' || (key.ctrl && name === 'h')) return 'backspace';
  if (name === 'tab') return key.shift ? 'shift+tab' : 'tab';
  if (key.ctrl && name === 'u') return 'clear';
  if (key.ctrl || key.meta) return ''; // Ctrl+P is not "p"
  return name || key.sequence || '';
}

/** The character a printable keypress stands for (handles Shift and non-ASCII). */
function keyChar(key) {
  const seq = key.sequence ?? key.name;
  const ch = Array.isArray(seq) ? String.fromCodePoint(...seq) : String(seq);
  const code = ch.codePointAt(0);
  return ch.length >= 1 && code >= 32 && code !== 127 ? ch : '';
}

// ------------------------------------------------------------------- fit ---

/**
 * The lines of a screen that fit in `height` rows, around its focused row.
 * `focus` is that row (with `keep` lines: itself and, when it has one, the
 * line of detail under it); the last `tail` lines (a message and the key
 * hints) are always shown. What falls outside is announced with "… N more".
 */
function fit(t, lines, focus, keep, tail, height) {
  if (lines.length <= height) return lines;
  const last = lines.length - tail;
  const room = height - tail;
  let top = Math.max(0, Math.min(focus - 1, last - (room - 2)));
  let bottom = Math.min(last, top + room - 2);
  if (focus >= 0 && focus < last) {
    if (focus < top) {
      bottom += top - focus;
      top = focus;
    }
    if (focus + keep > bottom) {
      top -= focus + keep - bottom;
      bottom = focus + keep;
    }
  }
  top = Math.max(0, top);
  bottom = Math.min(last, bottom);
  const out = [];
  if (top > 0) out.push(t.paint(`  … ${top} more`, '2'));
  out.push(...lines.slice(top, bottom));
  if (last - bottom > 0) out.push(t.paint(`  … ${last - bottom} more`, '2'));
  return [...out, ...lines.slice(last)];
}

class IO {
  constructor({ input = process.stdin, output = process.stdout } = {}) {
    this.input = input;
    this.output = output;
    this.interactive = !!(input.isTTY && output.isTTY && typeof input.setRawMode === 'function');
    this.t = makeTheme(!!output.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb');
    this._queue = [];
    this._waiters = [];
    this._screens = 0; // screens open now; the keyboard is held while there is one
    this._held = false;
    this._keys = new KeyDecoder((key) => this._arrive(key));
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

  _onData = (text) => this._keys.write(text);

  /** A key arrived: to the screen waiting for one, or to the queue. */
  _arrive(key) {
    const waiter = this._waiters.shift();
    if (waiter) waiter(key);
    else this._queue.push(key);
  }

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

  _hold() {
    if (this._held) return;
    this._held = true;
    this.input.pause(); // the listener below must not start the stream before the keyboard is ready
    this.input.setEncoding('utf8');
    this.input.on('data', this._onData);
    this.input.setRawMode(true);
    this.input.resume();
    this.write(ansi.hide);
  }

  _release() {
    if (!this._held) return;
    this._held = false;
    this.input.removeListener('data', this._onData);
    // Stop reading before the keyboard goes back to normal. The other way
    // round, Windows starts a line read the moment the mode changes, and that
    // read then has to be cancelled with a fake Enter — a fragile path, run
    // on every screen change. Nothing is lost: nobody is reading any more.
    this.input.pause();
    this.input.setRawMode(false);
    this.write(ansi.show);
    this._queue = [];
  }

  /**
   * Run `fn` with the keyboard held: keys arrive as they are typed, unechoed.
   * Screens call this one after another; the keyboard is really taken and
   * given back around the outermost one only, so it is not switched between
   * two screens. Whatever was typed on the way from one screen to the next is
   * not for the next one — except Ctrl-C, which ends the run from anywhere.
   */
  async withRaw(fn) {
    if (!this.interactive) return fn();
    if (this._screens === 0) this._hold();
    this._screens += 1;
    this._queue = this._queue.filter((key) => keyId(key) === 'abort');
    try {
      return await fn();
    } finally {
      this._screens -= 1;
      if (this._screens === 0) this._release();
    }
  }

  /**
   * One line on the screen while `work` (a promise) is worked out between two
   * screens, so the terminal is never left blank and silent. It appears only
   * when the work takes noticably long.
   */
  async waiting(text, work) {
    let screen = null;
    const show = setTimeout(() => {
      screen = new Screen(this);
      screen.draw([this.t.paint(` ${text}`, '2')]);
    }, 80);
    try {
      return await work;
    } finally {
      clearTimeout(show);
      if (screen) screen.clear();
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

const DEFAULT_HINT = ['↑/↓ move', 'Enter select', '1-9 pick', 'Esc/Backspace back', 'Ctrl-C quit'];

/**
 * Single choice. items: [{ value, label, detail, status: { text, codes } }]
 * (label and detail are plain text; status is a short note at the end of the
 * row, such as "no login yet"). Resolves to the chosen value, or null on Esc.
 * `hint` is a list of key hints, or one string. `backspace: false` for a
 * screen with nothing behind it (a stray Backspace must not quit).
 */
async function select(io, { title, intro = [], items, hint, startIndex = 0, backspace = true }) {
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
        let focusAt = -1;
        items.forEach((it, i) => {
          const cur = i === index;
          if (cur) focusAt = rows.length;
          const label = cur ? `${t.paint(it.label, '1')}${' '.repeat(labelWidth - it.label.length)}` : it.label.padEnd(labelWidth);
          // The statuses stand in one column: details are padded to the widest of them.
          const detailWidth = Math.max(0, ...items.filter((it) => it.status).map((it) => (it.detail || '').length));
          const detail = it.detail ? `   ${t.paint(it.status ? it.detail.padEnd(detailWidth) : it.detail, cur ? '36' : '2')}` : '';
          const status = it.status ? `   ${t.paint(it.status.text, it.status.codes || '2')}` : '';
          const lead = cur ? t.paint('>', '1;36') : i < 9 ? t.paint(String(i + 1), '2') : ' ';
          rows.push(`  ${lead} ${label}${detail}${status}`);
        });
        const keyHints = faded(t, hintLines(hints, io.width));
        rows.push('', ...keyHints);
        screen.draw(fit(t, rows, focusAt, 1, 1 + keyHints.length, io.height - 1));
        const k = keyId(await io.nextKey());
        if (k === 'abort') throw new Cancelled();
        if (k === 'escape' || (k === 'backspace' && backspace)) return null;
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

const FORM_HINT = ['↑/↓ move', 'Enter change', '←/→ switch', 'Esc/Backspace back', 'Ctrl-C quit'];

/**
 * Settings list plus actions.
 * rows: { type: 'info', text }                   a line that is not a setting
 *       { type: 'heading', text }                a group heading; groups are separated by a blank line
 *       { type: 'choice', key, label, value, options: [{ value, label, detail }] }
 *       { type: 'toggle', key, label, value, trueLabel, falseLabel, trueDetail, falseDetail }
 *       { type: 'text', key, label, value, placeholder }
 *       { type: 'submit', action, label }        a button
 * `rows` may be a function, for a screen whose rows change while it is open
 * (a scan that finishes): it is asked again on every redraw, and the focus
 * stays on the same row.
 * `notice` is a line shown above the hints (what just happened).
 * `validate(values, action)` may return an error string for the button pressed.
 * Resolves to { values, action }: the action of the button that was pressed,
 * or 'back' for Esc.
 */
const fieldsOf = (list) => list.filter((r) => r.type !== 'info' && r.type !== 'heading');
const idOf = (r) => (r.type === 'submit' ? `button:${r.action}` : `setting:${String(r.key)}`);

async function form(io, { title, intro = [], rows, validate, notice = null }) {
  const t = io.t;
  const rowsOf = typeof rows === 'function' ? rows : () => rows;
  let fields = fieldsOf(rowsOf());
  const values = {};
  // A setting that appears while the screen is open starts at its own value.
  const learn = (list) => {
    for (const r of list) if (r.key !== undefined && !(r.key in values)) values[r.key] = r.value;
  };
  learn(fields);
  if (!io.interactive) return { values, action: fields.find((r) => r.type === 'submit').action };

  return io.withRaw(async () => {
    const screen = new Screen(io);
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
      const err = action !== 'cancel' && action !== 'back' && validate ? validate(values, action) : null;
      if (err) {
        message = err;
        failed = true;
        return null;
      }
      return { values, action };
    };

    try {
      for (;;) {
        // The rows may have changed since the last redraw: stay on the same one.
        const before = fields[cur];
        const rowsNow = rowsOf();
        fields = fieldsOf(rowsNow);
        learn(fields);
        const again = before ? fields.findIndex((r) => idOf(r) === idOf(before)) : -1;
        cur = again >= 0 ? again : Math.min(Math.max(cur, 0), fields.length - 1);
        const labelWidth = Math.max(0, ...fields.map((r) => r.label.length));

        const out = [];
        if (title) out.push(t.paint(title, '1'));
        out.push(...intro);
        let at = 0;
        let afterHeading = false;
        let focusAt = -1;
        let focusKeep = 1;
        for (const r of rowsNow) {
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
          if (on) {
            focusAt = out.length;
            focusKeep = 1;
          }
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
          if (detail) {
            out.push(`        ${t.paint(detail, '2')}`);
            if (on) focusKeep = 2;
          }
        }
        const keyHints = faded(t, hintLines(FORM_HINT, io.width));
        out.push('', message ? t.paint(message, failed ? '31' : '2') : '', ...keyHints);
        screen.draw(fit(t, out, focusAt, focusKeep, 2 + keyHints.length, io.height - 1));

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

        if (k === 'escape' || k === 'backspace') return finish('back');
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

module.exports = { IO, Screen, Cancelled, KeyDecoder, clipLine, middle, visibleWidth, keyId, keyChar, hintLines, fit, select, form, askText };
