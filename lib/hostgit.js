'use strict';

// Reads a handful of NON-secret git settings from the host for the primary
// workspace and mirrors them into the sandbox. A Windows bind mount looks
// different to git inside Linux (every file root-owned and 0777, CRLF
// checkouts); mirroring the host's own settings keeps `git status` clean
// instead of showing every file as modified.

const { spawnSync } = require('child_process');
const { IS_WIN } = require('./paths');

const MIRRORED = ['core.autocrlf', 'core.eol', 'core.filemode', 'core.ignorecase', 'core.symlinks'];
const IDENTITY = ['user.name', 'user.email'];

/** Effective value of one git setting for `cwd` (system + global + local), or null. */
function gitValue(cwd, key) {
  let r;
  try {
    r = spawnSync('git', ['-C', cwd, 'config', '--get', key], { encoding: 'utf8', windowsHide: true });
  } catch {
    return null;
  }
  if (r.error || r.status !== 0) return null;
  return r.stdout.trim() || null;
}

/** [[key, value], ...] to pass through GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n. */
function collectGitSettings(cwd) {
  const pairs = [];
  for (const key of MIRRORED) {
    const value = gitValue(cwd, key);
    if (value !== null) pairs.push([key, value]);
  }
  // Windows never records the executable bit; the mount reports every file as 0777.
  if (IS_WIN && !pairs.some(([k]) => k === 'core.filemode')) pairs.push(['core.filemode', 'false']);
  for (const key of IDENTITY) {
    const value = gitValue(cwd, key);
    if (value !== null) pairs.push([key, value]);
  }
  return pairs;
}

module.exports = { collectGitSettings, gitValue };
