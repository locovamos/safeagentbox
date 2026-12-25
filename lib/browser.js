'use strict';

// Interactive folder picker: navigate with the arrow keys and mark one or
// more folders, each writable or read-only. This is the safety-critical
// screen — it decides exactly what the sandboxed agent will be able to see.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Cancelled, Screen, keyChar, keyId, middle } = require('./ui');
const { IS_WIN, canonicalDir, collapseNested, pathKey, protectedReason, samePath, shortName } = require('./paths');

// Never useful as a mount root; hiding them keeps listings readable. (h shows them.)
const HIDDEN = new Set([
  '$recycle.bin',
  'system volume information',
  '$windows.~ws',
  '$windows.~bt',
  'msocache',
  'node_modules',
  '.git',
  '__pycache__',
  'appdata',
]);

const LEGEND =
  ' Enter open · Backspace up · Space mark/unmark · . mark this folder · m rw/ro · p start folder · t type path · h hidden · Esc done';

function listDirs(dir, showAll) {
  let dirents;
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { entries: [], error: 'This folder cannot be read.' };
  }
  const entries = [];
  for (const d of dirents) {
    if (!showAll && HIDDEN.has(d.name.toLowerCase())) continue;
    let isDir = d.isDirectory();
    const isLink = d.isSymbolicLink();
    if (isLink) {
      try {
        isDir = fs.statSync(path.join(dir, d.name)).isDirectory();
      } catch {
        isDir = false; // dangling link
      }
    }
    if (isDir) entries.push({ name: d.name, path: path.join(dir, d.name), link: isLink });
  }
  entries.sort((a, b) => {
    const x = a.name.toLowerCase();
    const y = b.name.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  });
  return { entries, error: null };
}

/** Quick-jump targets for the number keys: start folder, home, drives, bookmarks, recents. */
function buildJumps({ start, bookmarks = [], recents = [] }) {
  const jumps = [
    { label: 'start', path: start },
    { label: '~', path: os.homedir() },
  ];
  const seen = new Set(jumps.map((j) => pathKey(j.path)));
  const add = (j) => {
    const key = pathKey(j.path);
    if (seen.has(key)) return;
    seen.add(key);
    jumps.push(j);
  };
  if (IS_WIN) {
    for (let i = 67; i < 91; i++) {
      const letter = String.fromCharCode(i);
      const root = `${letter}:\\`;
      try {
        if (fs.statSync(root).isDirectory()) add({ label: root, path: root });
      } catch {
        /* no such drive */
      }
    }
  }
  for (const b of bookmarks) add({ label: shortName(b), path: b });
  for (const r of recents) add({ label: shortName(r), path: r });
  return jumps.slice(0, 9);
}

/**
 * Resolves to [{ host, ro }] — the marked folders — or throws Cancelled.
 * ctx: { start, jumps, initial, allowProtected, toolDir }
 */
