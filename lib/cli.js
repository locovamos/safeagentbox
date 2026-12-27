'use strict';

// safeagentbox command line.

const fs = require('fs');
const path = require('path');
const { AGENTS, listAgents, resolveAgent } = require('./agents');
const { buildJumps, pickFolders } = require('./browser');
const {
  BASE_COMPOSE,
  CONFIG_FILE,
  DATA_DIR,
  IMAGE,
  MASK_SOURCE,
  MIN_COMPOSE,
  NET_DEFS,
  NETWORKS,
  NETWORK_ORDER,
  PROXY_IMAGE,
  RESOURCES,
  SECRETS_DIR,
  TOOL_DIR,
  UsageError,
  buildSession,
  displayCommand,
  downArgs,
  droppedLines,
  loadConfig,
  loadLastRun,
  loadRecentFolders,
  mountRows,
  planRows,
  pushRecentFolders,
  renderSession,
  resourcesFor,
  runArgs,
  saveLastRun,
  updateConfig,
  writeSessionFile,
} = require('./compose');
const {
  DockerError,
  composeVersion,
  docker,
  dockerIgnoringMissing,
  ensureNetwork,
  explainFailure,
  imageInfo,
  listContainers,
  listVolumes,
  networkInfo,
  serverInfo,
  ensureVolume,
  versionAtLeast,
  COMPOSE_HINT,
} = require('./docker');
const { firstWritable, planInteractively } = require('./flows');
const { collectGitSettings } = require('./hostgit');
const { IS_WIN, canonicalDir, isAncestorOrEqual, probeDrives, protectedReason, samePath, toPosix } = require('./paths');
const { DEFAULT_PATTERNS, compileRule, compileRules, literalRule, markTracked } = require('./masks');
const scanner = require('./scanner');
const { Cancelled, IO, middle, select } = require('./ui');

const pkg = require('../package.json');
const VERSION = pkg.version;
const NAME = pkg.name;
const COMMANDS = ['run', 'shell', 'build', 'update', 'list', 'stop', 'clean', 'doctor', 'help', 'version'];

// ------------------------------------------------------------------ parsing --

function parseArgs(argv) {
  const o = {
    agent: null,
    rw: [],
    ro: [],
    network: null,
    res: null,
    cpus: null,
    memory: null,
    pids: null,
    primary: null,
    yes: false,
    dryRun: false,
    build: true,
    pull: false,
    allowProtected: false,
    ephemeralHome: false,
    useLast: false,
    all: false,
    verbose: false,
    help: false,
    version: false,
    command: null,
    folders: [],
    agentArgs: [],
    hide: [],
    keep: [],
    noHide: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      o.agentArgs = argv.slice(i + 1);
      break;
    }
    if (a.length > 1 && a.startsWith('-')) {
      const eq = a.indexOf('=');
      const name = eq >= 0 ? a.slice(0, eq) : a;
      const inline = eq >= 0 ? a.slice(eq + 1) : null;
      const take = () => {
        if (inline !== null) return inline;
        if (i + 1 >= argv.length) throw new UsageError(`Option ${name} needs a value.`);
        return argv[++i];
      };
      if (name === '-a' || name === '--agent') o.agent = take();
      else if (name === '--rw') o.rw.push(take());
      else if (name === '--ro') o.ro.push(take());
      else if (name === '--net' || name === '--network') o.network = take();
      else if (name === '--res' || name === '--resources') o.res = take();
      else if (name === '--cpus') o.cpus = take();
      else if (name === '--memory') o.memory = take();
      else if (name === '--pids') o.pids = take();
      else if (name === '--cwd' || name === '--primary') o.primary = take();
      else if (name === '-y' || name === '--yes') o.yes = true;
      else if (name === '-n' || name === '--dry-run') o.dryRun = true;
      else if (name === '--no-build') o.build = false;
      else if (name === '--pull') o.pull = true;
      else if (name === '--allow-protected') o.allowProtected = true;
      else if (name === '--ephemeral-home') o.ephemeralHome = true;
      else if (name === '--hide') o.hide.push(take());
      else if (name === '--keep') o.keep.push(take());
      else if (name === '--no-hide') o.noHide = true;
      else if (name === '-l' || name === '--last') o.useLast = true;
      else if (name === '--all') o.all = true;
      else if (name === '--verbose') o.verbose = true;
      else if (name === '-h' || name === '--help') o.help = true;
      else if (name === '-v' || name === '--version') o.version = true;
      else throw new UsageError(`Unknown option "${name}". Run "safeagentbox help" to see all options.`);
      continue;
    }
    // A leading bare word that names a command is the command (a folder with
    // such a name can be given as ".\build" or via --rw).
    if (!o.command && COMMANDS.includes(a)) {
      o.command = a;
      continue;
    }
    o.folders.push(a);
  }
  return o;
}

