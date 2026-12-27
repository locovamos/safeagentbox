'use strict';

// Interactive folder picker: navigate with the arrow keys and mark one or
// more folders, each writable or read-only. This is the safety-critical
// screen — it decides exactly what the sandboxed agent will be able to see.
//
// Nothing here waits on a disk: folders are listed without blocking, with a
// time limit, so even a network folder that fell asleep cannot freeze the keys.

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { Cancelled, Screen, hintLines, keyChar, keyId, middle } = require('./ui');
const { IS_WIN, canonicalDirAsync, collapseNested, driveKnown, pathKey, protectedReason, samePath, shortName } = require('./paths');

// How long one folder may take to answer (to be found, to be listed).
const READ_MS = 8000;

/** `promise`, but never slower than `ms`: then it is rejected (err.timedOut). */
const within = (promise, ms, message) => {
  let timer;
  const slow = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(message), { timedOut: true })), ms);
  });
  return Promise.race([promise, slow]).finally(() => clearTimeout(timer));
};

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

const LEGEND = [
  '↑/↓ move',
  'Enter open',
  'Backspace up',
  'Space mark',
  'm rw/ro',
  'p start folder',
  't type a path',
  'b bookmark',
  'h hidden folders',
  '1-9 jump',
  'Esc back',
  'Ctrl-C quit',
];

