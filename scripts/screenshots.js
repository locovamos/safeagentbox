#!/usr/bin/env node
'use strict';

// Regenerates the README pictures (docs/screenshots) from the real screens:
// this drives the launcher on a scripted terminal — the same helpers the
// tests use — keeps every screen exactly as it was drawn, colours included,
// and hands the frames to scripts/render.py, which draws the still pictures
// and the animations. Nothing in the pictures is typed by hand, so they
// cannot drift from the interface.
//
//   node scripts/screenshots.js        needs Python 3 with Pillow for the last step
//
// The launcher gets an empty data folder of its own and a demo project, and
// Docker is not asked anything: which logins are kept is fixed below. So the
// pictures are the same on every computer, and show nothing of the one they
// were made on (the script refuses a screen that still would).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-pictures-'));
process.env.SAFEAGENTBOX_DATA = path.join(temp, 'data'); // no bookmarks, recent folders or previous run of this computer
process.env.SAFEAGENTBOX_DOCKER = path.join(temp, 'no-docker'); // should anything ask Docker, there is none to reach
// The screens use colours only on a colour terminal; a script's shell is not one.
process.env.TERM = 'xterm-256color';
delete process.env.NO_COLOR;

// The first screen asks Docker which agents have a kept login, and shows the
// answer a moment after it appears. Here that answer is fixed.
require(path.join(root, 'lib', 'docker')).listVolumes = () =>
  new Promise((resolve) => setTimeout(() => resolve(['safeagentbox-claude-home']), 300));

const { fakeTTY, press } = require(path.join(root, 'test', 'helpers'));
const { main } = require(path.join(root, 'lib', 'cli'));

// A demo project that stands in for D:\code in the pictures.
const demo = path.join(temp, 'code');
const make = (rel, content = '') => {
  fs.mkdirSync(path.dirname(path.join(demo, rel)), { recursive: true });
  fs.writeFileSync(path.join(demo, rel), content);
};
make('myproject/.env', 'DATABASE_URL=postgres://user:password@db/app\n');
make('myproject/.env.local', 'API_KEY=sk-local-1234567890\n');
make('myproject/.env.example', 'DATABASE_URL=\nAPI_KEY=\n');
make('myproject/config/api.pem', '-----BEGIN PRIVATE KEY-----\n');
make('myproject/config/keys/deploy.ppk', 'PuTTY-User-Key-File-2: ssh-rsa\n');
make('myproject/config/vpn/office.ovpn', 'client\nremote vpn.example.com 1194\n');
make('myproject/secrets/token.txt', 'ghp_demo\n');
make('myproject/src/app.js');
make('myproject/.git/HEAD', 'ref: refs/heads/main\n'); // makes myproject look like a git repository
make('api-specs/v2/README.md');

// The screens the README also shows on their own, with their window titles.
const STILLS = {
  'agent-picker': 'pick the agent',
  folders: 'mark the folders',
  settings: 'review, then start',
  'hidden-files': 'decide file by file',
  rules: 'hide rules',
  'rule-test': 'test a rule',
};

// The shell prompt and the command that start a session: the one line of the
// animations that the launcher did not write itself.
const PROMPT = '\x1b[1;36m❯\x1b[0m ';
const COMMAND = 'safeagentbox';

const SHOWN_AS = path.join('D:', 'code'); // what the demo folder is called in the pictures
const shown = (text) => text.split(demo).join(SHOWN_AS);
const own = [temp, fs.realpathSync(temp), os.homedir()].filter(Boolean);
const clean = (text) => {
  const out = shown(text);
  const leak = own.find((p) => out.includes(p));
  if (leak) throw new Error(`A screen would show a folder of this computer ("${path.basename(leak)}"); nothing was rendered.`);
  return out;
};

const shots = []; // single screens (screens.json -> <name>.png)

/**
 * One scripted run, recorded screen by screen. `play` walks through the screens with
 *   step(caption, ms, keys, still, wait)   press keys, then keep the screen for `ms`
 *   type(text, caption, ms, last)          type a text, one frame per character
 *   typeCommand(ms, last)                  type the command at the prompt
 *   beat(caption, ms, text)                keep a frame written here (no caption: the window is named after the tool only)
 *   pressKeys(keys)                        press keys without keeping the screen
 *   screen()                               the screen as it stands
 * and resolves when the run has ended.
 */
async function record(name, play) {
  const term = fakeTTY({ columns: 110, rows: 40 });
  // A frame is whatever was written since the last "clear from here down".
  const screen = () => term.text.split('\x1b[0J').at(-1);
  const story = [];
  const beat = (caption, ms, text) => {
    const file = `${name}-${story.length}.ansi`;
    fs.writeFileSync(path.join(temp, file), clean(text));
    story.push({ title: caption ? `safeagentbox — ${caption}` : 'safeagentbox', ms, file });
  };
  const keep = (caption, ms) => beat(caption, ms, `${PROMPT}${COMMAND}\n${screen()}`);
  const typeCommand = (ms = 60, last = 700) => {
    for (let n = 1; n <= COMMAND.length; n++) beat(null, n === COMMAND.length ? last : ms, PROMPT + COMMAND.slice(0, n));
  };
  const pressKeys = async (keys, wait = 350) => {
    await press(term, ...keys);
    // Let what happens in the background land: the count of secret files after
    // a folder is marked, Docker's answer about saved logins.
    await new Promise((r) => setTimeout(r, wait));
    await press(term); // and the redraw they cause
  };
  const step = async (caption, ms, keys = [], still = null, wait) => {
    await pressKeys(keys, wait);
    keep(caption, ms);
    if (still) {
      shots.push({ name: still, title: `safeagentbox — ${STILLS[still]}`, file: `${still}.ansi` });
      fs.writeFileSync(path.join(temp, `${still}.ansi`), clean(screen()));
    }
  };
  const type = async (text, caption, ms = 60, last = 700) => {
    for (const ch of text) {
      await press(term, ch);
      keep(caption, ms);
    }
    story[story.length - 1].ms = last; // the finished word stays a little
  };
  const done = main(['--dry-run'], { io: term.io });
  await play({ step, type, typeCommand, beat, pressKeys, screen });
  await done.catch(() => {});
  fs.writeFileSync(path.join(temp, `story-${name}.json`), JSON.stringify(story, null, 2));
  console.log(`  ${name}: ${story.length} screens`);
}