async function pickFolders(io, ctx) {
  const t = io.t;
  return io.withRaw(async () => {
    const screen = new Screen(io);
    const jumps = ctx.jumps.slice(0, 9);
    const gitCache = new Map();
    let cwd = '';
    let entries = [];
    let listError = null;
    let index = 0;
    let offset = 0;
    let showAll = false;
    let marked = (ctx.initial || []).map((m) => ({ ...m }));
    let message = 'Open folders with Enter, mark them with Space (or mark the current folder with .).';
    let failed = false;
    let typing = false;
    let buffer = '';

    const total = () => entries.length + 2; // "../", the entries, "[ Done ]"
    const say = (text, isError = false) => {
      message = text;
      failed = isError;
    };
    const isRepo = (dir) => {
      if (!gitCache.has(dir)) gitCache.set(dir, fs.existsSync(path.join(dir, '.git')));
      return gitCache.get(dir);
    };
    const firstWritable = () => marked.find((m) => !m.ro);

    const goTo = (target, highlight) => {
      let real;
      try {
        real = canonicalDir(target);
      } catch (err) {
        say(err.message, true);
        return false;
      }
      const listed = listDirs(real, showAll);
      cwd = real;
      entries = listed.entries;
      listError = listed.error;
      const at = highlight ? entries.findIndex((e) => samePath(e.path, highlight)) : -1;
      index = at >= 0 ? at + 1 : 0;
      offset = 0;
      return true;
    };
    const up = () => {
      const parent = path.dirname(cwd);
      if (samePath(parent, cwd)) {
        say('Already at the top.');
        return;
      }
      goTo(parent, cwd);
    };

    // Re-apply the nesting rules after every change and report what was skipped.
    const settle = (note) => {
      const { kept, dropped } = collapseNested(marked);
      marked = kept;
      const skipped = dropped.map((d) => `${shortName(d.entry.host)} (${d.reason})`).join(', ');
      say(skipped ? `${note} Skipped: ${skipped}.` : note);
    };
    const toggle = (dir) => {
      const at = marked.findIndex((m) => samePath(m.host, dir));
      if (at >= 0) {
        marked.splice(at, 1);
        settle(`Unmarked ${shortName(dir)}.`);
        return;
      }
      if (!ctx.allowProtected) {
        const reason = protectedReason(dir, ctx);
        if (reason) {
          say(`Refused: "${shortName(dir)}" ${reason}. Override with --allow-protected.`, true);
          return;
        }
      }
      marked.push({ host: dir, ro: false });
      settle(`Marked ${shortName(dir)} (writable).`);
    };
    const markedAtCursor = () => {
      const onEntry = index >= 1 && index <= entries.length;
      const target = onEntry ? entries[index - 1].path : cwd;
      return marked.find((m) => samePath(m.host, target));
    };
    const toggleMode = () => {
      const m = markedAtCursor();
      if (!m) {
        say('Mark a folder first (Space), then press m to switch rw/ro.');
        return;
      }
      m.ro = !m.ro;
      settle(`${shortName(m.host)} is now ${m.ro ? 'read-only' : 'writable'}.`);
    };
    const makePrimary = () => {
      const m = markedAtCursor();
      if (!m || m.ro) {
        say('Only a writable, marked folder can be the start folder.');
        return;
      }
      marked = [m, ...marked.filter((x) => x !== m)];
      settle(`${shortName(m.host)} is now the start folder (*).`);
    };
    // Done with nothing marked means "just use the folder I'm looking at".
    const finish = () => {
      if (marked.length) return marked;
      const reason = ctx.allowProtected ? null : protectedReason(cwd, ctx);
      if (reason) {
        say(`Refused: "${shortName(cwd)}" ${reason}. Mark a sub-folder instead.`, true);
        return null;
      }
      return [{ host: cwd, ro: false }];
    };

    if (!goTo(ctx.start) && !goTo(os.homedir())) goTo(path.parse(os.homedir()).root);

    const render = () => {
      const w = io.width;
      const n = total();
      const shownMarked = Math.min(marked.length, 4);
      const visible = Math.max(3, io.height - 10 - shownMarked);
      if (index < offset) offset = index;
      if (index >= offset + visible) offset = index - visible + 1;
      offset = Math.max(0, Math.min(offset, n - visible));
      const window_ = entries.slice(Math.max(0, offset - 1), Math.max(0, offset - 1) + visible);
      const nameWidth = Math.min(Math.max(8, ...window_.map((e) => e.name.length)) + 1, Math.max(12, w - 30));
      const fitName = (name) => ([...name].length > nameWidth ? middle(name, nameWidth - 1) : name).padEnd(nameWidth);
      const badge = (p) => {
        const m = marked.find((x) => samePath(x.host, p));
        if (!m) return '';
        return `  ${!m.ro && firstWritable() === m ? '*' : ' '} ${m.ro ? t.paint('ro', '33') : t.paint('rw', '32')}`;
      };
      const star = (m) => (!m.ro && firstWritable() === m ? '*' : ' ');

      const rows = [
        `${t.paint(' Select folders', '1')}   ${t.paint('only marked folders are visible to the agent', '2')}`,
        ` ${t.paint(middle(cwd, w - 10), '1;36')}${isRepo(cwd) ? t.paint('  [git]', '2') : ''}${listError ? t.paint(`  (${listError})`, '31') : ''}`,
        '',
      ];
      for (let i = offset; i < Math.min(n, offset + visible); i++) {
        const cur = i === index;
        const lead = cur ? t.paint(' >', '1;36') : '  ';
        if (i === 0) {
          rows.push(`${lead} ${t.paint('../', '2')}${cur ? t.paint(`   (press . to mark the current folder)`, '2') : ''}`);
        } else if (i === n - 1) {
          const label = marked.length ? `${marked.length} marked` : 'use the current folder';
          rows.push(`${lead} ${t.paint(`[ Done: ${label} ]`, cur ? '1' : '0')}`);
        } else {
          const e = entries[i - 1];
          const name = fitName(e.name + (e.link ? ' ->' : ''));
          rows.push(`${lead} ${cur ? t.paint(name, '1') : name}${isRepo(e.path) ? t.paint('[git] ', '2') : '      '}${badge(e.path)}`);
        }
      }
      rows.push('');
      rows.push(t.paint(marked.length ? ` Marked (${marked.length}) — * = start folder` : ' Marked (none)', '2'));
      for (const m of marked.slice(0, shownMarked)) {
        rows.push(`   ${star(m)} ${m.ro ? t.paint('ro', '33') : t.paint('rw', '32')}  ${middle(m.host, Math.max(20, w - 12))}`);
      }
      if (marked.length > shownMarked) rows.push(t.paint(`   … and ${marked.length - shownMarked} more`, '2'));
      rows.push('');
      rows.push(t.paint(` Jump: ${jumps.map((j, i) => `${i + 1} ${j.label}`).join('   ')}`, '2'));
      rows.push(message ? t.paint(message, failed ? '31' : '2') : '');
      rows.push(typing ? `${t.paint(' Go to:', '1')} ${buffer}_   ${t.paint('(Enter open · Esc cancel)', '2')}` : t.paint(LEGEND, '2'));
      screen.draw(rows);
    };

    try {
      for (;;) {
        render();
        const key = await io.nextKey();
        const k = keyId(key);
        if (k === 'abort') throw new Cancelled();

        if (typing) {
          if (k === 'enter') {
            typing = false;
            if (buffer.trim()) goTo(buffer.trim());
            buffer = '';
          } else if (k === 'escape') {
            typing = false;
            buffer = '';
          } else if (k === 'backspace') buffer = [...buffer].slice(0, -1).join('');
          else if (k === 'clear') buffer = '';
          else buffer += keyChar(key);
          continue;
        }

        const onEntry = index >= 1 && index <= entries.length;
        const res = (k === 'escape' || (k === 'enter' && index === total() - 1)) ? finish() : null;
        if (res) return res;

        if (k === 'up' || k === 'k') index = (index - 1 + total()) % total();
        else if (k === 'down' || k === 'j') index = (index + 1) % total();
        else if (k === 'backspace' || k === 'left') up();
        else if (k === 'enter' || k === 'right' || k === 'l') {
          if (index === 0) up();
          else if (onEntry) goTo(entries[index - 1].path);
        } else if (k === 'space') {
          if (onEntry) toggle(entries[index - 1].path);
          else say('Move onto a folder with ↓, or press . for the current folder.');
        } else if (k === '.') toggle(cwd);
        else if (k === 'm') toggleMode();
        else if (k === 'p') makePrimary();
        else if (k === 't' || k === ':') {
          typing = true;
          buffer = '';
        } else if (k === 'h') {
          showAll = !showAll;
          goTo(cwd);
          say(showAll ? 'Showing hidden and system folders.' : 'Hiding system folders (node_modules, AppData, ...).');
        } else if (k === 'r') goTo(cwd);
        else if (/^[1-9]$/.test(k)) {
          if (jumps[Number(k) - 1]) goTo(jumps[Number(k) - 1].path);
        }
      }
    } finally {
      screen.clear();
    }
  });
}

module.exports = { pickFolders, buildJumps, listDirs, HIDDEN };