/** The sub-folders of `dir`, sorted. Rejects when it cannot be read. */
async function listDirs(dir, showAll) {
  const dirents = await fsp.readdir(dir, { withFileTypes: true });
  const entries = [];
  for (const d of dirents) {
    if (!showAll && HIDDEN.has(d.name.toLowerCase())) continue;
    let isDir = d.isDirectory();
    const isLink = d.isSymbolicLink();
    if (isLink) {
      try {
        isDir = (await fsp.stat(path.join(dir, d.name))).isDirectory();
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
  return entries;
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
    // Only drives known to answer (see probeDrives); none is asked here.
    for (let i = 67; i < 91; i++) {
      const letter = String.fromCharCode(i);
      const root = `${letter}:\\`;
      if (driveKnown(letter) === true) add({ label: root, path: root });
    }
  }
  for (const b of bookmarks) add({ label: shortName(b), path: b });
  for (const r of recents) add({ label: shortName(r), path: r });
  return jumps.slice(0, 9);
}

/**
 * The marked folders. Resolves to { action: 'done', mounts: [{ host, ro }] }
 * when Enter is pressed on "[ Done ]", to { action: 'back', mounts } when
 * the user goes back one step with Esc (the marks are kept for the return),
 * or throws Cancelled.
 * ctx: { start, jumps, initial, allowProtected, toolDir, rescan?, toggleBookmark?, recents }
 */
async function pickFolders(io, ctx) {
  const t = io.t;
  return io.withRaw(async () => {
    const screen = new Screen(io);
    const start = ctx.start;
    let jumps = ctx.jumps.slice(0, 9);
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
    let open = true;
    let scan = null; // what the marked folders contain: { pending } | the scan's result | { error }
    let scanTimer = null;
    let scanSeq = 0;

    const total = () => entries.length + 2; // "../", the entries, "[ Done ]"
    const say = (text, isError = false) => {
      message = text;
      failed = isError;
    };
    let reading = false; // the folder at `cwd` is still being listed
    let trip = 0; // the latest navigation; the listing of an older one is dropped when it arrives
    const isRepo = (dir) => {
      if (!gitCache.has(dir)) {
        gitCache.set(dir, false);
        // Asked in the background: a disk that does not answer only means no badge.
        fsp.stat(path.join(dir, '.git')).then(
          () => {
            gitCache.set(dir, true);
            if (open) io.wake();
          },
          () => {},
        );
      }
      return gitCache.get(dir);
    };
    const firstWritable = () => marked.find((m) => !m.ro);

    const goTo = async (target, highlight) => {
      const seq = ++trip;
      let real;
      try {
        real = await within(canonicalDirAsync(target), READ_MS, 'slow');
      } catch (err) {
        if (seq === trip) say(err.timedOut ? 'That folder took too long to answer.' : err.message, true);
        return false;
      }
      cwd = real;
      entries = [];
      listError = null;
      reading = true;
      index = 0;
      offset = 0;
      if (render) render(); // the keys are not frozen while the disk answers: the screen says what is going on
      const listed = await within(
        listDirs(real, showAll).then((list) => ({ entries: list, error: null })),
        READ_MS,
        'slow',
      ).catch((err) => (err.timedOut ? { entries: [], error: 'This folder took too long to read.' } : { entries: [], error: 'This folder cannot be read.' }));
      if (seq !== trip) return true; // the user moved on meanwhile
      reading = false;
      entries = listed.entries;
      listError = listed.error;
      const at = highlight ? entries.findIndex((e) => samePath(e.path, highlight)) : -1;
      index = at >= 0 ? at + 1 : 0;
      offset = 0;
      return true;
    };
    const up = async () => {
      const parent = path.dirname(cwd);
      if (samePath(parent, cwd)) {
        say('Already at the top.');
        return;
      }
      await goTo(parent, cwd);
    };

    // The secret-looking files inside the marked folders, found while the
    // user browses, so the count is on screen where the folders are chosen.
    const scheduleScan = () => {
      const seq = ++scanSeq;
      clearTimeout(scanTimer);
      if (typeof ctx.rescan !== 'function' || !marked.length) {
        scan = null;
        return;
      }
      scanTimer = setTimeout(async () => {
        if (seq !== scanSeq) return;
        scan = { pending: true };
        io.wake();
        try {
          const result = await ctx.rescan(marked);
          if (seq === scanSeq) scan = result;
        } catch (err) {
          if (seq === scanSeq) scan = { error: err.message };
        }
        if (open && seq === scanSeq) io.wake();
      }, 150);
    };

    // Re-apply the nesting rules after every change and report what was skipped.
    const settle = (note) => {
      const { kept, dropped } = collapseNested(marked);
      marked = kept;
      const skipped = dropped.map((d) => `${shortName(d.entry.host)} (${d.reason})`).join(', ');
      say(skipped ? `${note} Skipped: ${skipped}.` : note);
      scheduleScan();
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
    const toggleBookmark = () => {
      if (typeof ctx.toggleBookmark !== 'function') {
        say('Bookmarks cannot be changed here.');
        return;
      }
      const r = ctx.toggleBookmark(cwd);
      say(r.message, !!r.error);
      if (!r.error) jumps = buildJumps({ start, bookmarks: r.bookmarks, recents: ctx.recents }).slice(0, 9);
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

    let render = null; // set below; goTo() draws with it while a folder is being read

    render = () => {
      const w = io.width;
      const n = total();
      const shownMarked = Math.min(marked.length, 4);
      const hints = typing ? 1 : hintLines(LEGEND, w).length;
      const scanLine = marked.length && scan ? 1 : 0;
      // Everything around the list: the title, the path, the marked list, the
      // jump row, the message and the hints.
      const fixed = 3 + 1 + 1 + shownMarked + (marked.length > shownMarked ? 1 : 0) + scanLine + 1 + 1 + 1 + hints;
      const room = Math.max(3, io.height - 1 - fixed);
      // A list that does not fit keeps two rows to say so above and below.
      const visible = n > room ? Math.max(1, room - 2) : n;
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
        ` ${t.paint(middle(cwd, w - 10), '1;36')}${isRepo(cwd) ? t.paint('  [git]', '2') : ''}${listError ? t.paint(`  (${listError})`, '31') : reading ? t.paint('  (reading…)', '2') : ''}`,
        '',
      ];
      const above = Math.max(0, offset - 1);
      const below = Math.max(0, n - 1 - (offset + visible));
      if (above) rows.push(t.paint(`  … ${above} more`, '2'));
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
      if (below) rows.push(t.paint(`  … ${below} more`, '2'));
      rows.push('');
      rows.push(t.paint(marked.length ? ` Marked (${marked.length}) — * = start folder` : ' Marked (none)', '2'));
      for (const m of marked.slice(0, shownMarked)) {
        rows.push(`   ${star(m)} ${m.ro ? t.paint('ro', '33') : t.paint('rw', '32')}  ${middle(m.host, Math.max(20, w - 12))}`);
      }
      if (marked.length > shownMarked) rows.push(t.paint(`   … and ${marked.length - shownMarked} more`, '2'));
      if (scanLine) {
        const hidden = scan.pending ? 0 : (scan.found || []).filter((f) => f.hidden !== false).length;
        const text = scan.error
          ? t.paint(`  the secret files could not be listed: ${scan.error}`, '31')
          : scan.pending
            ? t.paint('  looking for secret-looking files…', '2')
            : hidden
              ? `${t.paint(`  ${hidden} secret-looking ${hidden === 1 ? 'file' : 'files'} will be hidden`, '33')}${scan.truncated ? t.paint('  (the scan stopped early)', '2') : ''}`
              : t.paint('  no secret-looking files found', '2');
        rows.push(text);
      }
      rows.push('');
      rows.push(t.paint(` Jump: ${jumps.map((j, i) => `${i + 1} ${j.label}`).join('   ')}`, '2'));
      rows.push(message ? t.paint(message, failed ? '31' : '2') : '');
      rows.push(typing ? `${t.paint(' Go to:', '1')} ${buffer}_   ${t.paint('(Enter open · Esc cancel)', '2')}` : '');
      if (!typing) rows.push(...fadedLines(t, LEGEND, w));
      screen.draw(rows);
    };

    // The first folder: the screen says at once that it is being read.
    if (!(await goTo(ctx.start)) && !(await goTo(os.homedir()))) await goTo(path.parse(os.homedir()).root);
    // Coming back with folders already marked: start on the first of them.
    const firstMarked = marked.length ? entries.findIndex((e) => samePath(e.path, marked[0].host)) : -1;
    if (firstMarked >= 0) index = firstMarked + 1;

    try {
      for (;;) {
        render();
        const key = await io.nextKey();
        const k = keyId(key);
        if (k === 'abort') throw new Cancelled();

        if (typing) {
          if (k === 'enter') {
            typing = false;
            if (buffer.trim()) await goTo(buffer.trim());
            buffer = '';
          } else if (k === 'escape') {
            typing = false;
            buffer = '';
          } else if (k === 'backspace') buffer = [...buffer].slice(0, -1).join('');
          else if (k === 'clear') buffer = '';
          else buffer += keyChar(key);
          continue;
        }

        if (k === 'escape') return { action: 'back', mounts: marked };
        if (k === 'enter' && index === total() - 1) {
          const mounts = finish();
          if (mounts) return { action: 'done', mounts };
        } else if (k === 'up' || k === 'k') index = (index - 1 + total()) % total();
        else if (k === 'down' || k === 'j') index = (index + 1) % total();
        else if (k === 'backspace' || k === 'left') await up();
        else if (k === 'enter' || k === 'right' || k === 'l') {
          if (index === 0) await up();
          else if (index >= 1 && index <= entries.length) await goTo(entries[index - 1].path);
        } else if (k === 'space') {
          if (index >= 1 && index <= entries.length) toggle(entries[index - 1].path);
          else say('Move onto a folder with ↓, or press . for the current folder.');
        } else if (k === '.') toggle(cwd);
        else if (k === 'm') toggleMode();
        else if (k === 'p') makePrimary();
        else if (k === 'b') toggleBookmark();
        else if (k === 't' || k === ':') {
          typing = true;
          buffer = '';
        } else if (k === 'h') {
          showAll = !showAll;
          await goTo(cwd);
          say(showAll ? 'Showing hidden and system folders.' : 'Hiding system folders (node_modules, AppData, ...).');
        } else if (k === 'r') await goTo(cwd);
        else if (/^[1-9]$/.test(k)) {
          if (jumps[Number(k) - 1]) await goTo(jumps[Number(k) - 1].path);
        }
      }
    } finally {
      open = false;
      clearTimeout(scanTimer);
      screen.clear();
    }
  });
}

const fadedLines = (t, parts, width) => hintLines(parts, width).map((line) => t.paint(line, '2'));

module.exports = { pickFolders, buildJumps, listDirs, HIDDEN };
