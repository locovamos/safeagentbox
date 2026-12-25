'use strict';

// The interactive run flow: pick an agent, pick folders, review the settings.
// The settings screen doubles as the confirmation — every mount and every
// hidden secret file is listed before "Start" can be chosen.

const path = require('path');
const { AGENTS, listAgents } = require('./agents');
const { NETWORKS, NETWORK_ORDER, RESOURCES, RESOURCE_ORDER, splitArgs } = require('./compose');
const { describePatterns, hiddenEntries } = require('./masks');
const { samePath, shortName, toPosix } = require('./paths');
const { Cancelled, form, middle, select } = require('./ui');

async function chooseAgent(io, { lastAgent } = {}) {
  const agents = listAgents();
  const items = agents.map((a) => ({ value: a.id, label: a.title, detail: `${a.command} · ${a.npmPackage}` }));
  const startIndex = Math.max(0, agents.findIndex((a) => a.id === lastAgent));
  return select(io, { title: ' Which agent should run in the sandbox?', items, startIndex });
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

/** Switch individual found files between hidden and visible. */
async function reviewHidden(io, plan) {
  const t = io.t;
  const { found, links, truncated } = plan.found;
  const intro = [
    t.paint(' Hidden files', '1'),
    '  These look like secrets. Hidden ones appear empty and read-only to the agent;',
    '  their real content never enters the sandbox.',
  ];
  if (truncated) intro.push(t.paint('  The scan stopped early in a very large folder; add paths with --hide if needed.', '33'));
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
  rows.push({ type: 'submit', action: 'back', label: 'Back to the settings' });
  const { values } = await form(io, { intro, rows });
  plan.unhidden = found.filter((f) => f.hidden !== false && values[f.host] === false).map((f) => f.host);
  plan.enforced = found.filter((f) => f.hidden === false && values[f.host] === true).map((f) => f.host);
}

/**
 * The settings/confirmation screen. Resolves to
 *   { action: 'start' | 'hidden', plan } — or null when cancelled.
 */
async function settingsScreen(io, plan) {
  const t = io.t;
  const agent = AGENTS[plan.agent];
  const writable = plan.mounts.filter((m) => !m.ro);

  const intro = [t.paint(' Review, then start', '1'), ''];
  intro.push(...plan.mounts.map((m) => `  ${m.ro ? t.paint('ro', '33') : t.paint('rw', '32')}   ${m.host}`));
  if (!plan.mounts.length) intro.push(t.paint('  (no folders selected yet)', '2'));
  intro.push('');

  const rows = [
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
  if (found.length) {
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
  rows.push(
    {
      type: 'toggle',
      key: 'keepHome',
      label: 'Keep login & settings',
      value: !plan.ephemeralHome,
      trueLabel: 'yes',
      falseLabel: 'no, use a temporary home',
      trueDetail: `logins, settings and history stay in the volume ${agent.homeVolume}`,
      falseDetail: 'the agent starts signed-out every time; nothing is kept after the session',
    },
    {
      type: 'text',
      key: 'agentArgs',
      label: 'Extra agent arguments',
      value: plan.agentArgs.join(' '),
      placeholder: agent.autoApprove ? `e.g. --continue, or ${agent.autoApprove} to skip its prompts` : 'e.g. --continue',
    },
    { type: 'submit', action: 'start', label: plan.mode === 'shell' ? 'Start shell' : `Start ${agent.title}` },
    { type: 'submit', action: 'folders', label: 'Change folders' },
    { type: 'submit', action: 'cancel', label: 'Cancel' },
  );

  const { values, action } = await form(io, { intro, rows });
  if (action === 'cancel') return null;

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
 * agentArgs, hide, unhidden, enforced }. `ctx.rescan(mounts)` looks for
 * secret files. Throws Cancelled if the user backs out.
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
  // Forget per-file choices for files that are no longer found.
  const prune = () => {
    const still = (h) => plan.found.found.some((f) => samePath(f.host, h));
    plan.unhidden = plan.unhidden.filter(still);
    plan.enforced = plan.enforced.filter(still);
  };

  if (!plan.agent) {
    plan.agent = await chooseAgent(io, { lastAgent: ctx.lastAgent });
    if (!plan.agent) throw new Cancelled();
  }
  if (!plan.mounts.length) {
    plan.mounts = await ctx.pickFolders(io, ctx, []);
    if (!plan.mounts.length) throw new Cancelled('No folders selected.');
  }
  plan.found = await ctx.rescan(plan.mounts);
  prune();

  for (;;) {
    const result = await settingsScreen(io, plan);
    if (!result) throw new Cancelled();
    if (result.action === 'start') return plan;
    if (result.action === 'hidden') {
      await reviewHidden(io, plan);
      continue;
    }
    // "Change folders": keep the current selection unless a new one is given.
    const mounts = await ctx.pickFolders(io, ctx, plan.mounts);
    if (mounts.length) {
      plan.mounts = mounts;
      plan.primary = null;
      plan.found = await ctx.rescan(plan.mounts);
      prune();
    }
  }
}

module.exports = { planInteractively, chooseAgent, firstWritable, labelOf, sample };
