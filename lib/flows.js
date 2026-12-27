'use strict';

// The interactive run flow: pick an agent, pick folders, review the settings.
// The settings screen doubles as the confirmation — every mount and every
// hidden secret file is listed before "Start" can be chosen.
//
// Esc goes back one step on every screen, and nothing chosen is lost on the
// way: the folders stay marked when the settings send you back to them.

const fs = require('fs');
const path = require('path');
const { AGENTS, listAgents } = require('./agents');
const { NETWORKS, NETWORK_ORDER, RESOURCES, RESOURCE_ORDER, SECRETS_DIR, splitArgs } = require('./compose');
const { compileRule, describePatterns, hiddenEntries } = require('./masks');
const { listVolumes } = require('./docker');
const { samePath, shortName, toPosix } = require('./paths');
const { Cancelled, askText, form, middle, select } = require('./ui');

/** What the first screen returns when "Same as last time" is chosen. */
const REPEAT = Symbol('repeat');

const thing = (n) => (n === 1 ? 'file' : 'files');
const within = (promise, ms) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);
const CHECKING = 'Looking for secret-looking files…';

/** Whether an agent can start right away: a saved login, or an API key file. */
function agentStatus(agent, volumes) {
  if (fs.existsSync(path.join(SECRETS_DIR, agent.envFile))) return { text: 'API key', codes: '32' };
  if (volumes === null || volumes === undefined) return null; // Docker has not answered (in time)
  if (volumes.includes(agent.homeVolume)) return { text: 'login kept', codes: '32' };
  return { text: 'no login yet', codes: '33' };
}

/** "Claude Code · myproject, api-specs · Allowlist only" */
function describeRun(last) {
  const agent = AGENTS[last.agent];
  const folders = middle((last.mounts || []).map((m) => shortName(m.host)).join(', '), 48);
  const network = NETWORKS[last.network] ? NETWORKS[last.network].label : '';
  return [agent ? agent.title : last.agent, folders, network].filter(Boolean).join('  ·  ');
}

/**
 * The first screen. Resolves to an agent id, to REPEAT when the last run
 * should be repeated, or to null on Esc.
 */
async function chooseAgent(io, { lastAgent, lastRun = null } = {}) {
  const agents = listAgents();
  let volumes; // undefined until Docker answers, null when it did not
  if (io.interactive) {
    within(
      listVolumes().catch(() => null),
      1500,
    ).then((v) => {
      volumes = v;
      io.wake(); // show the logins once Docker has answered
    });
  }
  const items = [];
  // Offered in the menus only: without them there is nothing to confirm it.
  if (io.interactive && lastRun && AGENTS[lastRun.agent] && Array.isArray(lastRun.mounts) && lastRun.mounts.length) {
    items.push({ value: REPEAT, label: 'Same as last time', detail: describeRun(lastRun) });
  }
  for (const a of agents) {
    items.push({
      value: a.id,
      label: a.title,
      detail: `${a.command} · ${a.npmPackage}`,
      get status() {
        return agentStatus(a, volumes);
      },
    });
  }
  return select(io, {
    title: ' Which agent should run in the sandbox?',
    items,
    startIndex: items.length > agents.length ? 0 : Math.max(0, agents.findIndex((a) => a.id === lastAgent)),
    hint: ['↑/↓ move', 'Enter select', '1-9 pick', 'Esc quit', 'Ctrl-C quit'],
    backspace: false, // nothing to go back to: Backspace must not end the run by accident
  });
}

function firstWritable(mounts) {
  return (mounts.find((m) => !m.ro) || mounts[0] || {}).host || null;
}

/** "proj/packages/api/.env" — where a found secret sits, short enough for a form label. */
function labelOf(f) {
  return middle(`${shortName(f.mountHost)}/${toPosix(path.relative(f.mountHost, f.host))}`, 52);
}

function sample(found, n = 3) {
  const shown = found.slice(0, n).map((f) => toPosix(path.relative(f.mountHost, f.host)));
  return `${shown.join(', ')}${found.length > n ? ', …' : ''}`;
}

// ------------------------------------------------------------------- scan ---

/** What the next scan depends on: the marked folders and the rules in use. */
const scanKey = (plan, ctx) => JSON.stringify([plan.mounts.map((m) => m.host), ctx.rules.compiled(plan.mounts).map((r) => [r.raw, r.quiet])]);

