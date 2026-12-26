'use strict';

// Turns a plan (agent + folders + options) into a session: the generated
// per-session compose override, the exact docker command, and small pieces of
// persistent state (config.json, last run, recent folders).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { AGENTS, resolveAgent } = require('./agents');
const { computeMasks, hiddenEntries } = require('./masks');
const { assignTargets, collapseNested, samePath, shortName, toPosix } = require('./paths');

const TOOL_DIR = path.resolve(__dirname, '..');
const PACKAGE = require('../package.json');

/**
 * Where your own files live: config.json, the API key files in secrets/ and
 * the record of previous runs. In a git checkout that is the tool folder
 * itself. An installed npm package is replaced on every update, so there
 * they go to a folder of your own instead. SAFEAGENTBOX_DATA overrides both.
 */
function pickDataDir({ toolDir = TOOL_DIR, env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  if (env.SAFEAGENTBOX_DATA) return path.resolve(env.SAFEAGENTBOX_DATA);
  if (fs.existsSync(path.join(toolDir, '.git'))) return toolDir;
  const base =
    platform === 'win32'
      ? env.APPDATA || path.join(home, 'AppData', 'Roaming')
      : platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support')
        : env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(base, PACKAGE.name);
}
const DATA_DIR = pickDataDir();

const BASE_COMPOSE = path.join(TOOL_DIR, 'docker-compose.yml');
const STATE_DIR = path.join(DATA_DIR, 'state');
const SESSIONS_DIR = path.join(STATE_DIR, 'sessions');
const SECRETS_DIR = path.join(DATA_DIR, 'secrets');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const LAST_RUN_FILE = path.join(STATE_DIR, 'last-run.json');
const RECENT_FOLDERS_FILE = path.join(STATE_DIR, 'recent-folders.json');
// An empty file. Bound read-only over each hidden secret file, it is what the
// agent sees instead of the real content.
const MASK_SOURCE = path.join(STATE_DIR, 'masks', 'empty');

const IMAGE = 'safeagentbox:local';
const PROXY_IMAGE = 'safeagentbox-egress:local';
const MIN_COMPOSE = '2.24.0'; // first version with `!reset`, env_file long syntax
const PROXY_URL = 'http://proxy:3128';

const NETWORKS = {
  full: {
    id: 'full',
    label: 'Full internet',
    detail: 'the agent can reach any website',
    uses: ['egress'],
  },
  allowlist: {
    id: 'allowlist',
    label: 'Allowlist only',
    detail: 'only the domains in egress/allowlist.txt (model APIs, package registries)',
    uses: ['egress', 'sandbox'],
  },
  off: {
    id: 'off',
    label: 'Offline',
    detail: 'no network at all',
    uses: [],
  },
};
const NETWORK_ORDER = ['full', 'allowlist', 'off'];

const NET_DEFS = {
  egress: { name: 'safeagentbox-egress', internal: false },
  sandbox: { name: 'safeagentbox-internal', internal: true },
};

const RESOURCES = {
  light: { id: 'light', label: 'Light', cpus: 2, memory: '2g', pids: 256 },
  standard: { id: 'standard', label: 'Standard', cpus: 4, memory: '4g', pids: 1024 },
  heavy: { id: 'heavy', label: 'Heavy', cpus: 8, memory: '8g', pids: 4096 },
};
const RESOURCE_ORDER = ['light', 'standard', 'heavy'];

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.exitCode = 2;
  }
}

// ------------------------------------------------------------------ config --

