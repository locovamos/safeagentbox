'use strict';

// Git Bash (mintty) hands native Windows programs pipes instead of a console.
// Node then sees no terminal, no menus can be drawn and the agents' TUIs could
// not run. In that case the launcher re-executes itself through winpty (ships
// with Git for Windows), which provides a real console and relays it to
// mintty. winpty itself only runs on a real mintty terminal, so this logic is
// kept separate and unit-tested without starting it.

const fs = require('fs');
const path = require('path');

/** Commands that need a real terminal (everything else works on pipes). */
const INTERACTIVE = new Set(['run', 'shell']);

function needsWinpty(argv, { platform = process.platform, env = process.env, stdinTTY = process.stdin.isTTY, stdoutTTY = process.stdout.isTTY } = {}) {
  if (platform !== 'win32') return false;
  if (env.SAFEAGENTBOX_WINPTY) return false; // already running under winpty
  if (env.SAFEAGENTBOX_NO_WINPTY) return false; // explicit opt-out
  if (stdinTTY || stdoutTTY) return false; // already a real console (PowerShell, Windows Terminal, ...)
  const first = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'run';
  if (!INTERACTIVE.has(first)) return false;
  const dryRun = argv.includes('--dry-run') || argv.includes('-n');
  if (dryRun) return false;
  // Scripted use in Git Bash also has pipes: only mintty itself is detected,
  // unless the user forces the bridge.
  return env.SAFEAGENTBOX_FORCE_WINPTY === '1' || env.TERM_PROGRAM === 'mintty';
}

/** Where winpty.exe may live, most likely first. */
function winptyCandidates(env = process.env) {
  const candidates = [];
  if (env.EXEPATH) {
    // EXEPATH points at Git\bin; winpty.exe lives in Git\usr\bin.
    candidates.push(path.resolve(env.EXEPATH, '..', 'usr', 'bin', 'winpty.exe'), path.join(env.EXEPATH, 'winpty.exe'));
  }
  candidates.push('C:\\Program Files\\Git\\usr\\bin\\winpty.exe', 'C:\\Program Files (x86)\\Git\\usr\\bin\\winpty.exe');
  for (const dir of (env.PATH || '').split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, 'winpty.exe'));
  }
  return candidates;
}

function findWinpty(env = process.env) {
  return winptyCandidates(env).find((c) => fs.existsSync(c)) || null;
}

module.exports = { needsWinpty, winptyCandidates, findWinpty };