/** Forget per-file choices for files that are no longer found. */
const pruneFound = (plan) => {
  const still = (h) => plan.found.found.some((f) => samePath(f.host, h));
  plan.unhidden = plan.unhidden.filter(still);
  plan.enforced = plan.enforced.filter(still);
};

/**
 * Look for secret-looking files in the marked folders, in the background, so
 * the screen comes up at once (see scanner.js: the folders are read in
 * another thread, with a time budget). Resolves to the result once it is in;
 * `plan.found` is null until then. Nothing is read again while the folders
 * and the rules are those the last scan saw. When they change while a scan
 * runs, its result is dropped: the new scan is the one that counts.
 */
function scanAgain(plan, ctx, io) {
  const key = scanKey(plan, ctx);
  if (plan.scanKey === key && plan.scanPromise) return plan.scanPromise;
  plan.scanKey = key;
  plan.found = null;
  const gen = (plan.scanGen = (plan.scanGen || 0) + 1);
  plan.scanPromise = Promise.resolve()
    .then(() => ctx.scan(plan.mounts, ctx.rules.compiled(plan.mounts)))
    .then(null, (err) => ({ found: [], links: [], truncated: true, error: String((err && err.message) || err) }))
    .then((found) => {
      if (gen !== plan.scanGen) return found;
      plan.found = found;
      pruneFound(plan);
      io.wake(); // the screen that is open shows the result now
      return found;
    });
  return plan.scanPromise;
}

/** The scan's result for the folders and rules in use, waited for with a line on screen. */
async function scanNow(io, plan, ctx) {
  const pending = scanAgain(plan, ctx, io);
  if (!plan.found) await io.waiting(CHECKING, pending);
  return plan.found;
}

/** The red lines for a scan that could not be finished (Start is refused then). */
function scanProblem(t, found) {
  if (found.slowRule) {
    return [
      t.paint(`  The rule ${found.slowRule} takes too long on the marked folders; the check was stopped.`, '31'),
      t.paint('  Remove that rule or make it simpler. Start is refused until the folders can be checked.', '2'),
    ];
  }
  return [
    t.paint(`  The marked folders could not be checked (${found.error}).`, '31'),
    t.paint('  A folder that cannot be read, or a rule that takes too long, is the usual cause. Start is refused until then.', '2'),
  ];
}

// ------------------------------------------------------------------- rules ---

/**
 * What one rule does to the marked folders, in a short line. Hiding rules
 * and reported exceptions are answered by the scan; a quiet exception (a
 * "!pattern" in config.json) leaves no trace there, so it is looked for.
 */
async function ruleEffect(plan, ctx, rule, all) {
  const found = (plan.found ? plan.found.found : []).filter((f) => f.rule === rule.raw);
  if (!rule.negate) {
    const n = found.filter((f) => f.hidden !== false).length;
    return n ? `hides ${n} ${thing(n)}` : 'hides nothing here';
  }
  if (!rule.quiet) {
    const n = found.filter((f) => f.hidden === false).length;
    return n ? `keeps ${n} ${thing(n)} visible` : 'keeps nothing visible here';
  }
  const scan = await ctx.scan(plan.mounts, [...all, { ...rule, quiet: false }]);
  if (scan.error) return 'could not be checked here';
  return scan.found.length ? `keeps ${scan.found.length} ${thing(scan.found.length)} from being hidden` : 'matches nothing here';
}

/** The rule the user is writing, tested on the marked folders. */
const tryRule = (plan, ctx, rule, all) => ctx.scan(plan.mounts, rule.negate ? [...all, rule] : [rule]);

const KINDS = [
  { value: 'name', label: 'By name, at any depth', detail: 'e.g. *.kdbx, backups, .npmrc', placeholder: '*.kdbx' },
  { value: 'path', label: 'By path inside the mounted folders', detail: 'e.g. deploy/*.json, config/localhost.env', placeholder: 'deploy/*.json' },
  { value: 'regex', label: 'By regular expression', detail: 'tested against the path, e.g. \\.p12$', placeholder: '\\.p12$   or   /^docs\\//i' },
];

/**
 * Write one rule, step by step, and see what it does before keeping it.
 * Resolves to true when a rule was added.
 */