const DEFAULT_CONFIG = { defaultAgent: 'claude', network: 'full', resources: 'standard', bookmarks: [], maskPatterns: [] };

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new UsageError(`${path.basename(file)} is not valid JSON: ${err.message}`);
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function loadConfig() {
  const raw = readJson(CONFIG_FILE);
  const cfg = { ...DEFAULT_CONFIG };
  if (!raw || typeof raw !== 'object') return cfg;
  if (raw.defaultAgent != null) {
    if (!resolveAgent(raw.defaultAgent)) throw new UsageError(`config.json: unknown defaultAgent "${raw.defaultAgent}"`);
    cfg.defaultAgent = resolveAgent(raw.defaultAgent).id;
  }
  if (raw.network != null) {
    if (!NETWORKS[raw.network]) throw new UsageError(`config.json: network must be one of ${NETWORK_ORDER.join(', ')}`);
    cfg.network = raw.network;
  }
  if (raw.resources != null) {
    if (!RESOURCES[raw.resources]) throw new UsageError(`config.json: resources must be one of ${RESOURCE_ORDER.join(', ')}`);
    cfg.resources = raw.resources;
  }
  if (Array.isArray(raw.bookmarks)) cfg.bookmarks = raw.bookmarks.map(String);
  if (Array.isArray(raw.maskPatterns)) cfg.maskPatterns = raw.maskPatterns.map(String);
  return cfg;
}

/**
 * Change config.json from the menus without touching what was written by
 * hand: the file is read, `change` edits it, and the whole result is written
 * back — through a temporary file, so a broken write cannot lose the settings.
 * A file that is not valid JSON is refused, never overwritten. Returns what
 * was written.
 */
function updateConfig(change) {
  const raw = readJson(CONFIG_FILE) || {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new UsageError('config.json must hold a JSON object.');
  const next = { ...raw };
  change(next);
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  const temporary = `${CONFIG_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`);
  fs.renameSync(temporary, CONFIG_FILE);
  return next;
}

function loadLastRun() {
  const raw = readJson(LAST_RUN_FILE);
  return raw && typeof raw === 'object' ? raw : null;
}

function saveLastRun(session) {
  writeJson(LAST_RUN_FILE, {
    agent: session.agent,
    mode: session.mode,
    network: session.network,
    resources: session.resources,
    ephemeralHome: session.ephemeralHome,
    agentArgs: session.agentArgs,
    primary: session.primaryMount ? session.primaryMount.host : null,
    mounts: session.mounts.map((m) => ({ host: m.host, ro: !!m.ro })),
    hide: session.hide,
    unhidden: session.unhidden,
    enforced: session.enforced,
  });
}

/** Most-recently-used folders for the browser's quick-jump row. */
function loadRecentFolders() {
  const raw = readJson(RECENT_FOLDERS_FILE);
  return Array.isArray(raw) ? raw.filter((p) => typeof p === 'string') : [];
}

function pushRecentFolders(hosts) {
  const seen = new Set();
  const merged = [];
  for (const p of [...hosts, ...loadRecentFolders()]) {
    const key = process.platform === 'win32' ? p.toLowerCase() : p;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(p);
    if (merged.length >= 8) break;
  }
  writeJson(RECENT_FOLDERS_FILE, merged);
}

// -------------------------------------------------------------- resources ---

// A unit is required: in Compose a bare number means bytes, which is never
// what someone typing "--memory 4" means.
function parseMemory(value) {
  const m = /^(\d+(?:\.\d+)?)([kmg])b?$/i.exec(String(value).trim());
  if (!m) throw new UsageError(`--memory expects a size with a unit, like 512m, 4g or 16g (got "${value}")`);
  return `${m[1]}${m[2].toLowerCase()}`;
}

function prettyMemory(value) {
  const m = /^(\d+(?:\.\d+)?)([kmg])$/.exec(value);
  return `${m[1]} ${ { k: 'KB', m: 'MB', g: 'GB' }[m[2]] }`;
}

function resourcesFor({ res, cpus, memory, pids } = {}) {
  const base = RESOURCES[res || 'standard'];
  if (!base) throw new UsageError(`--res expects one of ${RESOURCE_ORDER.join(', ')} (got "${res}")`);
  const out = { ...base };
  if (cpus != null) {
    const n = Number(cpus);
    if (!(n > 0)) throw new UsageError(`--cpus expects a positive number (got "${cpus}")`);
    out.cpus = n;
  }
  if (memory != null) out.memory = parseMemory(memory);
  if (pids != null) {
    const n = Number(pids);
    if (!Number.isInteger(n) || n < 16) throw new UsageError(`--pids expects an integer of at least 16 (got "${pids}")`);
    out.pids = n;
  }
  out.detail = `${out.cpus} CPU${out.cpus === 1 ? '' : 's'} · ${prettyMemory(out.memory)} RAM · ${out.pids} processes`;
  return out;
}

