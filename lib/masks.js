'use strict';

// Hiding secret files. A mount protects everything outside a folder; this
// protects selected files *inside* it. Each hidden path is covered inside the
// container by an empty, read-only mount, so the agent sees an empty file or
// an empty folder, cannot write to it, and the real content never enters the
// sandbox.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');
const { IS_WIN, samePath, toPosix } = require('./paths');

// Matched against the file name, at any depth, unless the pattern contains a
// slash (then against the path relative to the mounted folder), or starts
// with "re:" (then it is a regular expression for that path). Rules are
// evaluated in order and the last match wins, so a later "!pattern" keeps a
// file visible — the same idea as .gitignore.
const DEFAULT_PATTERNS = Object.freeze([
  // dotenv files holding real values; templates without secrets stay visible
  '.env',
  '.env.*',
  '!.env.example',
  '!.env.sample',
  '!.env.template',
  '!.env.dist',
  '!.env.defaults',
  // private keys and certificate stores
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.jks',
  '*.keystore',
  'id_rsa*',
  'id_ed25519*',
  'id_ecdsa*',
  'id_dsa*',
  // credential files
  '.netrc',
  '_netrc',
  '.git-credentials',
  '.htpasswd',
  '.pgpass',
  'credentials.json',
  '*service-account*.json',
  '*service_account*.json',
  '*.tfvars',
  '*.kdbx',
  // credential folders
  '.ssh',
  '.aws',
  '.azure',
  '.gnupg',
  '.kube',
  'secrets',
  '.secrets',
]);

// Not scanned: dependencies, caches and build output are huge and are not
// where secrets are kept.
const SKIP_DIRS = new Set([
  'node_modules',
  '.pnpm-store',
  '.yarn',
  '.git',
  '.hg',
  '.svn',
  '.venv',
  'venv',
  '__pycache__',
  '.tox',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  '.cache',
  '.parcel-cache',
  'dist',
  'build',
  'out',
  'target',
  'bin',
  'obj',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.turbo',
  '.gradle',
  '.dart_tool',
  '.angular',
  '.terraform',
  'coverage',
]);

// Per mounted folder, so one huge folder cannot starve the others.
const LIMITS = Object.freeze({ maxDepth: 12, maxEntries: 20000, maxMs: 3000 });

// ------------------------------------------------------------------ rules ---

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A rule written "re:<regex>", or "re:/<regex>/<flags>", is a regular
 * expression. It is tested against the path inside the mounted folder
 * ("src/config/api.json"), so a file name is simply the end of that path.
 * Throws for a pattern that is not a valid expression.
 */
function regexOf(body, ignoreCase = IS_WIN) {
  const rest = body.slice(3);
  const written = /^\/(.*)\/([a-z]*)$/.exec(rest); // "/pattern/flags"
  const source = written ? written[1] : rest;
  const flags = written ? written[2] : ignoreCase ? 'i' : '';
  if (!/^[imsu]*$/.test(flags)) throw new Error(`unknown regular-expression flags "${flags}" (i, m, s and u are allowed)`);
  if (!source) throw new Error('the regular expression is empty');
  try {
    return new RegExp(source, flags);
  } catch (err) {
    throw new Error(`not a valid regular expression (${err.message})`);
  }
}

/** `*` and `?` within one path segment, `**` across segments. */
function globToRegExp(glob, ignoreCase) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      let j = i + 2;
      if (glob[j] === '/') j++;
      // "a/**/b" also matches "a/b"; a trailing "**" matches everything below.
      re += j > i + 2 ? '(?:[^/]*/)*' : '.*';
      i = j - 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += escapeRegex(c);
  }
  return new RegExp(`^${re}$`, ignoreCase ? 'i' : '');
}

/**
 * A negation inside a pattern list (the built-in "!.env.example", or one in
 * config.json) says "this is not a secret": such files are not reported at
 * all. A negation added on its own (--keep) exposes a secret on purpose for
 * one run: the file stays listed as readable, so the plan shows the exposure.
 */