async function ruleEditor(io, plan, ctx) {
  const t = io.t;
  let effect = await select(io, {
    title: ' What should the new rule do?',
    items: [
      { value: 'hide', label: 'Hide files', detail: 'they look empty and read-only to the agent' },
      { value: 'keep', label: 'Keep files visible', detail: 'an exception to a rule that hides them' },
    ],
  });
  if (!effect) return false;
  let kind = await select(io, { title: ' How should it find them?', items: KINDS });
  if (!kind) return false;
  let text = '';
  for (;;) {
    const what = KINDS.find((k) => k.value === kind);
    text = await askText(io, {
      title: ' The pattern',
      intro: [
        `  ${t.paint(effect === 'hide' ? 'Hide' : 'Keep visible', '1')}  ${what.label.toLowerCase()}`,
        ...(kind === 'regex' ? [t.paint('  Tested against the path inside the mounted folder, e.g. src/config/api.json.', '2')] : []),
      ],
      label: 'Pattern',
      value: text,
      placeholder: what.placeholder,
      validate: (s) => {
        if (!s) return 'Type a pattern.';
        try {
          compileRule(effect === 'keep' ? `!${rawOf(kind, s)}` : rawOf(kind, s));
          return null;
        } catch (err) {
          return err.message;
        }
      },
    });
    if (text === null) return false;

    const raw = rawOf(kind, text);
    const rule = compileRule(effect === 'keep' ? `!${raw}` : raw, undefined, false);
    // The rule runs on the marked folders in another thread: one that takes
    // forever is stopped, and said so here, instead of freezing the launcher.
    const test = await io.waiting('Testing the rule…', tryRule(plan, ctx, rule, ctx.rules.compiled(plan.mounts)));
    const intro = [
      t.paint(' Test the rule', '1'),
      `  ${t.paint((effect === 'keep' ? 'keep  ' : 'hide  ') + text, effect === 'keep' ? '33' : '1')}`,
      '',
    ];
    if (test.error) {
      intro.push(
        t.paint(test.slowRule ? `  ${test.slowRule} takes too long on the marked folders: the check was stopped.` : `  The check was stopped: ${test.error}.`, '31'),
        t.paint('  Make the rule simpler, or find these files by name or by path instead.', '2'),
        '',
      );
      const choice = await form(io, {
        intro,
        rows: [
          { type: 'submit', action: 'change', label: 'Change the pattern' },
          { type: 'submit', action: 'discard', label: 'Discard it' },
        ],
      });
      if (!choice || choice.action === 'discard') return false;
      continue;
    }
    const shown = test.found.slice(0, 8).map((f) => `    ${toPosix(path.relative(f.mountHost, f.host))}   ${t.paint(shortName(f.mountHost), '2')}`);
    if (!test.found.length) {
      intro.push(t.paint(effect === 'keep' ? '  Nothing to keep: no other rule hides a file that matches.' : '  Nothing in the marked folders matches.', '2'));
    } else {
      const n = test.found.length;
      intro.push(`  ${effect === 'keep' ? 'Would keep visible' : 'Would hide'} ${n} ${thing(n)}:`, ...shown);
      if (n > shown.length) intro.push(t.paint(`    … and ${n - shown.length} more`, '2'));
    }
    if (test.truncated) intro.push(t.paint('  The scan stopped early in a very large folder.', '33'));
    if (test.found.length) intro.push(''); // the note is about the marked folders, not about this list
    intro.push(t.paint('  Dependency, cache and build folders (node_modules, dist, .git …) are never scanned.', '2'), '');
    const choice = await form(io, {
      intro,
      rows: [
        { type: 'submit', action: 'run', label: 'Use it for this run' },
        { type: 'submit', action: 'save', label: 'Save it for every run' },
        { type: 'submit', action: 'change', label: 'Change the pattern' },
        { type: 'submit', action: 'discard', label: 'Discard it' },
      ],
    });
    if (!choice || choice.action === 'discard') return false;
    if (choice.action === 'back' || choice.action === 'change') continue;
    try {
      ctx.rules.add(raw, { keep: effect === 'keep', persist: choice.action === 'save' });
      return true;
    } catch (err) {
      await form(io, {
        intro: [t.paint(' The rule was not saved', '1'), '', t.paint(`  ${err.message}`, '31'), ''],
        rows: [{ type: 'submit', action: 'ok', label: 'Back' }],
      });
      return false;
    }
  }
}

/** "re:" goes in front of a regular expression; "/…/flags" is kept as written. */
function rawOf(kind, text) {
  return kind === 'regex' ? `re:${text}` : text;
}