const HELP = `
safeagentbox ${VERSION} — run coding agents in a locked-down Docker sandbox

Usage:
  safeagentbox [run] [options] [folder ...] [-- <agent arguments>]
  safeagentbox shell [options] [folder ...] [-- <command>]
  safeagentbox build | update        build (or rebuild) the sandbox images
  safeagentbox list                  running sessions and agent home volumes
  safeagentbox stop   [session]      stop a running session (--all: every one)
  safeagentbox clean  [session]      remove leftover stopped containers
  safeagentbox doctor                check Docker, images, networks, terminal, your files
  safeagentbox help | version

With no options it starts an interactive menu: choose the agent, browse and
mark folders, review the settings, start. Only the folders you mark are
visible inside the sandbox; everything else on this computer is not. Files
inside them that look like secrets (.env, *.pem, keys, credentials) are hidden
from the agent by default: it sees them empty and read-only. Each one is
listed before anything starts, and "Review hidden files" lets you decide per file.
More rules — a name, a path or a regular expression — are written in the menu
under "Hide rules", or given with --hide. Esc goes back one step on every screen.

Options (run / shell):
  -a, --agent <id>        claude | kimi | opencode | pi
  folder, --rw <folder>   a folder the agent may read AND write
      --ro <folder>       a folder the agent can only read
      --cwd <folder>      writable folder the agent starts in (default: first)
  -l, --last              reuse the agent, folders and settings of the last run
      --net <mode>        full | allowlist | off        (default: full)
      --res <profile>     light | standard | heavy      (default: standard)
      --cpus <n>  --memory <4g>  --pids <n>             override the profile
      --ephemeral-home    do not use the agent's saved login/settings; keep nothing
      --hide <pattern>    also hide files (repeatable): a name at any depth, a path with a
                          slash, or re:<regex>, e.g. --hide *.kdbx  --hide "re:\\.p12$"
      --keep <pattern>    leave matching files readable (repeatable), e.g. --keep .env;
                          the plan then lists them under "Readable"
      --no-hide           hide nothing: .env files and keys stay readable by the agent
  -y, --yes               no menus: use the given flags and defaults
  -n, --dry-run           print the session file and docker command, run nothing
      --no-build          fail instead of building a missing image
      --pull              pull the base images when building
      --allow-protected   allow mounting locations that are refused by default
      --verbose           also print the docker command, and error details
  -h, --help   -v, --version

  --network, --resources and --primary are long names of --net, --res and --cwd.

Examples:
  safeagentbox                              interactive
  safeagentbox D:\\code\\myproject            this folder, then pick the agent
  safeagentbox -a kimi D:\\code\\app --ro D:\\docs
  safeagentbox --last                       run the previous session's setup again
  safeagentbox -a opencode . -- --auto      pass --auto to opencode
  safeagentbox shell D:\\code\\myproject     plain bash inside the same sandbox
  safeagentbox -a claude -n D:\\code\\app    show what would be run
`;

// ------------------------------------------------------------------- helpers --

function mustBeFolder(input) {
  try {
    return canonicalDir(input);
  } catch (err) {
    throw new UsageError(err.message);
  }
}

function agentId(input) {
  const agent = resolveAgent(input);
  if (!agent) throw new UsageError(`Unknown agent "${input}". Choose one of: ${Object.keys(AGENTS).join(', ')}.`);
  return agent.id;
}

function networkId(input) {
  if (!NETWORKS[input]) throw new UsageError(`Network mode must be one of ${NETWORK_ORDER.join(', ')} (got "${input}").`);
  return input;
}

function enforceGuardrails(mounts, opts, io) {
  const t = io.t;
  const refused = mounts
    .map((m) => ({ m, reason: protectedReason(m.host, { toolDir: TOOL_DIR, dataDir: DATA_DIR }) }))
    .filter((x) => x.reason);
  if (!refused.length) return;
  const list = refused.map(({ m, reason }) => `    ${m.host}\n        ${reason}`).join('\n');
  if (!opts.allowProtected) {
    throw new UsageError(
      `Refusing to mount:\n${list}\n  These hold credentials or cover far more than one project.\n  Pass --allow-protected to override.`,
    );
  }
  io.line(t.paint('WARNING: --allow-protected. The agent will be able to read these:', '31'));
  for (const { m } of refused) io.line(t.paint(`    ${m.host}`, '31'));
}

/**
 * The rules that decide which files inside the mounted folders are hidden:
 * the built-in list, extra patterns from config.json, then --hide/--keep.
 * A bare name matches at any depth, a pattern with a slash is relative to the
 * mounted folder, "re:<regex>" is a regular expression for that path, and an
 * existing path is taken literally. Rules written in the menus (`added`, see
 * ruleInterface) are always patterns: they are never taken for a path that
 * happens to exist next to the launcher.
 */