function compileRule(raw, ignoreCase = IS_WIN, quiet = true) {
  const negate = raw.startsWith('!');
  const body = negate ? raw.slice(1) : raw;
  if (/^re:/i.test(body)) return { raw, negate, quiet: negate && quiet, basename: false, regex: true, re: regexOf(body, ignoreCase) };
  const clean = body.replace(/^\.?\//, '');
  // "/x" or "./x" anchors to the mounted folder; "x" alone matches by name.
  const basename = !clean.includes('/') && !/^\.?\//.test(body);
  return { raw, negate, quiet: negate && quiet, basename, regex: false, re: globToRegExp(clean, ignoreCase) };
}

/** A rule for one exact path (relative to the mounted folder, forward slashes). */
function literalRule(rel, negate = false) {
  return { raw: `${negate ? '!' : ''}/${rel}`, negate, quiet: false, basename: false, regex: false, re: new RegExp(`^${escapeRegex(rel)}$`) };
}

const compileRules = (patterns, ignoreCase, quiet = true) => patterns.filter(Boolean).map((p) => compileRule(p, ignoreCase, quiet));

/**
 * How the rules classify an entry: null (nothing to report: no rule hides
 * it), { hidden: true }, or { kept: true } — exposed on purpose with --keep.
 * Keeping something no hiding rule matches changes nothing, so it is null too.
 */
function classify(rules, rel, name) {
  const matches = (r) => (r.basename ? r.re.test(name) : r.re.test(rel));
  let hit = null;
  for (const r of rules) if (matches(r)) hit = r;
  if (!hit) return null;
  if (!hit.negate) return { rule: hit.raw, hidden: true, kept: false };
  const kept = !hit.quiet && rules.some((r) => !r.negate && matches(r));
  return kept ? { rule: hit.raw, hidden: false, kept: true } : null;
}

/** The rule that hides this entry, or null when no rule does. */
function decide(rules, rel, name) {
  const c = classify(rules, rel, name);
  return c && c.hidden ? c.rule : null;
}

/**
 * The found entries that will actually be hidden: those the rules hide, minus
 * the ones kept visible, plus the ones forced hidden although a rule kept them.
 * Both lists hold host paths, as chosen in the review screen.
 */
function hiddenEntries(found, { unhidden = [], enforced = [] } = {}) {
  return found.filter((f) => (f.hidden !== false ? !unhidden.some((h) => samePath(h, f.host)) : enforced.some((h) => samePath(h, f.host))));
}

// ------------------------------------------------------------------- find ---

async function walkDir(dir, mountHost, depth, ctx) {
  const { rules, mounts, state, out } = ctx;
  if (depth > state.maxDepth) {
    state.truncated = true;
    return;
  }
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return; // unreadable folder: nothing to report
  }
  for (const e of entries) {
    if (++state.count > state.maxEntries || Date.now() > state.deadline) {
      state.truncated = true;
      return;
    }
    const full = path.join(dir, e.name);
    const kind = e.isSymbolicLink() ? 'link' : e.isDirectory() ? 'dir' : e.isFile() ? 'file' : null;
    if (!kind) continue;
    const rel = toPosix(path.relative(mountHost, full));
    const c = classify(rules, rel, e.name);
    if (c && (c.hidden || c.kept)) {
      // Links are reported but not covered: a mount over a link would follow
      // it and cover something else (or fail). A file exposed with --keep
      // stays listed (the plan must show what is readable), just not hidden.
      out[kind === 'link' ? 'links' : 'found'].push({ host: full, kind, rule: c.rule, hidden: c.hidden, mountHost });
      if (c.hidden) continue;
    }
    if (kind !== 'dir' || SKIP_DIRS.has(e.name)) continue;
    if (mounts.some((m) => samePath(m.host, full))) continue; // scanned as its own mount
    await walkDir(full, mountHost, depth + 1, ctx);
  }
}

