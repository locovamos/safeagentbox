'use strict';

// A name that a module imports but its sibling never exports arrives as
// `undefined` and fails far from its cause: `doctor` once answered
// "config.json — none" for everyone that way, without any error.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const files = [...fs.readdirSync(path.join(root, 'lib')).map((f) => path.join(root, 'lib', f)), path.join(root, pkg.bin[pkg.name])].filter((f) => f.endsWith('.js'));

test('every name a module imports from another one is really exported', () => {
  assert.ok(files.length > 5, 'the launcher and its modules were found');
  const missing = [];
  let checked = 0;
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    for (const [, names, , target] of source.matchAll(/const\s*\{([^}]+)\}\s*=\s*require\((['"])(\.[^'"]+)\2\);/g)) {
      const source_module = require(path.resolve(path.dirname(file), target));
      for (const entry of names.replace(/\/\/[^\n]*/g, '').split(',').map((s) => s.trim()).filter(Boolean)) {
        const wanted = (entry.split(':').pop() || entry).trim(); // `local: exported` renames the import
        checked += 1;
        if (!(wanted in source_module)) missing.push(`${path.relative(root, file)} imports "${wanted}" from ${target}, which does not export it`);
      }
    }
  }
  assert.ok(checked > 20, `imports were found to check (${checked})`);
  assert.deepEqual(missing, []);
});