function secretRules(opts, config, mounts, added = {}) {
  const extra = Array.isArray(config.maskPatterns) ? config.maskPatterns : [];
  let rules;
  try {
    rules = compileRules([...DEFAULT_PATTERNS, ...extra]);
  } catch (err) {
    throw new UsageError(`config.json, maskPatterns: ${err.message}`);
  }
  // A rule added for one run. A --keep pattern exposes a secret on purpose
  // (unlike a "!pattern" above, which says "not a secret"), so the file stays
  // listed in the plan as readable. quiet=false is what makes it listed.
  const add = (args, keep) => {
    const flag = keep ? '--keep' : '--hide';
    for (const raw of args) {
      const isPath = /^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('\\\\') || (!/[*?]/.test(raw) && fs.existsSync(raw));
      if (!isPath) {
        try {
          rules.push(keep ? compileRule(`!${raw}`, undefined, false) : compileRule(raw));
        } catch (err) {
          throw new UsageError(`${flag}: ${raw}: ${err.message}`);
        }
        continue;
      }
      let real;
      try {
        real = fs.realpathSync.native(raw);
      } catch {
        throw new UsageError(`${flag}: not found: ${raw}`);
      }
      const mount = mounts.find((m) => isAncestorOrEqual(m.host, real));
      if (mount && samePath(mount.host, real)) {
        throw new UsageError(`${flag}: ${raw} is a whole mounted folder. Name a file or folder inside it.`);
      }
      if (!mount) throw new UsageError(`${flag}: ${raw} is not inside one of the mounted folders.`);
      rules.push(literalRule(toPosix(path.relative(mount.host, real)), keep));
    }
  };
  add(opts.hide, false);
  add(opts.keep, true);
  const addWritten = (list, keep) => {
    for (const raw of list || []) {
      try {
        rules.push(keep ? compileRule(`!${raw}`, undefined, false) : compileRule(raw));
      } catch (err) {
        throw new UsageError(`hide rule: ${raw}: ${err.message}`);
      }
    }
  };
  addWritten(added.hide, false);
  addWritten(added.keep, true);
  return rules;
}

/**
 * What the "Hide rules" screen works with: the rules that are not built in,
 * where each comes from, and how to add or remove one. Rules written here for
 * one run are kept apart from the --hide/--keep flags (see secretRules).
 */
function ruleInterface(opts, config) {
  const added = { hide: [], keep: [] }; // written in the menus, for this run
  const inputs = () => [
    ...(Array.isArray(config.maskPatterns) ? config.maskPatterns : []).map((input) => ({ input, source: 'config' })),
    ...opts.hide.map((input) => ({ input, source: 'run' })),
    ...opts.keep.map((input) => ({ input, source: 'run' })),
    ...added.hide.map((input) => ({ input, source: 'run' })),
    ...added.keep.map((input) => ({ input, source: 'run' })),
  ];
  return {
    added,
    compiled: (mounts) => secretRules(opts, config, mounts, added),
    list: (mounts) => {
      // secretRules() compiles the inputs above, in this order, after the built-in list.
      const rules = secretRules(opts, config, mounts, added).slice(DEFAULT_PATTERNS.length);
      const mine = inputs();
      return rules.map((r, i) => ({ ...mine[i], raw: r.raw, negate: r.negate, quiet: r.quiet }));
    },
    add: (pattern, { keep = false, persist = false } = {}) => {
      compileRule(keep ? `!${pattern}` : pattern); // refuses an invalid expression before anything is stored
      if (persist) {
        const stored = keep ? `!${pattern}` : pattern;
        config.maskPatterns = updateConfig((c) => {
          const list = Array.isArray(c.maskPatterns) ? c.maskPatterns.map(String) : [];
          c.maskPatterns = list.includes(stored) ? list : [...list, stored];
        }).maskPatterns;
        return;
      }
      (keep ? added.keep : added.hide).push(pattern);
    },
    remove: ({ input, source }) => {
      if (source === 'config') {
        config.maskPatterns = updateConfig((c) => {
          c.maskPatterns = (Array.isArray(c.maskPatterns) ? c.maskPatterns : []).filter((p) => p !== input);
        }).maskPatterns;
        return;
      }
      for (const list of [opts.hide, opts.keep, added.hide, added.keep]) {
        const at = list.indexOf(input);
        if (at >= 0) list.splice(at, 1);
      }
    },
  };
}