/** The rules that are not built in, with what they do here. */
async function rulesScreen(io, plan, ctx) {
  const t = io.t;
  let notice = null;
  await scanNow(io, plan, ctx); // the screen may be entered while the folders are still being read
  for (;;) {
    const rules = ctx.rules.list(plan.mounts);
    const all = ctx.rules.compiled(plan.mounts);
    const failed = plan.found ? plan.found.error : null;
    // A quiet exception is looked for with a scan of its own, in another
    // thread: a line on screen while that takes a moment, never a pause.
    const rows = await io.waiting('Checking what the rules do here…', (async () => {
      const rows = [];
      for (const [title, source] of [
        ['From config.json, for every run', 'config'],
        ['For this run only', 'run'],
      ]) {
        rows.push({ type: 'heading', text: title });
        const mine = rules.filter((r) => r.source === source);
        if (!mine.length) rows.push({ type: 'info', text: t.paint('  none', '2') });
        for (const r of mine) {
          const effect = failed ? t.paint('not checked', '33') : t.paint(await ruleEffect(plan, ctx, r, all), '2');
          rows.push({ type: 'info', text: `  ${t.paint(r.input, r.negate ? '33' : '36')}   ${effect}` });
        }
      }
      return rows;
    })());
    rows.push({ type: 'heading', text: '' });
    rows.push({ type: 'submit', action: 'add', label: 'Add a rule' });
    if (rules.length) rows.push({ type: 'submit', action: 'remove', label: 'Remove a rule' });
    rows.push({ type: 'submit', action: 'back', label: 'Back to the settings' });
    const intro = [
      t.paint(' Hide rules', '1'),
      '  These decide which files inside the marked folders look like secrets.',
      t.paint('  Hidden ones appear empty and read-only to the agent.', '2'),
      t.paint(`  Built in: ${describePatterns()}`, '2'),
    ];
    if (failed) intro.push(...scanProblem(t, plan.found));
    intro.push('');
    const { action } = await form(io, { intro, rows, notice });
    notice = null;
    const changed = async (note) => {
      await scanNow(io, plan, ctx);
      notice = note;
    };
    if (action === 'add') {
      const text = await ruleEditor(io, plan, ctx);
      if (text) await changed('The rule is in use. The files it hides are listed on the other screens.');
    } else if (action === 'remove') {
      const rule = await select(io, { title: ' Remove which rule?', items: rules.map((r) => ({ value: r, label: r.input, detail: r.source === 'config' ? 'config.json' : 'this run' })) });
      if (!rule) continue;
      const yes = await select(io, {
        title: ` Remove ${rule.input}?`,
        intro: [rule.source === 'config' ? '  It is removed from config.json, so it will not apply to later runs either.' : '  It applied to this run only.'],
        items: [
          { value: true, label: 'Yes, remove it' },
          { value: false, label: 'No, keep it' },
        ],
      });
      if (!yes) continue;
      try {
        ctx.rules.remove(rule);
        await changed(`Removed ${rule.input}.`);
      } catch (err) {
        notice = err.message;
      }
    } else return;
  }
}

// ----------------------------------------------------------------- screens ---

/** Switch individual found files between hidden and visible. */
async function reviewHidden(io, plan) {
  const t = io.t;
  const { found, links, truncated } = plan.found;
  const intro = [
    t.paint(' Hidden files', '1'),
    '  These look like secrets. Hidden ones appear empty and read-only to the agent;',
    '  their real content never enters the sandbox.',
  ];
  if (truncated) intro.push(t.paint('  The scan stopped early in a very large folder; add a rule if something was missed.', '33'));
  for (const l of links) intro.push(t.paint(`  Not hidden, it is a link: ${labelOf(l)}`, '33'));
  intro.push('');
  const chosen = (list, host) => list.some((h) => samePath(h, host));
  const rows = found.map((f) => ({
    type: 'toggle',
    key: f.host,
    label: labelOf(f),
    // A file a rule hides starts hidden; one a rule keeps (a "!x" pattern) starts visible.
    value: f.hidden !== false ? !chosen(plan.unhidden, f.host) : chosen(plan.enforced, f.host),
    trueLabel: 'hidden',
    falseLabel: 'visible',
    trueDetail: `matched by ${f.rule}`,
    falseDetail: `matched by ${f.rule} — the agent can read it`,
  }));
  rows.push({ type: 'submit', action: 'rules', label: 'Add a rule for other files' });
  rows.push({ type: 'submit', action: 'back', label: 'Back to the settings' });
  const { values, action } = await form(io, { intro, rows });
  plan.unhidden = found.filter((f) => f.hidden !== false && values[f.host] === false).map((f) => f.host);
  plan.enforced = found.filter((f) => f.hidden === false && values[f.host] === true).map((f) => f.host);
  return action === 'rules' ? 'rules' : null;
}

