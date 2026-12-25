'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const { findWinpty, needsWinpty, winptyCandidates } = require('../lib/winpty');

const mintty = { platform: 'win32', stdinTTY: false, stdoutTTY: false, env: { TERM_PROGRAM: 'mintty' } };

test('needsWinpty: only for interactive commands under mintty without a console', () => {
  assert.equal(needsWinpty([], mintty), true, 'no arguments means "run"');
  assert.equal(needsWinpty(['run', 'D:\\code'], mintty), true);
  assert.equal(needsWinpty(['shell'], mintty), true);
  assert.equal(needsWinpty(['-a', 'claude', 'D:\\code'], mintty), true, 'options before the folders');

  assert.equal(needsWinpty(['list'], mintty), false, 'no terminal needed');
  assert.equal(needsWinpty(['doctor'], mintty), false);
  assert.equal(needsWinpty(['build'], mintty), false);
  assert.equal(needsWinpty(['help'], mintty), false);
  assert.equal(needsWinpty(['-n', 'D:\\code'], mintty), false, 'a dry run only prints');
  assert.equal(needsWinpty(['--dry-run'], mintty), false);
});

test('needsWinpty: never on other platforms, with a real console, or when disabled', () => {
  assert.equal(needsWinpty([], { ...mintty, platform: 'linux', env: { TERM_PROGRAM: 'mintty' } }), false);
  assert.equal(needsWinpty([], { ...mintty, stdinTTY: true }), false, 'PowerShell / Windows Terminal');
  assert.equal(needsWinpty([], { ...mintty, env: { ...mintty.env, SAFEAGENTBOX_WINPTY: '1' } }), false, 'already bridged');
  assert.equal(needsWinpty([], { ...mintty, env: { ...mintty.env, SAFEAGENTBOX_NO_WINPTY: '1' } }), false);
});

test('needsWinpty: pipes in Git Bash are left alone unless the bridge is forced', () => {
  // A script or IDE running bash.exe also has MSYSTEM set and no console.
  const scripted = { platform: 'win32', stdinTTY: false, stdoutTTY: false, env: { MSYSTEM: 'MINGW64', TERM: 'xterm-256color' } };
  assert.equal(needsWinpty([], scripted), false, 'scripted use must not be hijacked');
  assert.equal(needsWinpty([], { ...scripted, env: { ...scripted.env, SAFEAGENTBOX_FORCE_WINPTY: '1' } }), true, 'explicit override');
});

test('winptyCandidates: EXEPATH first, then the default Git locations, then PATH', () => {
  const c = winptyCandidates({ EXEPATH: 'C:\\Tools\\Git\\bin', PATH: `C:\\x;D:\\y` });
  assert.deepEqual(c.slice(0, 2), ['C:\\Tools\\Git\\usr\\bin\\winpty.exe', 'C:\\Tools\\Git\\bin\\winpty.exe']);
  assert.equal(c.length, 6, '2 from EXEPATH + 2 default Git locations + 2 from PATH');
  assert.deepEqual(c.slice(-2), ['C:\\x\\winpty.exe', 'D:\\y\\winpty.exe']);
  assert.equal(winptyCandidates({}).length, 2, 'without EXEPATH/PATH only the default locations remain');
});

test('findWinpty: returns the first candidate that exists, else null', () => {
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'sab-winpty-'));
  try {
    const expected = path.join(tmp, 'usr', 'bin');
    fs.mkdirSync(expected, { recursive: true });
    fs.writeFileSync(path.join(expected, 'winpty.exe'), '');
    assert.equal(findWinpty({ EXEPATH: path.join(tmp, 'bin'), PATH: '' }), path.join(expected, 'winpty.exe'));
    // PATH entries are searched too (after the default Git locations).
    assert.equal(winptyCandidates({ PATH: expected }).at(-1), path.join(expected, 'winpty.exe'));
    assert.ok(findWinpty({ PATH: expected }));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  // A missing folder early in the list does not stop the search.
  const real = findWinpty({ EXEPATH: 'C:\\definitely\\not\\here', PATH: '' });
  if (process.platform === 'win32') assert.ok(real && fs.existsSync(real), 'falls back to the default Git location');
});
