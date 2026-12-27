#!/usr/bin/env node
'use strict';

// Entry point. Under Git Bash (mintty) there is no console to draw on, so the
// launcher re-launches itself through winpty first — see lib/winpty.js.

const { spawnSync } = require('child_process');
const { findWinpty, needsWinpty } = require('../lib/winpty');

// Folder reads (and git, Docker calls) go through a small pool of threads; a
// few more keep one slow disk from making the others wait. Must be set
// before anything runs.
process.env.UV_THREADPOOL_SIZE ||= '8';

const argv = process.argv.slice(2);

if (needsWinpty(argv)) {
  const winpty = findWinpty();
  if (winpty) {
    const r = spawnSync(winpty, [process.execPath, __filename, ...argv], {
      stdio: 'inherit',
      env: { ...process.env, SAFEAGENTBOX_WINPTY: '1' },
    });
    if (r.error) process.stderr.write(`winpty could not be started (${r.error.message}). Run this from PowerShell or Windows Terminal instead.\n`);
    process.exit(r.status == null ? 1 : r.status);
  }
  process.stderr.write(
    'Git Bash (mintty) was detected but winpty.exe was not found, so the menus and the agents cannot draw here.\n' +
      'Run this from PowerShell or Windows Terminal instead.\n',
  );
  process.exit(1);
}

require('../lib/cli')
  .main(argv)
  .then(
    (code) => {
      // Let piped output flush; terminal writes are synchronous anyway.
      process.exitCode = code;
      process.stdout.write('', () => process.exit(code));
    },
    (err) => {
      process.stderr.write(`Unexpected error: ${err && err.stack ? err.stack : err}\n`);
      process.exit(1);
    },
  );