/**
 * The settings/confirmation screen. Resolves to
 *   { action: 'start' | 'hidden' | 'rules' | 'defaults' | 'folders' | 'back' | 'cancel', plan }
 * — or throws Cancelled. 'back' is Esc; what was changed on the way is not kept.
 */
async function settingsScreen(io, plan, ctx, { notice = null } = {}) {
  const t = io.t;
  const agent = AGENTS[plan.agent];
  const writable = plan.mounts.filter((m) => !m.ro);

  const intro = [t.paint(' Review, then start', '1'), ''];
  intro.push(...plan.mounts.map((m) => `  ${m.ro ? t.paint('ro', '33') : t.paint('rw', '32')}   ${m.host}`));
  intro.push('');

  // Asked again on every redraw: the scan of the marked folders may finish
  // while the screen is open, and its result fills the "Secret files" part.
  const rowsOf = () => {
    const rows = [
      { type: 'heading', text: 'Access' },
      {
        type: 'choice',
        key: 'network',
        label: 'Network',
        value: plan.network,
        options: NETWORK_ORDER.map((id) => ({ value: id, label: NETWORKS[id].label, detail: NETWORKS[id].detail })),
      },
      {
        type: 'choice',
        key: 'resources',
        label: 'Resources',
        value: plan.resources,
        options: RESOURCE_ORDER.map((id) => ({
          value: id,
          label: RESOURCES[id].label,
          detail: `${RESOURCES[id].cpus} CPUs · ${RESOURCES[id].memory.replace(/g$/, ' GB').replace(/m$/, ' MB')} RAM · ${RESOURCES[id].pids} processes`,
        })),
      },
    ];
    if (writable.length > 1) {
      rows.push({
        type: 'choice',
        key: 'primary',
        label: 'Start in',
        value: plan.primary && writable.some((m) => m.host === plan.primary) ? plan.primary : writable[0].host,
        options: writable.map((m) => ({ value: m.host, label: shortName(m.host), detail: m.host })),
      });
    }
    const found = plan.found ? plan.found.found : [];
    const extra = ctx.rules ? ctx.rules.list(plan.mounts).length : 0;
    rows.push({ type: 'heading', text: 'Secret files' });
    if (!plan.found) {
      rows.push({ type: 'info', text: t.paint(`  ${CHECKING}`, '2') });
    } else if (plan.found.error) {
      for (const text of scanProblem(t, plan.found)) rows.push({ type: 'info', text });
    } else if (found.length) {
      const hidden = hiddenEntries(found, { unhidden: plan.unhidden, enforced: plan.enforced });
      rows.push(
        {
          type: 'toggle',
          key: 'hide',
          label: 'Hide secret files',
          value: plan.hide,
          trueLabel: `yes — ${hidden.length} hidden`,
          falseLabel: 'no — the agent can read them',
          trueDetail: hidden.length ? `${sample(hidden)} appear empty and read-only to the agent` : 'nothing to hide',
          falseDetail: 'nothing is hidden: the agent can read .env files, keys and credentials',
        },
        { type: 'submit', action: 'hidden', label: `Review hidden files (${found.length})` },
      );
    } else {
      rows.push({ type: 'info', text: t.paint(`  No secret-looking files found (${describePatterns()})`, '2') });
    }
    rows.push({ type: 'submit', action: 'rules', label: `Hide rules${extra ? ` (${extra})` : ''}` });
    rows.push(
      { type: 'heading', text: 'Agent' },
      {
        type: 'toggle',
        key: 'keepHome',
        label: 'Keep login & settings',
        value: !plan.ephemeralHome,
        trueLabel: 'yes',
        falseLabel: 'no, temporary home',
        trueDetail: `logins, settings and history stay in the volume ${agent.homeVolume}`,
        falseDetail: 'the agent starts signed-out; nothing is kept after the session',
      },
      {
        type: 'text',
        key: 'agentArgs',
        label: 'Extra agent arguments',
        value: plan.agentArgs.join(' '),
        placeholder: 'e.g. --continue',
        detail: agent.autoApprove ? `to skip its prompts: ${agent.autoApprove}` : '',
      },
      { type: 'heading', text: '' },
      { type: 'submit', action: 'start', label: plan.mode === 'shell' ? 'Start shell' : `Start ${agent.title}` },
      { type: 'submit', action: 'folders', label: 'Change folders' },
    );
    if (ctx.saveDefaults) rows.push({ type: 'submit', action: 'defaults', label: 'Save as my defaults' });
    rows.push({ type: 'submit', action: 'cancel', label: 'Cancel' });
    return rows;
  };

  const { values, action } = await form(io, {
    intro,
    rows: rowsOf,
    notice,
    // Starting is the one thing that needs the answer: the folders must have been checked.
    validate: (v, action) => {
      if (action !== 'start') return null;
      if (!plan.found) return 'The marked folders are still being checked — one moment.';
      if (plan.found.error) return 'Start is refused: the marked folders could not be checked.';
      return null;
    },
  });
  if (action === 'cancel' || action === 'back') return { action, plan };
  plan.network = values.network;
  plan.resources = values.resources;
  plan.primary = values.primary || firstWritable(plan.mounts);
  if (values.hide !== undefined) plan.hide = values.hide;
  plan.ephemeralHome = !values.keepHome;
  plan.agentArgs = splitArgs(values.agentArgs);
  return { action, plan };
}

