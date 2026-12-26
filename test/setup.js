'use strict';

// The data folder holds your own files: config.json, the API key files and
// the record of previous runs. Tests must never read or write the real one,
// so every test process gets a temporary folder of its own.

const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-test-data-'));
process.env.SAFEAGENTBOX_DATA = dir;
// The first screen asks Docker which agents have a saved login. Tests never
// talk to the real daemon: every Docker call fails at once instead.
process.env.SAFEAGENTBOX_DOCKER = path.join(dir, 'no-such-docker');
process.on('exit', () => {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort: a leftover temp folder harms nothing */
  }
});