(async () => {
  const cwd = process.cwd();
  process.chdir(demo); // started from the folder that holds the projects

  // 1. A whole run, from the command to the plan.
  await record('demo', async ({ step, typeCommand, beat, pressKeys, screen }) => {
    beat(null, 700, PROMPT);
    typeCommand();
    await step('1 · pick the agent', 1600, [], null, 0); // the logins are still being asked for
    await step('1 · pick the agent', 900, ['down']); // … and here they are
    await step('1 · pick the agent', 1400, ['up'], 'agent-picker');
    await step('2 · mark the folders', 1600, ['enter']); // the browser opens on the folder safeagentbox was started from
    await step('2 · mark the folders', 500, ['down']);
    await step('2 · mark the folders', 1000, ['space']); // marked, writable: no secret-looking files in it
    await step('2 · mark the folders', 500, ['down']);
    await step('2 · mark the folders', 1300, ['space']); // this one has some
    await step('2 · mark the folders', 700, ['p']); // the folder the agent starts in
    await step('2 · mark the folders', 500, ['up']);
    await step('2 · mark the folders', 1600, ['m'], 'folders'); // read-only
    await step('3 · review, then start', 2200, ['down', 'down', 'enter']); // "[ Done: 2 marked ]"
    await step('3 · review, then start', 1500, ['right'], 'settings'); // network: allowlist only
    await step('3 · review, then start', 600, ['down']);
    await step('3 · review, then start', 600, ['down']);
    await step('3 · review, then start', 600, ['down']);
    await step('4 · decide file by file', 2400, ['enter'], 'hidden-files');
    await step('4 · decide file by file', 600, ['down', 'down']);
    await step('3 · review, then start', 800, ['escape']); // back one step; nothing chosen is lost
    await step('3 · review, then start', 1300, ['down', 'down', 'down', 'down', 'down', 'down']); // "Extra agent arguments"
    await step('3 · review, then start', 1400, ['down']); // "Start Claude Code"
    await pressKeys(['enter']);
    // The run ends on the plan. The dry run prints the docker command and the
    // session file below it; those stay out of the picture.
    for (let i = 0; i < 100 && !screen().includes('└─ session'); i++) await new Promise((r) => setTimeout(r, 50));
    const out = screen().split('\n');
    const from = out.findIndex((line) => line.includes('┌─ safeagentbox'));
    const to = out.findIndex((line) => line.includes('└─ session'));
    if (from < 0 || to < from) throw new Error('The plan was not printed as expected.');
    beat('5 · the plan, before anything starts', 6000, `${PROMPT}${COMMAND}\n${out.slice(from, to + 1).join('\n')}`);
  });

  // 2. A rule written in the menu: a regular expression, tested on the marked
  //    folders, and saved for every run.
  await record('rules', async ({ step, type, typeCommand, beat, pressKeys }) => {
    beat(null, 700, PROMPT);
    typeCommand();
    await step('1 · pick the agent', 1200, ['enter']); // Claude Code, straight away
    await step('2 · mark the folders', 1000, ['down', 'space', 'down', 'space', 'p', 'up', 'm']); // as in the other animation
    await step('3 · review, then start', 1600, ['down', 'down', 'enter']);
    await step('4 · hide rules', 1500, ['down', 'down', 'down', 'down', 'enter']);
    await step('4 · hide rules: what should it do?', 900, ['enter']); // Add a rule: hide files
    await step('4 · hide rules: how does it find them?', 900, ['enter']); // … by name, at any depth
    await step('4 · hide rules: how does it find them?', 1200, ['down', 'down']); // … rather by regular expression
    await step('4 · hide rules: the pattern', 900, ['enter']);
    await type('\\.(ppk|ovpn)$', '4 · hide rules: the pattern'); // one rule for two kinds of key files
    await step('5 · see what it does', 2800, ['enter'], 'rule-test');
    await step('5 · see what it does', 900, ['down']); // Save it for every run
    await step('6 · saved in config.json', 2200, ['enter'], 'rules');
    await step('7 · back to the settings', 1400, ['down', 'down', 'enter']);
    await step('7 · back to the settings', 3000, []); // "Hide rules (1)"
    await pressKeys(['ctrl-c']); // the pictures end here; nothing is started
  });

  process.chdir(cwd); // leave the folder before deleting it: Windows refuses otherwise
  fs.writeFileSync(path.join(temp, 'screens.json'), JSON.stringify(shots, null, 2));
  const rendered = spawnSync('python', [path.join(__dirname, 'render.py'), temp, path.join(root, 'docs', 'screenshots')], { stdio: 'inherit' });
  if (rendered.error || rendered.status !== 0) {
    console.error('The screens were captured, but could not be rendered (needs Python 3 with Pillow: "pip install Pillow").');
    console.error(`Frames kept in: ${temp}`);
    process.exit(1);
  }
  fs.rmSync(temp, { recursive: true, force: true });
  console.log(`Rendered ${shots.length} screens and 2 animations to docs${path.sep}screenshots.`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