// ----------------------------------------------------------------- session --

function sessionId(agentId, date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
  return `${stamp}-${agentId}`;
}

/** Split an "extra arguments" string the way a shell would (quotes respected). */
function splitArgs(text) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(text || '').trim()))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/**
 * Finalize a plan into a runnable session. `plan.mounts` is a list of
 * { host, ro }; nested and duplicate folders are dropped (reported in
 * `session.dropped`) and every remaining folder gets a /workspace target.
 * `found` is the result of discoverSecrets(); with plan.hide (default) the
 * entries its rules hide are covered (see renderSession), minus the host
 * paths in plan.unhidden, plus those in plan.enforced (kept by a rule, but
 * switched back to hidden in the review).
 */
function buildSession(plan, { gitEnv = [], found = null, date = new Date() } = {}) {
  const agent = resolveAgent(plan.agent);
  if (!agent) throw new UsageError(`Unknown agent "${plan.agent}". Choose one of: ${Object.keys(AGENTS).join(', ')}`);
  if (!Array.isArray(plan.mounts) || plan.mounts.length === 0) {
    throw new UsageError('Choose at least one folder to mount.');
  }
  if (!NETWORKS[plan.network]) throw new UsageError(`Network mode must be one of ${NETWORK_ORDER.join(', ')}`);

  const { kept, dropped } = collapseNested(plan.mounts);
  assignTargets(kept);
  const rw = kept.filter((m) => !m.ro);
  const chosen = plan.primary && kept.find((m) => !m.ro && samePath(m.host, plan.primary));
  const primaryMount = chosen || rw[0] || kept[0];
  const hide = plan.hide !== false;
  const unhidden = hide ? plan.unhidden || [] : [];
  const enforced = hide ? plan.enforced || [] : [];
  const masks = hide && found ? computeMasks(kept, hiddenEntries(found.found, { unhidden, enforced })) : [];
  const id = sessionId(agent.id, date);

  return {
    id,
    project: `sab-${id}`,
    agent: agent.id,
    service: agent.service,
    mode: plan.mode === 'shell' ? 'shell' : 'run',
    mounts: kept,
    dropped,
    primaryMount,
    primary: primaryMount.target,
    network: plan.network,
    resources: plan.resources,
    ephemeralHome: !!plan.ephemeralHome,
    agentArgs: Array.isArray(plan.agentArgs) ? plan.agentArgs : splitArgs(plan.agentArgs),
    gitEnv,
    hide,
    unhidden,
    enforced,
    masks,
    found,
    file: path.join(SESSIONS_DIR, `${id}.yml`),
    envFile: path.join(SECRETS_DIR, agent.envFile),
  };
}

const q = (value) => JSON.stringify(String(value));

