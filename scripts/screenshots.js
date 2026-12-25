#!/usr/bin/env node
'use strict';

// Regenerates the README pictures (docs/screenshots) from the real screens:
// this drives the launcher on a scripted terminal — the same helpers the
// tests use — keeps every screen exactly as it was drawn, colours included,
// and hands the frames to scripts/render.py, which draws the still pictures
// and the animation. Nothing in the pictures is typed by hand, so they
// cannot drift from the interface.
//
//   node scripts/screenshots.js        needs Python 3 with Pillow for the last step

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'safeagentbox-screenshots-'));
// An empty data folder of its own: no bookmarks or recent folders from the
// machine this runs on may leak into the pictures.
process.env.SAFEAGENTBOX_DATA = path.join(temp, 'data');
// The screens use colours only on a colour terminal; a script's shell is not
// one, so say that this is.
process.env.TERM = 'xterm-256color';
delete process.env.NO_COLOR;

const { fakeTTY, press } = require(path.join(root, 'test', 'helpers'));
const { main } = require(path.join(root, 'lib', 'cli'));

// A demo project that stands in for D:\code in the pictures.
const demo = path.join(temp, 'demo');
const make = (rel, content = 'x') => {
  fs.mkdirSync(path.dirname(path.join(demo, rel)), { recursive: true });
  fs.writeFileSync(path.join(demo, rel), content);
};
make('myproject/.env', 'DATABASE_URL=postgres://user:password@db/app\n');
make('myproject/.env.local', 'API_KEY=sk-local-1234567890\n');
make('myproject/.env.example', 'DATABASE_URL=\nAPI_KEY=\n');
make('myproject/config/api.pem', '-----BEGIN PRIVATE KEY-----\n');
make('myproject/secrets/token.txt', 'ghp_demo\n');
make('myproject/src/app.js', '');
make('myproject/.git/HEAD', 'ref: refs/heads/main\n');
make('api-specs/v2/README.md', '');

// The screens the README also shows on their own, with their window titles.
const STILLS = {
  'agent-picker': 'pick the agent',
  'folders-start': 'mark folders',
  folders: 'two folders marked',
  settings: 'review, then start',
  'hidden-files': 'review hidden files',
};

// The shell prompt and the command that starts a session: the one line of
// the animation that the launcher did not write itself.
const PROMPT = '\x1b[1;36m❯\x1b[0m ';
const COMMAND = 'safeagentbox';

(async () => {
  const term = fakeTTY({ columns: 100, rows: 40 });
  // A frame is whatever was written since the last "clear from here down".
  const screen = () => term.text.split('\x1b[0J').at(-1);
  const cwd = process.cwd();
  process.chdir(demo);
  const done = main(['--dry-run'], { io: term.io }); // network: full at first

  const shots = []; // single screens (screens.json -> <name>.png)
  const story = []; // the same run in order (story.json -> demo.gif)
  const fake = (raw) => raw.split(demo).join('D:' + path.sep + 'code');
  const shot = (name, title, raw) => {
    shots.push({ name, title, file: `${name}.ansi` });
    fs.writeFileSync(path.join(temp, `${name}.ansi`), fake(raw));
  };
  const beat = (title, ms, text) => {
    const file = `story-${String(story.length).padStart(2, '0')}.ansi`;
    story.push({ title, ms, file });
    fs.writeFileSync(path.join(temp, file), fake(text));
  };
  // Press keys, then record the screen: for the animation (under the command
  // line, with how long it stays) and, when `still` names one, as a still.
  const step = async (caption, ms, keys = [], still = null) => {
    await press(term, ...keys);
    await press(term); // give the scan for secret files a moment to finish too
    const raw = screen();
    beat(`safeagentbox — ${caption}`, ms, `${PROMPT}${COMMAND}\n${raw}`);
    if (still) shot(still, `safeagentbox — ${STILLS[still]}`, raw);
  };

  // The command being typed.
  beat('safeagentbox', 600, PROMPT);
  for (let n = 1; n <= COMMAND.length; n++) {
    beat('safeagentbox', n === COMMAND.length ? 700 : 80, PROMPT + COMMAND.slice(0, n));
  }

  await step('1 · pick the agent', 1800, [], 'agent-picker');
  await step('1 · pick the agent', 500, ['down']);
  await step('1 · pick the agent', 450, ['up']);
  await step('2 · mark folders', 1800, ['enter'], 'folders-start'); // Claude Code: the browser opens on the folder we started from
  await step('2 · mark folders', 450, ['down']); // api-specs
  await step('2 · mark folders', 1100, ['space']); // marked, writable
  await step('2 · mark folders', 450, ['down']); // myproject
  await step('2 · mark folders', 900, ['space']);
  await step('2 · mark folders', 1000, ['p']); // the folder the agent starts in
  await step('2 · mark folders', 400, ['up']); // api-specs again
  await step('2 · mark folders', 1500, ['m'], 'folders'); // read-only
  await step('3 · review, then start', 1800, ['escape']); // done: the settings, with every mount listed
  await step('3 · review, then start', 1400, ['right'], 'settings'); // network: allowlist only
  await step('3 · review, then start', 450, ['down']); // Resources
  await step('3 · review, then start', 550, ['down']); // Hide secret files
  await step('3 · review, then start', 450, ['down']); // Review hidden files
  await step('4 · decide file by file', 1900, ['enter'], 'hidden-files');
  await step('4 · decide file by file', 700, ['down', 'down']);
  await step('3 · review, then start', 700, ['escape']); // back to the settings
  await step('3 · review, then start', 900, ['down', 'down', 'down', 'down', 'down', 'down']); // Start Claude Code

  await press(term, 'enter');
  const code = await done;
  process.chdir(cwd); // leave the folder before deleting it: Windows refuses otherwise
  // The run ends on the plan. The dry run prints the command and the session
  // file below it; those stay out of the picture.
  const out = screen().split('\n');
  const from = out.findIndex((line) => line.includes('┌─ safeagentbox'));
  const to = out.findIndex((line) => line.includes('└─ session'));
  if (from < 0 || to < from) throw new Error('The plan was not printed as expected.');
  beat('safeagentbox — 5 · the plan, before anything starts', 5000, `${PROMPT}${COMMAND}\n${out.slice(from, to + 1).join('\n')}`);

  fs.writeFileSync(path.join(temp, 'screens.json'), JSON.stringify(shots, null, 2));
  fs.writeFileSync(path.join(temp, 'story.json'), JSON.stringify(story, null, 2));
  const rendered = spawnSync('python', [path.join(__dirname, 'render.py'), temp, path.join(root, 'docs', 'screenshots')], { stdio: 'inherit' });
  if (rendered.error || rendered.status !== 0) {
    console.error('The screens were captured, but could not be rendered (needs Python 3 with Pillow: "pip install Pillow").');
    console.error(`Frames kept in: ${temp}`);
    process.exit(1);
  }
  fs.rmSync(temp, { recursive: true, force: true });
  console.log(`Rendered ${shots.length} screens and a ${story.length}-screen animation to docs${path.sep}screenshots (dry run exited with ${code}).`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