/**
 * Fill in whatever the flags left open by asking. `base` is the partially
 * known plan: { agent, mode, mounts, network, resources, ephemeralHome,
 * agentArgs, hide, unhidden, enforced }. `ctx.scan(mounts, rules)` looks for
 * secret files (in another thread, see scanner.js). Throws Cancelled if the
 * user quits.
 */
async function planInteractively(io, ctx, base) {
  const plan = {
    agent: null,
    mounts: [],
    network: ctx.config.network,
    resources: ctx.config.resources,
    ephemeralHome: false,
    agentArgs: [],
    primary: null,
    hide: true,
    unhidden: [],
    enforced: [],
    ...base,
  };
  plan.unhidden = plan.unhidden || [];
  plan.enforced = plan.enforced || [];
  const pickAgent = async () => {
    const choice = await chooseAgent(io, { lastAgent: plan.agent || ctx.lastAgent, lastRun: ctx.lastRun });
    if (choice == null) throw new Cancelled();
    if (choice !== REPEAT) {
      plan.agent = choice;
      return;
    }
    // Everything as last time, folders included; the review screen still confirms.
    Object.assign(plan, ctx.repeatLastRun());
  };

  let notice = null;
  let inMenu = false; // the agent was picked here, so the folder browser can go back to it
  if (!plan.agent) {
    await pickAgent();
    inMenu = true;
  }
  let next = plan.mounts.length ? 'settings' : 'folders';
  for (;;) {
    if (next === 'agent') {
      await pickAgent();
      next = plan.mounts.length ? 'settings' : 'folders';
      continue;
    }
    if (next === 'folders') {
      const picked = await ctx.pickFolders(io, { ...ctx, initial: plan.mounts });
      if (picked.action === 'back') {
        if (!inMenu) throw new Cancelled(); // the agent was given as a flag: nothing to go back to
        next = 'agent';
        continue;
      }
      plan.mounts = picked.mounts;
      plan.primary = null;
    }
    // The folders are read in the background, so the screen comes up at once
    // and shows the result when it is in (see scanAgain). They are not read
    // again after the review or the rules: nothing has changed.
    scanAgain(plan, ctx, io);

    const result = await settingsScreen(io, plan, ctx, { notice });
    notice = null;
    if (!result || result.action === 'cancel') throw new Cancelled();
    if (result.action === 'start') return plan;
    if (result.action === 'back' || result.action === 'folders') {
      next = 'folders';
      continue;
    }
    next = 'settings';
    if (result.action === 'hidden') {
      if ((await reviewHidden(io, plan)) === 'rules') await rulesScreen(io, plan, ctx);
    } else if (result.action === 'rules') {
      await rulesScreen(io, plan, ctx);
    } else if (result.action === 'defaults') {
      notice = ctx.saveDefaults(plan);
    }
  }
}

module.exports = { planInteractively, chooseAgent, reviewHidden, rulesScreen, firstWritable, labelOf, sample, describeRun, REPEAT };