/** The per-session compose override: only what was explicitly chosen. */
function renderSession(s) {
  const L = [];
  L.push(`# Generated by safeagentbox — session ${s.id}. Safe to inspect; not meant to be edited.`);
  L.push('# Adds ONLY to the locked-down defaults in docker-compose.yml:');
  L.push(`#   network=${s.network}  cpus=${s.resources.cpus}  memory=${s.resources.memory}  pids=${s.resources.pids}`);
  L.push('# Every mount below is a folder approved for this session (read_only: true = the agent cannot modify it).');
  L.push('services:');
  L.push(`  ${s.service}:`);

  if (s.network !== 'off') {
    // The base file is closed (network_mode: none); a session opens exactly
    // one route: straight out, or only via the allowlist proxy.
    L.push('    network_mode: !reset null');
    L.push('    networks:');
    for (const n of s.network === 'allowlist' ? ['sandbox'] : ['egress']) L.push(`      - ${n}`);
    if (s.network === 'allowlist') {
      L.push('    depends_on:');
      L.push('      proxy:');
      L.push('        condition: service_healthy');
    }
  }

  L.push(`    working_dir: ${q(s.primary)}`);
  L.push(`    cpus: ${s.resources.cpus}`);
  L.push(`    mem_limit: ${s.resources.memory}`);
  L.push(`    pids_limit: ${s.resources.pids}`);

  const env = {};
  if (s.network === 'allowlist') {
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) env[k] = PROXY_URL;
    for (const k of ['NO_PROXY', 'no_proxy']) env[k] = 'localhost,127.0.0.1,::1';
    // Make Node's built-in fetch honour the proxy variables too.
    env.NODE_USE_ENV_PROXY = '1';
  }
  s.gitEnv.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  if (s.gitEnv.length) env.GIT_CONFIG_COUNT = String(s.gitEnv.length);
  if (Object.keys(env).length) {
    L.push('    environment:');
    for (const [k, v] of Object.entries(env)) L.push(`      ${k}: ${q(v)}`);
  }

  if (s.envFile && fs.existsSync(s.envFile)) {
    L.push('    env_file:');
    L.push(`      - path: ${q(toPosix(s.envFile))}`);
    L.push('        required: true');
  }

  L.push('    volumes:');
  for (const m of s.mounts) {
    L.push('      - type: bind', `        source: ${q(toPosix(m.host))}`, `        target: ${q(m.target)}`);
    if (m.ro) L.push('        read_only: true');
    L.push('        bind:', '          create_host_path: false');
  }
  // Hidden secret files: an empty file bound read-only over each one, so the
  // agent reads nothing and cannot write (the kernel answers "read-only").
  const hiddenFiles = s.masks.filter((m) => m.kind === 'file');
  if (hiddenFiles.length) {
    L.push('      # Hidden files: covered by an empty, read-only file.');
    for (const m of hiddenFiles) {
      L.push('      - type: bind', `        source: ${q(toPosix(MASK_SOURCE))}`, `        target: ${q(m.target)}`, '        read_only: true', '        bind:', '          create_host_path: false');
    }
  }
  if (s.ephemeralHome) {
    // Anonymous volume in place of the agent's named one; removed with the container.
    L.push('      - type: volume', `        target: ${q('/home/agent')}`);
  }
  // Hidden folders: an empty, read-only in-memory folder over each one.
  const hiddenDirs = s.masks.filter((m) => m.kind === 'dir');
  if (hiddenDirs.length) {
    L.push('    # Hidden folders: empty and read-only for the agent.');
    L.push('    tmpfs:');
    for (const m of hiddenDirs) L.push(`      - ${q(`${m.target}:mode=0555,size=1m`)}`);
  }
  return `${L.join('\n')}\n`;
}

