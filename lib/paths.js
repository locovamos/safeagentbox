'use strict';

// Host-path helpers: canonicalisation, guardrails against mounting sensitive
// locations, nesting/duplicate handling and mount-target naming.

const fs = require('fs');
const os = require('os');
const path = require('path');

const IS_WIN = process.platform === 'win32';

// Folder names that hold credentials wherever they appear in a path.
const CREDENTIAL_DIRS = new Set([
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.password-store',
  '.config',
  '.local',
  '.claude',
  '.kimi',
  '.pi',
  '.gemini',
  '.codex',
  '.copilot',
]);

// ---------------------------------------------------------------- comparison

/** Canonical comparison key for a path (case-insensitive on Windows). */
function pathKey(p) {
  const trimmed = path.resolve(p).replace(/[\\/]+$/, '');
  return IS_WIN ? trimmed.toLowerCase() : trimmed;
}

function samePath(a, b) {
  return pathKey(a) === pathKey(b);
}

/** True if `ancestor` is `descendant` itself or contains it. */
function isAncestorOrEqual(ancestor, descendant) {
  const rel = path.relative(path.resolve(ancestor), path.resolve(descendant));
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`)) return false;
  return !path.isAbsolute(rel);
}

// ------------------------------------------------------------ user input ----

let driveCache = null;
function driveReady(letter) {
  if (!driveCache) driveCache = new Map();
  const k = letter.toUpperCase();
  if (!driveCache.has(k)) {
    let ok = false;
    try {
      ok = fs.statSync(`${k}:\\`).isDirectory();
    } catch {
      ok = false;
    }
    driveCache.set(k, ok);
  }
  return driveCache.get(k);
}

/** "/c/Users/x" or "/cygdrive/c/Users/x" → "C:\Users\x" (Windows only). */
function msysToWin(p) {
  const m = /^\/(?:cygdrive\/)?([a-zA-Z])(\/([^]*))?$/.exec(p);
  // Only rewrite when that drive actually exists, so "/r" is not mangled.
  if (!m || !driveReady(m[1])) return p;
  const rest = m[3] ? path.win32.normalize(`/${m[3]}`) : '\\';
  return `${m[1].toUpperCase()}:${rest}`;
}

/**
 * Turn something a user typed (or passed on the CLI) into an absolute native
 * path. Handles surrounding quotes, a leading ~, and Git Bash style drives.
 */
function normalizeUserPath(input, cwd = process.cwd()) {
  let p = String(input).trim();
  const quoted = /^"(.*)"$/.exec(p);
  if (quoted) p = quoted[1];
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) {
    p = path.join(os.homedir(), p.slice(1));
  }
  if (IS_WIN) p = msysToWin(p);
  return path.resolve(cwd, p);
}

/**
 * Resolve to the real directory on disk (following junctions/symlinks and
 * fixing letter case on Windows). Throws a user-readable Error when it is not
 * a usable folder.
 */
function canonicalDir(input, cwd) {
  const abs = normalizeUserPath(input, cwd);
  if (IS_WIN && abs.startsWith('\\\\')) {
    throw new Error(`UNC/network paths cannot be bind-mounted by Docker Desktop: ${abs}`);
  }
  let real;
  try {
    real = fs.realpathSync.native(abs);
  } catch {
    throw new Error(`folder not found: ${abs}`);
  }
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    throw new Error(`cannot read folder: ${abs}`);
  }
  if (!stat.isDirectory()) throw new Error(`not a folder: ${abs}`);
  return real;
}

/** Path as Docker Desktop expects it in a compose file. */
function toPosix(p) {
  return String(p).split(path.sep).join('/');
}

/** Name for a mount target derived from the folder's own name. */
function sanitizeName(name) {
  const cleaned = name
    .replace(/\s+/g, '_')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^[.\s_]+|[.\s_]+$/g, '');
  return (cleaned || 'folder').slice(0, 64);
}

/** Human-friendly short name of a path (the full path for drive roots). */
function shortName(p) {
  return path.basename(path.resolve(p)) || path.resolve(p);
}

// ------------------------------------------------------------- guardrails ---

function realIfExists(p) {
  try {
    return fs.realpathSync.native(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
}

/** Locations that are never mountable, nor is anything inside them. */
function systemRoots() {
  const roots = [];
  const add = (p, reason) => roots.push({ path: realIfExists(p), reason });
  if (IS_WIN) {
    const drive = process.env.SystemDrive || 'C:';
    add(process.env.SystemRoot || `${drive}\\Windows`, 'a Windows system folder');
    add(`${drive}\\Program Files`, 'a system folder');
    add(`${drive}\\Program Files (x86)`, 'a system folder');
    add(`${drive}\\ProgramData`, 'a system folder');
  } else {
    for (const p of ['/etc', '/var', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/dev', '/proc', '/sys', '/run', '/snap']) {
      add(p, 'a system folder');
    }
  }
  return roots;
}

/** This tool's own folders: the program, and the data folder when the two differ. */
function ownFolders({ toolDir, dataDir } = {}) {
  const own = [];
  if (toolDir) {
    const holdsKeys = !dataDir || samePath(toolDir, dataDir);
    own.push({ path: realIfExists(toolDir), reason: `the safeagentbox tool itself${holdsKeys ? ' (it holds your API key files)' : ''}` });
  }
  if (dataDir && !(toolDir && samePath(toolDir, dataDir))) {
    own.push({ path: realIfExists(dataDir), reason: 'the safeagentbox data folder (it holds your API key files and settings)' });
  }
  return own;
}

/**
 * Locations that may not be mounted, nor may any folder that contains them:
 * drive/filesystem roots, user profiles, system folders, this tool's folders.
 */
function protectedRoots({ toolDir, dataDir } = {}) {
  const roots = [];
  const home = os.homedir();
  roots.push({
    path: realIfExists(home),
    reason: 'your home folder (it holds SSH keys, browser profiles and agent logins)',
  });
  // Other users' profile folders, e.g. C:\Users\<name> or /home/<name>.
  const parent = path.dirname(home);
  if (/^(users|home)$/i.test(path.basename(parent))) {
    try {
      for (const d of fs.readdirSync(parent, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const p = path.join(parent, d.name);
        if (!samePath(p, home)) roots.push({ path: realIfExists(p), reason: 'a user profile folder' });
      }
    } catch {
      /* unreadable: only the home folder itself is protected */
    }
  }
  if (IS_WIN) {
    for (let i = 65; i < 91; i++) {
      const letter = String.fromCharCode(i);
      if (driveReady(letter)) roots.push({ path: `${letter}:\\`, reason: `an entire drive (${letter}:\\)` });
    }
  } else {
    roots.push({ path: path.parse(home).root, reason: 'the filesystem root' });
  }
  for (const s of systemRoots()) roots.push(s);
  roots.push(...ownFolders({ toolDir, dataDir }));
  return roots;
}

/**
 * Why this folder must not be mounted, or null when it is fine.
 *   - a credentials folder (.ssh, .aws, ~/.config, ~/.claude, ...) at any depth
 *   - any dot-folder directly inside the home folder (.cursor, .docker, ...)
 *   - the folder IS a protected location (drive root, home, system, ...)
 *   - the folder CONTAINS one (C:\, C:\Users, D:\, ...)
 *   - the folder is inside a system folder or inside this tool's folders
 */
function protectedReason(p, { toolDir, dataDir } = {}) {
  const comps = path.resolve(p).split(path.sep).filter(Boolean);
  for (const c of comps) {
    if (CREDENTIAL_DIRS.has(c.toLowerCase())) return `looks like a credentials folder ("${c}")`;
  }
  // Dot-folders directly inside the home folder are tool state and
  // credentials (.aws, .ssh, .config, .cursor, .docker, ...) — never projects.
  const base = path.basename(path.resolve(p));
  if (base.startsWith('.') && samePath(path.dirname(path.resolve(p)), os.homedir())) {
    return `is a settings or credentials folder inside your home folder ("${base}")`;
  }
  const inside = [...systemRoots(), ...ownFolders({ toolDir, dataDir })];
  for (const r of inside) {
    if (isAncestorOrEqual(r.path, p)) return `is ${r.reason}`;
  }
  for (const r of protectedRoots({ toolDir, dataDir })) {
    if (samePath(p, r.path)) return `is ${r.reason}`;
    if (isAncestorOrEqual(p, r.path)) return `contains ${r.reason}`;
  }
  return null;
}

// ------------------------------------------------------- mount list rules ---

/**
 * Remove entries that add nothing: the same folder twice (the more
 * restrictive access wins), and folders nested inside another entry that
 * already covers them. A read-only folder inside a writable one is redundant;
 * a writable one inside a read-only one is kept.
 * Returns { kept, dropped:[{ entry, reason }] } in the original order.
 */
function collapseNested(entries) {
  const dropped = [];
  const unique = [];
  for (const e of entries) {
    const dup = unique.find((k) => samePath(k.host, e.host));
    if (dup) {
      if (e.ro) dup.ro = true;
      dropped.push({ entry: e, reason: 'the same folder' });
      continue;
    }
    unique.push({ ...e });
  }
  const kept = unique.filter((e) => {
    const cover = unique.find((k) => k !== e && isAncestorOrEqual(k.host, e.host) && (!k.ro || e.ro));
    if (!cover) return true;
    dropped.push({ entry: e, reason: `inside ${shortName(cover.host)} (${cover.ro ? 'ro' : 'rw'})` });
    return false;
  });
  return { kept, dropped };
}

/** Give each entry a unique, agent-friendly mount target under /workspace. */
function assignTargets(entries) {
  const used = new Set();
  for (const e of entries) {
    const base = sanitizeName(shortName(e.host));
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}-${n}`;
    used.add(name.toLowerCase());
    e.target = `/workspace/${name}`;
  }
  return entries;
}

module.exports = {
  IS_WIN,
  CREDENTIAL_DIRS,
  pathKey,
  samePath,
  isAncestorOrEqual,
  normalizeUserPath,
  canonicalDir,
  toPosix,
  sanitizeName,
  shortName,
  protectedReason,
  collapseNested,
  assignTargets,
};