/** The previous run as it was, folders included. The review screen still shows it first. */
function fromLastRun(last) {
  const id = last.resources && (RESOURCES[last.resources.id] ? last.resources.id : RESOURCES[last.resources] ? last.resources : null);
  const plan = {
    agent: agentId(last.agent),
    mounts: last.mounts.map((m) => ({ host: mustBeFolder(m.host), ro: !!m.ro })),
    primary: last.primary || null,
    ephemeralHome: !!last.ephemeralHome,
    agentArgs: Array.isArray(last.agentArgs) ? last.agentArgs : [],
    hide: last.hide !== false,
    unhidden: Array.isArray(last.unhidden) ? last.unhidden : [],
    enforced: Array.isArray(last.enforced) ? last.enforced : [],
  };
  if (NETWORKS[last.network]) plan.network = last.network;
  if (id) plan.resources = id;
  return plan;
}

/** Bookmarks are the folder browser's own jump targets; they live in config.json. */
function toggleBookmark(dir, config) {
  const has = config.bookmarks.some((b) => samePath(b, dir));
  try {
    config.bookmarks = updateConfig((c) => {
      const list = Array.isArray(c.bookmarks) ? c.bookmarks.map(String) : [];
      c.bookmarks = has ? list.filter((b) => !samePath(b, dir)) : [...list, dir];
    }).bookmarks;
  } catch (err) {
    return { error: true, message: `Not bookmarked: ${err.message}` };
  }
  return { bookmarks: config.bookmarks, message: has ? `Bookmark removed for ${middle(dir, 60)}.` : `Bookmarked ${middle(dir, 60)}: it is in the Jump row from now on.` };
}

/** The agent, network mode and limits chosen in the review become the defaults. */
function saveDefaults(plan, config) {
  try {
    const next = updateConfig((c) => {
      c.defaultAgent = plan.agent;
      c.network = plan.network;
      c.resources = plan.resources;
    });
    Object.assign(config, { defaultAgent: next.defaultAgent, network: next.network, resources: next.resources });
    return `Saved in config.json as your defaults: ${AGENTS[plan.agent].title}, ${NETWORKS[plan.network].label.toLowerCase()}, ${RESOURCES[plan.resources].label.toLowerCase()}.`;
  } catch (err) {
    return `Not saved: ${err.message}`;
  }
}

function ensureMaskSource() {
  // The cover for hidden files: always exactly empty.
  fs.mkdirSync(path.dirname(MASK_SOURCE), { recursive: true });
  fs.writeFileSync(MASK_SOURCE, '');
}

function printPlan(io, s) {
  const t = io.t;
  const bar = t.paint('│', '2');
  io.line(t.paint('┌─ safeagentbox', '1'));
  for (const [label, value] of planRows(s)) io.line(`${bar} ${label.padEnd(10)}${value}`);
  io.line(`${bar} Mounts`);
  for (const m of mountRows(s)) {
    const mode = m.mode === 'ro' ? t.paint('ro', '33') : t.paint('rw', '32');
    io.line(`${bar}   ${mode} ${m.marker} ${m.target.padEnd(34)}${t.paint(`← ${m.host}`, '2')}`);
    const hidden = s.masks.filter((x) => x.mountTarget === m.target);
    for (const h of hidden.slice(0, 5)) {
      io.line(`${bar}   ${' '.repeat(7)}hides  ${h.rel}${h.tracked ? t.paint('   (tracked by git)', '33') : ''}`);
    }
    if (hidden.length > 5) io.line(`${bar}   ${' '.repeat(7)}… and ${hidden.length - 5} more`);
    // Secret-looking files that stay readable (kept on purpose, or hiding is
    // off) are listed too: the plan must show an exposure, not just a cover.
    for (const f of (s.found ? s.found.found : [])) {
      if (f.mountHost !== m.host || hidden.some((x) => samePath(x.host, f.host))) continue;
      io.line(`${bar}   ${' '.repeat(7)}${t.paint(`shows  ${toPosix(path.relative(f.mountHost, f.host))}`, '33')}`);
    }
  }
  io.line(t.paint(`└─ session ${s.id}`, '2'));
  for (const line of droppedLines(s)) io.line(t.paint(`  Not mounted: ${line}`, '33'));
  const tracked = s.masks.filter((x) => x.tracked);
  if (tracked.length) {
    const names = tracked.map((x) => x.rel).join(', ');
    io.line(t.paint(`  Note: ${names} ${tracked.length === 1 ? 'is' : 'are'} tracked by git: the content is still in the repository history, and git will report ${tracked.length === 1 ? 'it' : 'them'} as modified.`, '33'));
  }
  if (s.found && s.found.truncated) {
    io.line(t.paint('  Note: the scan for secret files stopped early in a very large folder; add paths with --hide if something was missed.', '33'));
  }
  for (const l of s.found ? s.found.links : []) io.line(t.paint(`  Not hidden, it is a link: ${l.host}`, '33'));
}