function writeSessionFile(s) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  fs.writeFileSync(s.file, renderSession(s));
  // Keep the folder tidy: only the most recent session files are kept.
  const files = fs
    .readdirSync(SESSIONS_DIR)
    .filter((f) => f.endsWith('.yml'))
    .map((f) => ({ f, m: fs.statSync(path.join(SESSIONS_DIR, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  for (const old of files.slice(25)) fs.unlinkSync(path.join(SESSIONS_DIR, old.f));
  return s.file;
}

// ---------------------------------------------------------------- commands --

function composeArgs(s, ...rest) {
  const args = ['compose', '--project-directory', TOOL_DIR, '-f', BASE_COMPOSE, '-f', s.file, '-p', s.project];
  if (s.network === 'allowlist') args.push('--profile', 'egress');
  return [...args, ...rest];
}

/** The container command: the agent itself, a shell, or passed-through args. */
function containerCommand(s) {
  if (s.mode === 'shell') return ['bash', ...s.agentArgs];
  if (s.agentArgs.length) return [AGENTS[s.agent].command, ...s.agentArgs];
  return []; // the service's own default command
}

/**
 * `compose run [OPTIONS] SERVICE [COMMAND] [ARGS]`. Everything goes after a
 * `--` so no agent argument is ever parsed as a Compose flag: Compose takes
 * the first token as the service and the rest as the container command.
 */
function runArgs(s) {
  return composeArgs(s, 'run', '--rm', '--', s.service, ...containerCommand(s));
}

/** Same as runArgs but without `--rm`, for stopping a session's leftovers. */
function downArgs(s) {
  return composeArgs(s, 'down', '--remove-orphans');
}

function quoteArg(a) {
  const s = String(a);
  return /[\s"^&|<>()$`';]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
}

function displayCommand(args) {
  return ['docker', ...args].map(quoteArg).join(' ');
}

// ------------------------------------------------------------------- view ---

function networkOf(id) {
  return NETWORKS[id] || NETWORKS.full;
}

function resourceOf(id) {
  return RESOURCES[id] || RESOURCES.standard;
}

/** Rows for the plan/summary table. */
function planRows(s) {
  const agent = AGENTS[s.agent];
  const rows = [
    ['Agent', s.mode === 'shell' ? 'bash shell' : `${agent.title}${s.agentArgs.length ? `  +  ${s.agentArgs.join(' ')}` : ''}`],
    ['Network', `${NETWORKS[s.network].label} — ${NETWORKS[s.network].detail}`],
    ['Limits', s.resources.detail],
    [
      'Home',
      s.ephemeralHome ? 'temporary — wiped when the session ends' : `${agent.homeVolume}  (kept between runs)`,
    ],
    ['Starts in', s.primaryMount.ro ? `${s.primary}  (read-only folder)` : s.primary],
  ];
  // What happens to the secret-looking files: the hidden ones, and any that
  // stay readable on purpose, so the plan never hides an exposure.
  if (s.found && s.found.found.length) {
    const covered = new Set(s.masks.map((m) => m.host));
    const hidden = s.found.found.filter((f) => covered.has(f.host));
    const rel = (f) => toPosix(path.relative(f.mountHost, f.host));
    if (hidden.length) {
      const files = hidden.filter((f) => f.kind === 'file').length;
      const dirs = hidden.length - files;
      const what = [
        files && `${files} file${files === 1 ? '' : 's'}`,
        dirs && `${dirs} folder${dirs === 1 ? '' : 's'}`,
      ].filter(Boolean).join(' and ');
      rows.push(['Hidden', `${what}, e.g. ${hidden.slice(0, 3).map(rel).join(', ')} — empty and read-only for the agent`]);
    } else {
      const n = s.found.found.length;
      rows.push(['Hidden', `none — ${n} secret-looking file${n === 1 ? ' is' : 's are'} readable by the agent`]);
    }
    const visible = s.found.found.filter((f) => !covered.has(f.host));
    if (visible.length) rows.push(['Readable', `${visible.map(rel).join(', ')} — kept visible on purpose`]);
  }
  // Shown the way the data folder lists it ("secrets/claude.env"), wherever that folder is.
  if (s.envFile && fs.existsSync(s.envFile)) rows.push(['API keys', `${path.relative(DATA_DIR, s.envFile)}  (passed to ${agent.title} only)`]);
  return rows;
}

function mountRows(s) {
  return s.mounts.map((m) => ({
    marker: samePath(m.host, s.primaryMount.host) ? '*' : ' ',
    mode: m.ro ? 'ro' : 'rw',
    target: m.target,
    host: m.host,
  }));
}

function droppedLines(s) {
  return s.dropped.map((d) => `${shortName(d.entry.host)} (${d.reason})`);
}

module.exports = {
  TOOL_DIR,
  BASE_COMPOSE,
  DATA_DIR,
  pickDataDir,
  CONFIG_FILE,
  STATE_DIR,
  SESSIONS_DIR,
  SECRETS_DIR,
  MASK_SOURCE,
  IMAGE,
  PROXY_IMAGE,
  MIN_COMPOSE,
  NETWORKS,
  NETWORK_ORDER,
  NET_DEFS,
  RESOURCES,
  RESOURCE_ORDER,
  UsageError,
  loadConfig,
  updateConfig,
  loadLastRun,
  saveLastRun,
  loadRecentFolders,
  pushRecentFolders,
  resourcesFor,
  splitArgs,
  sessionId,
  buildSession,
  renderSession,
  writeSessionFile,
  composeArgs,
  containerCommand,
  runArgs,
  downArgs,
  displayCommand,
  planRows,
  mountRows,
  droppedLines,
};