/**
 * Find secret-looking files in the mounted folders.
 * Resolves to { found: [{ host, kind: 'file'|'dir', rule, hidden, mountHost }], links, truncated }.
 * A file exposed with --keep is listed with hidden: false.
 */
async function discoverSecrets(mounts, rules, limits = LIMITS) {
  const out = { found: [], links: [], truncated: false };
  for (const mount of mounts) {
    const state = { count: 0, truncated: false, deadline: Date.now() + limits.maxMs, ...limits };
    await walkDir(mount.host, mount.host, 0, { rules, mounts, state, out });
    out.truncated = out.truncated || state.truncated;
  }
  const order = new Map(mounts.map((m, i) => [m.host, i]));
  const byMount = (a, b) => order.get(a.mountHost) - order.get(b.mountHost) || a.host.localeCompare(b.host);
  out.found.sort(byMount);
  out.links.sort(byMount);
  return out;
}

// ------------------------------------------------------------------ cover ---

/**
 * Every container path through which a hidden entry can be reached. A folder
 * and one of its sub-folders can both be mounted, so one secret may need two
 * covers. A mounted folder itself is never covered: it was chosen on purpose.
 * Which entries to cover is decided by hiddenEntries(); this is only geometry.
 */
function computeMasks(mounts, found, unhidden = []) {
  const masks = [];
  const seen = new Set();
  for (const f of found) {
    if (unhidden.some((h) => samePath(h, f.host))) continue;
    for (const m of mounts) {
      const rel = path.relative(m.host, f.host);
      if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
      const target = `${m.target}/${toPosix(rel)}`;
      if (seen.has(target)) continue;
      seen.add(target);
      masks.push({
        host: f.host,
        kind: f.kind,
        rule: f.rule,
        mountHost: m.host,
        mountTarget: m.target,
        rel: toPosix(rel),
        target,
        tracked: false,
      });
    }
  }
  const rank = new Map(mounts.map((m, i) => [m.target, i]));
  return masks.sort((a, b) => rank.get(a.mountTarget) - rank.get(b.mountTarget) || a.rel.localeCompare(b.rel));
}

function gitTracked(host, rels) {
  return new Promise((resolve) => {
    execFile('git', ['-C', host, 'ls-files', '-z', '--', ...rels], { maxBuffer: 32 << 20, windowsHide: true }, (err, stdout) => {
      resolve(err || typeof stdout !== 'string' ? new Set() : new Set(stdout.split('\0').filter(Boolean)));
    });
  });
}

/**
 * Mark the hidden files that git tracks. Their content is still in the
 * repository history, and hiding them makes git report them as modified.
 */
async function markTracked(masks) {
  const byMount = new Map();
  for (const m of masks) {
    if (m.kind !== 'file') continue;
    if (!byMount.has(m.mountHost)) byMount.set(m.mountHost, []);
    byMount.get(m.mountHost).push(m);
  }
  for (const [host, list] of byMount) {
    const tracked = new Set();
    for (let i = 0; i < list.length; i += 100) {
      // In batches, to keep the command line short.
      for (const rel of await gitTracked(host, list.slice(i, i + 100).map((m) => m.rel))) tracked.add(rel);
    }
    for (const m of list) m.tracked = tracked.has(m.rel);
  }
  return masks;
}

/** A short, human-readable sample of what a list of rules hides. */
function describePatterns() {
  return '.env, .env.*, *.pem, *.key, .ssh, secrets …';
}

module.exports = {
  DEFAULT_PATTERNS,
  SKIP_DIRS,
  LIMITS,
  compileRule,
  compileRules,
  literalRule,
  globToRegExp,
  classify,
  decide,
  hiddenEntries,
  discoverSecrets,
  computeMasks,
  markTracked,
  describePatterns,
};
