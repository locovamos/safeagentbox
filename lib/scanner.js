'use strict';

// The folder scan runs in a thread of its own, so a rule that takes forever
// on some file name cannot freeze the terminal (a stuck main thread would not
// even answer Ctrl-C). The thread reports progress while it works; one that
// falls silent is stopped, and the scan is reported as failed instead of
// hanging — naming the rule when the check that follows reproduces it.

const path = require('path');
const { Worker } = require('worker_threads');
const { LIMITS, plainRule } = require('./masks');

const STALL = 1500; // ms without a sign of life from the reading thread
const TOTAL = 10000; // ms one scan may take altogether (per folder it is LIMITS.maxMs)
const PROBE_EACH = 1000; // ms one rule may take on the sample
const PROBE_TOTAL = 8000;
const IDLE = 2000; // ms without a scan before the thread is let go (it starts again in ~20 ms)

let worker = null;
let seq = 0;
let idleTimer = null;
const pending = new Map();

const slow = (message) => Object.assign(new Error(message), { code: 'slow' });

function spawn() {
  // The thread needs nothing from the launcher's command line: no preloaded
  // module (one given as a relative path would not even be found once the
  // launcher is started from another folder), nothing else. It is set up
  // here, from the package root.
  const w = new Worker(path.join(__dirname, 'scan-worker.js'), { cwd: path.join(__dirname, '..'), execArgv: [] });
  w.on('message', (m) => {
    const job = pending.get(m.id);
    if (!job) return;
    if (m.type === 'progress') return touch(job);
    if (m.type === 'done') return settle(job, null, m.result);
    if (m.type === 'failed') return settle(job, new Error(m.error));
    job.hear(m);
  });
  const gone = (err) => {
    if (worker === w) worker = null;
    for (const job of [...pending.values()]) if (job.w === w) settle(job, err);
  };
  w.on('error', gone);
  w.on('exit', () => gone(slow('the thread that reads the folders ended')));
  return w;
}

function touch(job) {
  clearTimeout(job.stallTimer);
  job.stallTimer = setTimeout(() => fail(job, slow('no sign of life')), job.stall);
}

function settle(job, err, result) {
  clearTimeout(job.stallTimer);
  clearTimeout(job.totalTimer);
  pending.delete(job.id);
  if (job.fresh) job.w.terminate();
  // An idle thread would keep the launcher open after the menus are done:
  // it is let go, and starts again when the next scan comes.
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (worker && !pending.size) {
      worker.terminate();
      worker = null;
    }
  }, IDLE);
  idleTimer.unref();
  if (err) job.reject(err);
  else job.resolve(result);
}

function fail(job, err) {
  settle(job, err);
  if (worker === job.w) worker = null;
  job.w.terminate();
}

function ask(type, mounts, rules, limits, hear, { fresh = false, stall = STALL, total = TOTAL } = {}) {
  return new Promise((resolve, reject) => {
    const w = fresh ? spawn() : (worker ||= spawn());
    const id = ++seq;
    const job = { id, w, hear, fresh, stall, resolve, reject, stallTimer: null, totalTimer: null };
    pending.set(id, job);
    touch(job);
    job.totalTimer = setTimeout(() => fail(job, slow('took too long')), total);
    w.postMessage({ id, type, mounts, rules: rules.map(plainRule), limits });
  });
}

/** The slow rule's text for these folders, or null when no rule stands out. */
async function slowRule(mounts, rules, limits) {
  let reached = -1; // the last rule that finished
  let stopped = false;
  const times = await ask('probe', mounts, rules, { ...limits, maxMs: PROBE_EACH }, (m) => {
    if (m.type === 'rule') reached = m.index;
  }, { fresh: true, stall: PROBE_EACH, total: PROBE_TOTAL }).catch((err) => {
    stopped = true;
    return null;
  });
  if (stopped) return rules[reached + 1] ? rules[reached + 1].raw : null;
  const worst = times.filter((t) => t.ms > PROBE_EACH / 10).sort((a, b) => b.ms - a.ms)[0];
  return worst ? worst.rule : null;
}

/**
 * Find the secret-looking files (see masks.js for the shape of the result).
 * Never rejects: a scan that could not be finished resolves to
 * { found: [], links: [], truncated: true, error, slowRule }, and the caller
 * must refuse to start — the folders were not checked.
 */
async function scan(mounts, rules, limits = LIMITS) {
  try {
    return await ask('scan', mounts, rules, limits);
  } catch (err) {
    const stuck = err.code === 'slow';
    const rule = stuck ? await slowRule(mounts, rules, limits) : null;
    return { found: [], links: [], truncated: true, slowRule: rule, error: stuck ? 'the scan stopped answering' : `the scan failed (${err.message})` };
  }
}

module.exports = { scan, STALL, PROBE_EACH };