async function checkDocker() {
  const info = await serverInfo();
  const version = await composeVersion();
  if (!versionAtLeast(version, MIN_COMPOSE)) {
    throw new DockerError(`Docker Compose ${version} is too old. safeagentbox needs ${MIN_COMPOSE} or newer. ${COMPOSE_HINT}`);
  }
  return { info, compose: version };
}

// A fixed project name for builds: left to itself, Compose would name the
// build (and label the images) after the folder this tool happens to sit in.
const BUILD_BASE = ['compose', '--project-directory', TOOL_DIR, '-p', NAME, '-f', BASE_COMPOSE];

async function buildImage(args, what, io) {
  io.line(io.t.paint(`Building the ${what} image (first time only; a few minutes)...`, '2'));
  const r = await docker([...BUILD_BASE, ...args], { stdio: 'inherit' });
  if (r.code !== 0) throw new DockerError(`Building the ${what} image failed.`, { detail: explainFailure(r) });
}

async function ensureImages(s, opts, io) {
  const missing = [];
  if (!(await imageInfo(IMAGE))) missing.push(['sandbox', ['build', ...(opts.pull ? ['--pull'] : []), s.service]]);
  if (s.network === 'allowlist' && !(await imageInfo(PROXY_IMAGE))) {
    missing.push(['egress proxy', ['--profile', 'egress', 'build', ...(opts.pull ? ['--pull'] : []), 'proxy']]);
  }
  if (!missing.length) return;
  if (!opts.build) throw new DockerError('A sandbox image is not built yet. Run `safeagentbox build` first.');
  if (io.interactive) {
    const go = await select(io, {
      title: ' The sandbox image is not built yet. Build it now?',
      intro: [' First time only: downloads Node and the four agents (about 1.3 GB).', ''],
      items: [
        { value: true, label: 'Yes, build now' },
        { value: false, label: 'No, exit' },
      ],
      hint: 'Enter select · Ctrl-C quit',
    });
    if (!go) throw new Cancelled();
  } else {
    io.line(`The ${missing.map((m) => m[0]).join(' and ')} image is missing; building it...`);
  }
  for (const [what, args] of missing) await buildImage(args, what, io);
}

