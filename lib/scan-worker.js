'use strict';

// The thread that reads the marked folders (see scanner.js). It answers the
// main thread only. While it works it posts a sign of life four times a
// second, so the main thread can tell "still reading" from "stuck inside a
// rule": a thread that is stuck on a rule cannot post anything at all.

const { parentPort } = require('worker_threads');
const { scanInline, probeRules, ruleAgain } = require('./masks');

let beat = null;

parentPort.on('message', ({ id, type, mounts, rules, limits }) => {
  const compiled = rules.map(ruleAgain);
  const say = (message) => parentPort.postMessage({ id, ...message });
  const progress = () => say({ type: 'progress' });
  const done = (result) => { clearInterval(beat); beat = null; say({ type: 'done', result }); };
  const failed = (err) => { clearInterval(beat); beat = null; say({ type: 'failed', error: String((err && err.message) || err) }); };
  if (!beat) beat = setInterval(() => parentPort.postMessage({ type: 'progress' }), 250);
  if (type === 'probe') probeRules(mounts, compiled, limits, (index, ms) => say({ type: 'rule', index, ms })).then(done, failed);
  else scanInline(mounts, compiled, limits, progress).then(done, failed);
});
