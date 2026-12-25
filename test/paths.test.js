'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { IS_WIN, assignTargets, canonicalDir, collapseNested, isAncestorOrEqual, normalizeUserPath, protectedReason, samePath, sanitizeName, toPosix } = require('../lib/paths');
const { TOOL_DIR } = require('../lib/compose');
const { cleanup, makeTree } = require('./helpers');

test('path comparison is case-insensitive only on Windows', () => {
  assert.equal(samePath('C:\\Users\\Me', 'c:/users/me/'), IS_WIN);
  assert.ok(isAncestorOrEqual('/a/b', '/a/b/c'));
  assert.ok(isAncestorOrEqual('/a/b', '/a/b'));
  assert.ok(!isAncestorOrEqual('/a/b', '/a/bc'));
  assert.ok(!isAncestorOrEqual('/a/b', '/a'));
});

test('normalizeUserPath expands ~ and Git Bash drive paths', () => {
  const home = normalizeUserPath('~');
  assert.equal(samePath(home, os.homedir()), true);
  if (IS_WIN) {
    assert.equal(normalizeUserPath('/c/Users/x'), 'C:\\Users\\x');
    assert.equal(normalizeUserPath('C:/Users/x'), 'C:\\Users\\x');
    assert.equal(normalizeUserPath('"C:\\with space"'), 'C:\\with space');
  } else {
    assert.equal(normalizeUserPath('~/x'), path.join(os.homedir(), 'x'));
  }
});

test('canonicalDir resolves the real folder and rejects files', () => {
  const t = makeTree();
  try {
    assert.equal(canonicalDir(t.alpha), t.alpha);
    assert.equal(canonicalDir(path.join(t.root, 'ALPHA')), t.alpha); // true casing
    assert.throws(() => canonicalDir(path.join(t.root, 'notes.txt')), /not a folder/);
    assert.throws(() => canonicalDir(path.join(t.root, 'nope')), /folder not found/);
  } finally {
    cleanup(t.root);
  }
});

test('sanitizeName keeps names usable inside the container', () => {
  assert.equal(sanitizeName('two words'), 'two_words');
  assert.equal(sanitizeName('.hidden.'), 'hidden');
  assert.equal(sanitizeName('a/b:c'), 'a_b_c');
  assert.equal(sanitizeName('プロジェクト'), 'プロジェクト');
  assert.equal(sanitizeName('   '), 'folder');
  assert.equal(toPosix(IS_WIN ? 'C:\\a\\b' : '/a/b'), IS_WIN ? 'C:/a/b' : '/a/b');
});

test('protectedReason also refuses the data folder of an installed package, where the key files live', () => {
  const t = makeTree();
  try {
    const dataDir = path.join(t.root, 'data', 'safeagentbox'); // e.g. %APPDATA%\safeagentbox after "npm install -g"
    fs.mkdirSync(path.join(dataDir, 'secrets'), { recursive: true });
    const own = { toolDir: TOOL_DIR, dataDir };
    assert.match(protectedReason(dataDir, own), /safeagentbox data folder/);
    assert.match(protectedReason(path.join(dataDir, 'secrets'), own), /safeagentbox data folder/);
    assert.match(protectedReason(t.root, own), /contains the safeagentbox data folder/, 'nor any folder that contains it');
    assert.equal(protectedReason(t.alpha, own), null, 'an ordinary project folder is still fine');
    // In a git checkout the data folder is the tool folder itself: one reason, not two.
    assert.equal(protectedReason(TOOL_DIR, { toolDir: TOOL_DIR, dataDir: TOOL_DIR }), 'is the safeagentbox tool itself (it holds your API key files)');
    assert.equal(protectedReason(TOOL_DIR, { toolDir: TOOL_DIR, dataDir }), 'is the safeagentbox tool itself');
  } finally {
    cleanup(t.root);
  }
});

test('protectedReason refuses credentials, home, drives, system and the tool itself', () => {
  const t = makeTree();
  try {
    assert.equal(protectedReason(t.alpha, { toolDir: TOOL_DIR }), null, 'an ordinary project folder is fine');
    assert.match(protectedReason(path.join(t.root, '.ssh'), {}), /credentials folder/);
    assert.match(protectedReason(os.homedir(), {}), /home folder/);
    // Any dot-folder directly in the home folder is tool state, listed or not.
    assert.match(protectedReason(path.join(os.homedir(), '.some-unknown-tool'), {}), /settings or credentials folder inside your home folder/);
    assert.match(protectedReason(path.join(os.homedir(), '.aws', 'backup'), {}), /credentials folder/, 'deeper inside a listed one is refused by name');
    assert.equal(protectedReason(path.join(os.homedir(), 'Downloads'), {}), null, 'an ordinary folder in the home folder is fine');
    assert.match(protectedReason(path.dirname(os.homedir()), {}), IS_WIN ? /contains a user profile|contains your home/ : /contains/);
    assert.match(protectedReason(TOOL_DIR, { toolDir: TOOL_DIR }), /safeagentbox tool/);
    assert.match(protectedReason(path.join(TOOL_DIR, 'lib'), { toolDir: TOOL_DIR }), /safeagentbox tool/);
    if (IS_WIN) {
      assert.match(protectedReason('D:\\', {}), /entire drive|contains/);
      assert.match(protectedReason(path.join(process.env.SystemDrive || 'C:', 'Windows', 'System32'), {}), /Windows system folder/);
    } else {
      assert.match(protectedReason('/', {}), /filesystem root|contains/);
      assert.match(protectedReason('/etc', {}), /system folder/);
    }
  } finally {
    cleanup(t.root);
  }
});

test('collapseNested drops duplicates and covered folders, keeps stricter ones', () => {
  const rw = (host) => ({ host, ro: false });
  const ro = (host) => ({ host, ro: true });
  const base = IS_WIN ? 'C:\\p' : '/p';
  const sub = (n) => path.join(base, n);

  // Nested listed before and after its parent is caught both ways round.
  for (const list of [
    [rw(sub('a')), rw(sub('a', 'b'))],
    [rw(sub('a', 'b')), rw(sub('a'))],
  ]) {
    const { kept, dropped } = collapseNested(list);
    assert.deepEqual(kept.map((e) => e.host), [sub('a')]);
    assert.equal(dropped.length, 1);
  }
  // The same folder twice: read-only (the stricter access) wins.
  const dup = collapseNested([rw(sub('a')), ro(sub('a'))]);
  assert.equal(dup.kept.length, 1);
  assert.equal(dup.kept[0].ro, true);
  // A writable folder inside a read-only one is meaningful and stays.
  const stricter = collapseNested([ro(base), rw(sub('a'))]);
  assert.equal(stricter.kept.length, 2);
  // Read-only inside writable adds nothing.
  assert.equal(collapseNested([rw(base), ro(sub('a'))]).kept.length, 1);
});

test('assignTargets gives every folder a unique /workspace name', () => {
  const base = IS_WIN ? 'C:\\p' : '/p';
  const entries = [
    { host: path.join(base, 'one', 'src') },
    { host: path.join(base, 'two', 'src') },
    { host: path.join(base, 'two words') },
  ];
  assignTargets(entries);
  assert.deepEqual(
    entries.map((e) => e.target),
    ['/workspace/src', '/workspace/src-2', '/workspace/two_words'],
  );
});