async function latestVersion(npmPackage) {
  const url = `https://registry.npmjs.org/${encodeURIComponent(npmPackage)}/latest`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    const body = await res.json();
    return typeof body.version === 'string' ? body.version : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ commands --

async function cmdRun(opts, io, mode) {
  const config = loadConfig();
  const last = opts.useLast ? loadLastRun() : null;
  if (opts.useLast && !last) throw new UsageError('There is no previous run to repeat (state/last-run.json not found).');
  // For the menus: the previous run, offered again as it was. A file that
  // cannot be read is simply not offered.
  let remembered = last;
  if (!remembered && io.interactive && !opts.yes) {
    try {
      remembered = loadLastRun();
    } catch {
      remembered = null;
    }
  }

  // Folders given on the command line are resolved now, so typos fail early.
  const cliMounts = [];
  for (const f of [...opts.folders, ...opts.rw]) cliMounts.push({ host: mustBeFolder(f), ro: false });
  for (const f of opts.ro) cliMounts.push({ host: mustBeFolder(f), ro: true });

  let plan;
  const lastResources = last && last.resources && last.resources.id ? last.resources : null;
  // Which files inside the mounted folders are hidden from the agent.
  const hideDefault = !opts.noHide && !(last && last.hide === false);
  const unhiddenDefault = last && Array.isArray(last.unhidden) ? last.unhidden : [];
  const enforcedDefault = last && Array.isArray(last.enforced) ? last.enforced : [];
  const rules = ruleInterface(opts, config);
  // The marked folders are read in another thread (see scanner.js), with a
  // time budget: a rule that takes forever on some file name, or a disk that
  // does not answer, is reported instead of freezing the menus.
  const scan = (mounts, list) => scanner.scan(mounts, list);
  const rescan = (mounts) => scan(mounts, secretRules(opts, config, mounts, rules.added));
  if (io.interactive && !opts.yes) {
    const base = { mode, mounts: cliMounts, hide: hideDefault, unhidden: unhiddenDefault, enforced: enforcedDefault };
    if (opts.agent) base.agent = agentId(opts.agent);
    if (opts.network) base.network = networkId(opts.network);
    if (opts.res) base.resources = opts.res;
    else if (lastResources) base.resources = lastResources.id;
    if (opts.ephemeralHome || (last && last.ephemeralHome)) base.ephemeralHome = true;
    if (opts.agentArgs.length) base.agentArgs = opts.agentArgs;
    const recents = loadRecentFolders();
    // Which drives answer is asked now, off the main thread and with a time
    // limit each: the folder browser shows them as jump targets and protects
    // their roots, without ever waiting on a disconnected network drive.
    await probeDrives();
    plan = await io.withRaw(() =>
      planInteractively(
        io,
        {
          config,
          lastAgent: last ? last.agent : config.defaultAgent,
          lastRun: remembered,
          repeatLastRun: () => fromLastRun(remembered),
          pickFolders,
          rescan, // the folder browser's "N secret-looking files" line
          scan,
          allowProtected: opts.allowProtected,
          toolDir: TOOL_DIR,
          dataDir: DATA_DIR,
          start: process.cwd(),
          jumps: buildJumps({ start: process.cwd(), bookmarks: config.bookmarks, recents }),
          recents,
          rules,
          toggleBookmark: (dir) => toggleBookmark(dir, config),
          saveDefaults: (chosen) => saveDefaults(chosen, config),
        },
        base,
      ),
    );
  } else {
    const agent = resolveAgent(opts.agent || (last && last.agent) || config.defaultAgent);
    if (!agent) throw new UsageError(`Unknown agent "${opts.agent}". Choose one of: ${Object.keys(AGENTS).join(', ')}.`);
    let mounts = cliMounts;
    if (!mounts.length && last) mounts = last.mounts.map((m) => ({ host: mustBeFolder(m.host), ro: m.ro }));
    if (!mounts.length) {
      const example = IS_WIN ? 'D:\\code\\myproject' : '~/code/myproject';
      const gitBash = IS_WIN && process.env.MSYSTEM ? '\n  (No terminal was detected for the menus. In Git Bash run this from PowerShell or\n   Windows Terminal, or set SAFEAGENTBOX_FORCE_WINPTY=1.)' : '';
      throw new UsageError(`No folders given. Pass them as arguments:\n  safeagentbox -a claude ${example}${gitBash}`);
    }
    plan = {
      agent: agent.id,
      mode,
      mounts,
      network: networkId(opts.network || (last && last.network) || config.network),
      resources: opts.res || (lastResources && lastResources.id) || config.resources,
      ephemeralHome: opts.ephemeralHome || !!(last && last.ephemeralHome),
      agentArgs: opts.agentArgs,
      primary: firstWritable(mounts),
      hide: hideDefault,
      unhidden: unhiddenDefault,
      enforced: enforcedDefault,
    };
  }

  if (opts.primary) {
    const cwd = mustBeFolder(opts.primary);
    if (!plan.mounts.some((m) => !m.ro && samePath(m.host, cwd))) {
      throw new UsageError('--cwd must be one of the writable folders.');
    }
    plan.primary = cwd;
  }
  enforceGuardrails(plan.mounts, opts, io);
  if (!plan.found) plan.found = await rescan(plan.mounts);
  // The folders were not checked to the end: some secret may be unknown, so
  // nothing starts. (The menus say the same and refuse their Start button.)
  if (plan.found.error) {
    const rule = plan.found.slowRule ? ` Rule ${plan.found.slowRule} takes too long on the marked folders.` : '';
    throw new UsageError(`The marked folders could not be checked for secret-looking files: ${plan.found.error}.${rule}\nRemove that rule or unmark the folder that cannot be read, then try again.`);
  }
  // Per-file choices only apply to files that were actually found.
  const stillFound = (h) => plan.found.found.some((f) => samePath(f.host, h));
  plan.unhidden = (plan.unhidden || []).filter(stillFound);
  plan.enforced = (plan.enforced || []).filter(stillFound);
  // `plan.resources` is a profile id here; custom --cpus/--memory/--pids (or
  // the ones saved with --last, if the profile is unchanged) refine it.
  const tuning = lastResources && plan.resources === lastResources.id && !opts.res ? lastResources : {};
  plan.resources = resourcesFor({
    res: plan.resources,
    cpus: opts.cpus ?? tuning.cpus,
    memory: opts.memory ?? tuning.memory,
    pids: opts.pids ?? tuning.pids,
  });
  const session = buildSession(plan, { gitEnv: collectGitSettings(plan.primary || firstWritable(plan.mounts)), found: plan.found });
  if (session.masks.length) await markTracked(session.masks);

  const t = io.t;
  printPlan(io, session);
  if (session.mode === 'run') io.line(t.paint(`  ${AGENTS[session.agent].firstRun}`, '2'));
  if (opts.dryRun || opts.verbose) {
    io.line();
    io.line(displayCommand(runArgs(session)));
  }
  if (opts.dryRun) {
    io.line();
    io.line(renderSession(session));
    return 0;
  }

  await checkDocker();
  for (const n of NETWORKS[session.network].uses) await ensureNetwork(NET_DEFS[n]);
  if (!session.ephemeralHome) await ensureVolume(AGENTS[session.agent].homeVolume);
  await ensureImages(session, opts, io);
  if (session.masks.some((m) => m.kind === 'file')) ensureMaskSource();
  writeSessionFile(session);
  saveLastRun(session);
  pushRecentFolders(session.mounts.map((m) => m.host));
  io.line();

  const r = await docker(runArgs(session), { stdio: 'inherit', env: { SANDBOX_SESSION: session.id } });
  if (session.network === 'allowlist') {
    // The session's proxy is only needed while the agent runs.
    await docker(downArgs(session), { stdio: 'ignore' }).catch(() => {});
  }
  if (r.code !== 0) io.line(t.paint(`The session ended with exit code ${r.code}${r.signal ? ` (${r.signal})` : ''}.`, '33'));
  return r.code;
}

async function cmdBuild(opts, io, update) {
  await checkDocker();
  const args = [];
  if (update || opts.pull) args.push('--pull');
  if (update) {
    io.line('Looking up the latest agent versions...');
    for (const a of listAgents()) {
      const v = await latestVersion(a.npmPackage);
      if (v) {
        io.line(`  ${a.title.padEnd(12)} ${v}`);
        args.push('--build-arg', `${a.versionArg}=${v}`);
      } else {
        io.line(`  ${a.title.padEnd(12)} (registry unreachable, keeping the previous pin)`);
      }
    }
  }
  await buildImage(['build', ...args, 'claude'], 'sandbox', io);
  await buildImage(['--profile', 'egress', 'build', ...(update || opts.pull ? ['--pull'] : []), 'proxy'], 'egress proxy', io);
  io.line();
  io.line('Images are up to date:');
  io.line('  ' + IMAGE);
  io.line('  ' + PROXY_IMAGE);
  return 0;
}

async function cmdList(opts, io) {
  const t = io.t;
  const containers = await listContainers();
  const sessions = containers.filter((c) => c.agent !== 'proxy');
  const proxies = containers.filter((c) => c.agent === 'proxy');
  io.line('Sessions (a sandboxed session exists only while its agent runs):');
  if (!sessions.length) io.line(t.paint('  none', '2'));
  for (const c of sessions) {
    io.line(`  ${c.status.padEnd(24)} ${c.agent.padEnd(8)} ${c.session}`);
    if (c.running) io.line(t.paint(`      attach another terminal:  docker exec -it ${c.name} bash`, '2'));
  }
  for (const p of proxies) io.line(t.paint(`  ${p.status.padEnd(24)} egress proxy of ${p.session}`, '2'));
  io.line();
  io.line("Agents' home volumes (logins, settings, history):");
  const volumes = await listVolumes();
  for (const a of listAgents()) {
    io.line(volumes.includes(a.homeVolume) ? `  ${a.title.padEnd(12)} ${a.homeVolume}` : t.paint(`  ${a.title.padEnd(12)} not created yet`, '2'));
  }
  return 0;
}

async function cmdStop(opts, io, clean) {
  const all = await listContainers();
  const pool = opts.all ? all : all.filter((c) => (clean ? !c.running : c.running));
  const prefix = opts.folders[0];
  const wanted = prefix ? pool.filter((c) => c.session.startsWith(prefix)) : pool;
  if (!wanted.length) {
    io.line(clean ? 'Nothing to clean: no stopped sandbox containers.' : 'No running sandbox sessions.');
    return 0;
  }
  let chosen = wanted;
  if (!prefix && wanted.length > 1 && !opts.all) {
    if (!io.interactive || opts.yes) {
      throw new UsageError(`${wanted.length} match. Name one by its session id (see "safeagentbox list"), or pass --all.`);
    }
    const choice = await select(io, {
      title: clean ? ' Remove which stopped container?' : ' Stop which session?',
      items: wanted.map((c) => ({ value: c, label: `${c.session}  ${c.agent}`, detail: c.status })),
    });
    if (!choice) throw new Cancelled();
    chosen = [choice];
  }
  const ids = chosen.map((c) => c.id);
  const running = chosen.filter((c) => c.running).map((c) => c.id);
  if (running.length) await dockerIgnoringMissing(['stop', '--time', '5', ...running]);
  await dockerIgnoringMissing(['rm', ...ids]);
  const verb = clean ? 'Removed' : 'Stopped and removed';
  io.line(`${verb} ${chosen.length} container${chosen.length === 1 ? '' : 's'}.`);
  return 0;
}

async function cmdDoctor(opts, io) {
  const t = io.t;
  const ok = (msg) => io.line(`  ${t.paint('OK  ', '32')} ${msg}`);
  const warn = (msg) => io.line(`  ${t.paint('WARN', '33')} ${msg}`);
  const bad = (msg) => io.line(`  ${t.paint('FAIL', '31')} ${msg}`);

  io.line(`safeagentbox ${VERSION} — doctor`);
  io.line();
  io.line('Terminal');
  if (io.interactive) {
    ok(IS_WIN && process.env.TERM_PROGRAM === 'mintty' ? 'interactive terminal (Git Bash via winpty)' : 'interactive terminal');
  } else {
    warn('not an interactive terminal: menus are skipped; pass folders and --agent as arguments');
  }

  io.line('Docker');
  try {
    const info = await serverInfo();
    ok(`engine ${info.engine} · ${info.cpus} CPUs · ${Math.round(info.memBytes / 2 ** 30)} GB RAM`);
    if (IS_WIN && !info.wsl2) warn('Docker Desktop is not on the WSL2 backend; folder sharing needs manual drive setup');
  } catch (err) {
    bad(err.message);
  }
  try {
    const v = await composeVersion();
    if (versionAtLeast(v, MIN_COMPOSE)) ok(`docker compose ${v}`);
    else bad(`docker compose ${v} — needs ${MIN_COMPOSE} or newer`);
  } catch (err) {
    bad(err.message);
  }

  io.line('Images');
  for (const [ref, name] of [
    [IMAGE, 'sandbox'],
    [PROXY_IMAGE, 'egress proxy'],
  ]) {
    try {
      const img = await imageInfo(ref);
      if (img) ok(`${name}: ${ref} (${(img.sizeBytes / 2 ** 20).toFixed(0)} MB)`);
      else warn(`${name}: ${ref} is not built yet — run "safeagentbox build"`);
    } catch (err) {
      bad(err.message);
    }
  }

  io.line('Networks');
  for (const def of Object.values(NET_DEFS)) {
    try {
      const n = await networkInfo(def.name);
      if (!n) warn(`${def.name} — created automatically on first use`);
      else if (n.internal !== def.internal) bad(`${def.name} exists but has the wrong isolation — remove it: docker network rm ${def.name}`);
      else ok(`${def.name}${def.internal ? ' (internal, no internet route)' : ''}`);
    } catch (err) {
      bad(err.message);
    }
  }

  io.line('Agent home volumes');
  let volumes = [];
  try {
    volumes = await listVolumes();
  } catch (err) {
    bad(err.message);
  }
  for (const a of listAgents()) {
    if (volumes.includes(a.homeVolume)) ok(`${a.title}: ${a.homeVolume}`);
    else io.line(`  ${t.paint('new  ', '90')} ${a.title.padEnd(12)} no volume yet — it is created on first run`);
  }

  // Your own files are shown relative to the data folder, wherever it is.
  io.line(`Your files  (${DATA_DIR})`);
  if (fs.existsSync(CONFIG_FILE)) ok('config.json');
  else io.line(`  ${t.paint('--  ', '90')} config.json — none (defaults)`);
  io.line('API keys (optional — you can also log in inside the sandbox)');
  for (const a of listAgents()) {
    const file = path.join(SECRETS_DIR, a.envFile);
    if (fs.existsSync(file)) ok(`${a.title.padEnd(12)} ${path.relative(DATA_DIR, file)}`);
    else io.line(`  ${t.paint('--  ', '90')} ${a.title.padEnd(12)} ${path.join('secrets', a.envFile)} — none`);
  }
  return 0;
}

function help(io) {
  io.line(HELP.trimEnd());
  return 0;
}

// --------------------------------------------------------------------- main --

async function main(argv, { io = new IO() } = {}) {
  const opts = parseArgs(argv);
  const command = opts.command || (opts.version ? 'version' : opts.help ? 'help' : 'run');
  try {
    switch (command) {
      case 'run':
      case 'shell':
        return await cmdRun(opts, io, command);
      case 'build':
        return await cmdBuild(opts, io, false);
      case 'update':
        return await cmdBuild(opts, io, true);
      case 'list':
        return await cmdList(opts, io);
      case 'stop':
        return await cmdStop(opts, io, false);
      case 'clean':
        return await cmdStop(opts, io, true);
      case 'doctor':
        return await cmdDoctor(opts, io);
      case 'help':
        return help(io);
      case 'version':
        io.line(VERSION);
        return 0;
      default:
        throw new UsageError(`Unknown command "${command}". Run "safeagentbox help".`);
    }
  } catch (err) {
    if (err instanceof Cancelled) {
      io.line(io.t.paint(err.message, '2'));
      return 130;
    }
    if (err instanceof UsageError) {
      io.line(io.t.paint(err.message, '31'));
      io.line('Run "safeagentbox help" to see all options.');
      return 2;
    }
    if (err instanceof DockerError) {
      io.line(io.t.paint(err.message, '31'));
      if (err.detail) io.line(err.detail);
      return 1;
    }
    io.line(io.t.paint(`Unexpected error: ${err && err.message ? err.message : err}`, '31'));
    if (opts.verbose && err && err.stack) io.line(err.stack);
    io.line('Re-run with --verbose for details, or "safeagentbox doctor" to check the setup.');
    return 1;
  }
}

module.exports = { main, parseArgs, HELP, VERSION, secretRules };
