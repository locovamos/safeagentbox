# safeagentbox

**Run Claude Code, Kimi Code, opencode and pi inside a locked-down Docker sandbox, with access to only the folders you pick.**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](#license)
![Agents](https://img.shields.io/badge/agents-Claude%20Code%20%7C%20Kimi%20Code%20%7C%20opencode%20%7C%20pi-8A2BE2)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-339933)
![Docker Compose](https://img.shields.io/badge/Docker%20Compose-%3E%3D2.24-2496ED)
![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)

[Quick start](#quick-start) · [Usage](#usage) · [Security](#security) · [Hidden files](#hidden-files-secrets-inside-a-folder) · [Configuration](#configuration) · [Limitations](#what-it-does-not-protect-against) · [Troubleshooting](#troubleshooting)

---

Coding agents run shell commands, read files and follow instructions they find in those files.
With your own user's permissions, a mistake or a prompt injection can reach everything you can: SSH keys, cloud credentials, `.env` files, every other project on the disk.

`safeagentbox` runs the agent in a container where none of that exists.
You choose the folders, and only those are mounted.
Secret files inside them are hidden from the agent.
The network can be cut down to an allowlist or switched off.
And nothing starts before you have seen exactly what the agent will get.

Everything else on the computer — your home folder, SSH keys, browser profile, other projects, the other agents' logins — does not exist as far as the agent is concerned.

![safeagentbox in use: the command is typed, an agent is picked, two folders are marked (one of them read-only), every setting and every hidden file is reviewed, and the plan is printed before the session starts](docs/screenshots/demo.gif)

*One whole run, from `safeagentbox` to the plan. These are the real screens, recorded from a dry run on a demo folder; the still pictures in [Usage](#usage) are easier to read.*

## Features

- **Four agents.** Claude Code, Kimi Code, opencode and pi are installed in the image, and their own arguments are passed through.
- **Only the folders you pick exist.** Browse and mark them in a terminal menu, each one writable or read-only. Drive roots, your home folder and credential folders are refused.
- **Secrets inside those folders are hidden.** `.env` files, private keys and credential folders appear empty and read-only to the agent, and you decide file by file.
- **Closed by default.** Non-root user, read-only root filesystem, all capabilities dropped, no networking. Each session adds only what you chose, in a plain YAML file you can read first.
- **Three network modes.** Full internet, an allowlist proxy reached from an internal network, or offline.
- **Logins stay separate.** Each agent keeps its own home volume, and an API key file is passed to one agent only.
- **Bounded.** CPU, memory and process limits for every session.
- **Installs with npm, no dependencies.** The launcher uses only Node built-ins; Docker Compose does the rest.

## Quick start

### Requirements

| | |
|---|---|
| Docker | with **Compose v2.24+** (the `docker compose` command) |
| Node.js | **18+** |
| npm packages | none |

The launcher only needs `docker compose`, so it is written for Windows, Linux and macOS alike.
It has only been tested on Windows, with Docker Desktop on the WSL2 backend.

| | Windows | Linux | macOS |
|---|---|---|---|
| Docker | Docker Desktop (WSL2 backend) | Docker Engine + the Compose plugin | Docker Desktop |
| Tested | yes | not yet | not yet |
| Terminal for the menus | PowerShell or Windows Terminal | any | any |

On Windows the WSL2 backend matters for one thing: it shares all your drives with Docker, so any folder can be mounted.
The Hyper-V backend should work too once the drive is shared (Settings → Resources → File sharing), but that has not been tested.

Git Bash (mintty) gives programs pipes instead of a console, so there the launcher re-launches itself through `winpty`, which ships with Git for Windows.
That bridge is covered by unit tests but has not been tried in a live Git Bash window, and the agents' full-screen interfaces render best in Windows Terminal anyway.

### Install

```sh
npm install -g safeagentbox
```

That is all. The launcher has nothing to download or compile itself; it builds the Docker image the first time it needs it.

Straight from GitHub, without going through the npm registry:

```sh
npm install -g github:locovamos/safeagentbox
```

Or from a checkout:

```sh
git clone https://github.com/locovamos/safeagentbox.git
cd safeagentbox
npm link                                             # optional: a global `safeagentbox` command
```

In a clone without `npm link`, run it from the folder with `node bin/safeagentbox.js`.

### First run

```sh
safeagentbox doctor    # checks Docker, the images, the networks, the terminal and your files
safeagentbox           # the menu; builds the image on first use (about 1.3 GB)
```

`safeagentbox build` builds the image ahead of time, and `safeagentbox update` rebuilds it with the newest agents.

### Logging in and API keys

The agents start signed-out. There are two ways to sign in, and neither puts anything into your own configuration:

1. **Log in once inside the sandbox.** The login is stored in that agent's own volume and reused next time. Claude Code prints a URL to open in your normal browser; Kimi Code uses `kimi login`; opencode uses `opencode auth login`; pi uses `pi auth` or reads a key from the environment.
2. **API key files.** In the `secrets` folder of [your safeagentbox folder](#where-your-files-live), create `claude.env` from [`secrets/claude.env.example`](secrets/claude.env.example) (same for `kimi`, `opencode` and `pi`) and fill in the key. Each file is passed to its own agent only. See [`secrets/README.md`](secrets/README.md).

`safeagentbox doctor` lists the key files it finds.
`--ephemeral-home` starts the agent with a blank, temporary home that is deleted afterwards, for a one-off task you do not want remembered.

### Where your files live

safeagentbox keeps a few files of its own: `config.json` (optional), the API key files and its run state (session files, the previous run, recent folders, and the empty file that covers hidden secrets).
They live in one folder that an update never replaces:

| Installed with | Your safeagentbox folder |
|---|---|
| `npm install -g` | Windows `%APPDATA%\safeagentbox` · macOS `~/Library/Application Support/safeagentbox` · Linux `$XDG_CONFIG_HOME/safeagentbox`, by default `~/.config/safeagentbox` |
| `git clone` | the clone itself |

`safeagentbox doctor` prints the folder and what is in it, and `SAFEAGENTBOX_DATA=/some/other/folder` moves it.
Whichever folder it is, the launcher refuses to mount it, because it holds your keys.

## Usage

### Interactive

`safeagentbox` with no options opens three screens.
The pictures are the real screens, recorded from a dry run on a demo folder.

**1. Pick the agent.**

![The agent picker: Claude Code, Kimi Code, opencode and pi, with the command and the npm package each one runs](docs/screenshots/agent-picker.png)

**2. Mark folders.** This screen decides exactly what the agent will be able to see.
At first nothing is marked, and nothing is mounted until you mark it:

![The folder browser on a demo folder: api-specs and myproject are listed, nothing is marked yet](docs/screenshots/folders-start.png)

Here `api-specs` is marked read-only and `myproject` writable, and `myproject` is the start folder:

![The same folder browser with api-specs marked read-only, and myproject writable and chosen as the start folder](docs/screenshots/folders.png)

| Key | Does |
|---|---|
| `↑` `↓` (or `k` `j`) | move |
| `Enter` (or `→`) | open the folder under the cursor |
| `Backspace` (or `←`) | go up one folder |
| `Space` | mark or unmark the folder under the cursor |
| `.` | mark the folder you are looking at |
| `m` | switch that marked folder between writable and read-only |
| `p` | make it the start folder (`*`) |
| `t` (or `:`) | type a path |
| `h` | show or hide system folders such as `node_modules` |
| `r` | refresh |
| `1`–`9` | jump to the start folder, your home folder, a drive (Windows), a bookmark or a recent folder |
| `Esc` | done. With nothing marked, the folder you are looking at is used |
| `Ctrl-C` | cancel |

A folder that would expose too much is refused (see [Guarantees](#guarantees)), and a folder inside a marked one adds nothing, so it is skipped.
Repositories are marked `[git]`.

**3. Review, then start.** Every mount and every hidden file is listed on this screen, and **Start** is the confirmation.

![The review screen: the two mounted folders, the network mode set to allowlist only, resources, hide secret files, review hidden files, keep login and settings, extra agent arguments, and the Start button](docs/screenshots/settings.png)

| Row | Does |
|---|---|
| Network | `←`/`→` or `Enter` to switch between full internet, allowlist only and offline |
| Resources | The CPU, memory and process limits: `light`, `standard` or `heavy` |
| Hide secret files | Off means the agent can read every `.env`, key and credential folder inside the mounted folders |
| Review hidden files (N) | The per-file checklist, see [Deciding file by file](#deciding-file-by-file) |
| Keep login & settings | Keep the agent's home volume between runs, or start with a temporary home |
| Extra agent arguments | Added after the agent's own command, for example `--continue` |
| Start / Change folders / Cancel | What they say; `Esc` cancels the run |

### Command line

```text
safeagentbox [run] [options] [folder ...] [-- <agent arguments>]
safeagentbox shell [options] [folder ...] [-- <command>]
```

```sh
safeagentbox                                       # interactive
safeagentbox ~/code/myproject                      # this folder, then pick the agent
safeagentbox -a kimi ~/code/app --ro ~/docs/api-specs
safeagentbox -a opencode . -- --auto               # everything after -- goes to the agent
safeagentbox --net allowlist -a claude .           # only the allowlisted domains
safeagentbox --keep .env.production -a claude .    # leave that one file readable
safeagentbox --last                                # same setup as the previous run
safeagentbox -a claude -n .                        # dry run: plan, session file and command; nothing runs
safeagentbox shell ~/code/myproject                # a plain bash shell inside the same sandbox
```

#### Options

| Option | Meaning |
|---|---|
| `-a`, `--agent <id>` | `claude`, `kimi`, `opencode` or `pi` |
| `<folder>`, `--rw <folder>` | a folder the agent may read **and write**; repeatable |
| `--ro <folder>` | a folder the agent can only read; repeatable |
| `--cwd <folder>` | the writable folder the agent starts in (default: the first one) |
| `-l`, `--last` | reuse the agent, folders and settings of the previous run |
| `--net <mode>` | `full` (default), `allowlist` or `off`. See [Network modes](#network-modes) |
| `--res <profile>` | `light`, `standard` (default) or `heavy`. See the table below |
| `--cpus <n>`, `--memory <4g>`, `--pids <n>` | override the profile's limits |
| `--ephemeral-home` | start with a blank, temporary home: no saved login, nothing kept |
| `--hide <pattern>` | also hide matching files; repeatable |
| `--keep <pattern>` | leave matching files readable; repeatable. See [Hidden files](#hidden-files-secrets-inside-a-folder) |
| `--no-hide` | hide nothing |
| `-y`, `--yes` | no menus: use the given flags and the defaults |
| `-n`, `--dry-run` | print the plan, the session file and the docker command; nothing runs |
| `--no-build` | fail instead of building a missing image |
| `--pull` | pull the base images when building |
| `--allow-protected` | allow locations that are refused by default, with a warning |
| `--verbose` | also print the docker command, and error details |
| `-h`, `--help` | the help text |
| `-v`, `--version` | the version |

`--network`, `--resources` and `--primary` are long aliases of `--net`, `--res` and `--cwd`.
`--last` repeats the agent, folders, network, resources, home setting, arguments and your hidden-file choices.
`--hide` and `--keep` patterns are given again each time, so an exposure is always explicit.

| Profile | CPUs | Memory | Processes |
|---|---|---|---|
| `light` | 2 | 2 GB | 256 |
| `standard` | 4 | 4 GB | 1024 |
| `heavy` | 8 | 8 GB | 4096 |

**Arguments after `--`** go to the agent untouched.
The flag that lets each agent act without asking for confirmation:

| Agent | Command | Flag |
|---|---|---|
| Claude Code | `claude` | `--dangerously-skip-permissions` |
| Kimi Code | `kimi` | `--yolo` |
| opencode | `opencode` | `--auto` |
| pi | `pi` | none; it runs its tools unless `--tools` narrows them |

Such a flag removes the agent's own prompts, so the mounts and the network mode are then its only limits.

#### Other commands

| Command | Does |
|---|---|
| `safeagentbox build` | build the sandbox image and the proxy image |
| `safeagentbox update` | look up the newest agent versions and rebuild with them |
| `safeagentbox list` | running sessions and the agents' home volumes |
| `safeagentbox stop [session]` | stop and remove running sessions (`--all` for every one) |
| `safeagentbox clean [session]` | remove leftover stopped containers (`--all` for every one) |
| `safeagentbox doctor` | check Docker, the images, the networks and the terminal, and list your files: `config.json` and the key files |

`safeagentbox list` also prints the `docker exec` command that attaches a second terminal to a running session.

## Security

### The plan

Before anything starts, the launcher prints what the agent is about to get.
It is written from the session it is about to run, not from your answers, so a folder that was skipped or a file that stays readable shows up in it too:

```text
┌─ safeagentbox
│ Agent     Claude Code
│ Network   Allowlist only — only the domains in egress/allowlist.txt (model APIs, package registries)
│ Limits    4 CPUs · 4 GB RAM · 1024 processes
│ Home      safeagentbox-claude-home  (kept between runs)
│ Starts in /workspace/myproject
│ Hidden    3 files and 1 folder, e.g. .env, .env.local, config/api.pem — empty and read-only for the agent
│ Mounts
│   rw * /workspace/myproject              ← D:\code\myproject
│          hides  .env
│          hides  .env.local
│          hides  config/api.pem
│          hides  secrets
│   ro   /workspace/api-specs              ← D:\code\api-specs
└─ session 20261225-173000-claude
```

| Row | Means |
|---|---|
| `Agent` | The agent that will run |
| `Network` | The network mode, and what it lets through |
| `Limits` | The CPU, memory and process limits of the session |
| `Home` | The agent's own volume, kept between runs, or a temporary one |
| `Starts in` | The folder the agent starts in: the `*` of the mount list |
| `Hidden` | What was found and covered: empty and read-only for the agent |
| `Readable` | Only when something stays readable on purpose (`--keep`, `--no-hide`, or your choice in the review) |
| `Mounts` | Every mounted folder: `rw` or `ro`, its name inside the sandbox, and where it is on your computer |
| `hides` / `shows` | Under each mount: the files covered inside it, and those left readable on purpose |

`--dry-run` prints the plan, the session file and the exact docker command, and starts nothing.

### How a session is built

`docker-compose.yml` is the locked-down base, and it is never changed per session.
For each run the launcher writes a small session file (`state/sessions/<id>.yml` in [your safeagentbox folder](#where-your-files-live), plain YAML) that adds **only** what you chose, and then runs:

```text
docker compose --project-directory <path to safeagentbox> \
  -f docker-compose.yml -f <session>.yml -p <session> \
  [--profile egress] run --rm -- <agent>
```

`--profile egress` is added for `--net allowlist`, so that the proxy starts too.
`--dry-run` prints the session file and the exact command without starting anything.

### Guarantees

| Guarantee | How |
|---|---|
| The agent sees only your marked folders | Bind mounts; the rest of the disk is never mounted. Read-only mounts are enforced by the kernel (`Read-only file system`) |
| It cannot read your logins, SSH keys, `.aws`, `.config`, … | Nothing from your home folder is mounted, and the launcher **refuses** to mount a drive root, your home folder, any dot-folder in it, known credential folders, and safeagentbox's own folders, where its key files are (`--allow-protected` overrides, with a warning) |
| Secrets *inside* a mounted folder (`.env`, private keys, `.aws`, `secrets/`, …) stay unreadable | Hidden by default: before each run the mounted folders are scanned, and each match is covered inside the sandbox by an empty, read-only file or folder. Nothing on your disk is changed. See [Hidden files](#hidden-files-secrets-inside-a-folder) |
| Each agent only has its own credentials | One named volume per agent (`safeagentbox-<agent>-home`); optional API keys live in `secrets/<agent>.env` in [your safeagentbox folder](#where-your-files-live) and are passed to that agent only |
| It cannot become root or escalate | Non-root user (uid 1000), all capabilities dropped, `no-new-privileges`, no setuid binaries in the image, default seccomp profile |
| It cannot trash the container's system | Read-only root filesystem; only `/home/agent` (volume), `/tmp` (tmpfs) and your writable mounts are writable |
| It cannot exhaust the machine | CPU, memory and process-count limits per session; on Windows and macOS everything also stays inside Docker Desktop's VM |
| It cannot phone home to arbitrary hosts | `--net allowlist`: the container sits on an internal network with **no route to the internet**; a Squid proxy is its only exit and forwards solely to the domains in `egress/allowlist.txt`. `--net off` removes networking entirely |
| No secrets in images or logs | API keys are never baked into images or written to session files |

Folders are mounted by their real path, so a junction cannot quietly point somewhere else.

### Network modes

| `--net` | Meaning |
|---|---|
| `full` (default) | Normal internet access, which is what agents expect |
| `allowlist` | Only the domains in [`egress/allowlist.txt`](egress/allowlist.txt): the agents' APIs plus package registries and GitHub. Edit the file to add your provider, or comment out the "optional dev egress" block for a strict **model-APIs-only** sandbox |
| `off` | No network at all. Agents that support it are happiest with auto-approve here (Claude Code's own help recommends `--dangerously-skip-permissions` only for sandboxes without internet) |

### Hidden files (secrets inside a folder)

A folder you mount is mounted whole, including its `.env`.
So before every run the launcher scans the mounted folders and **hides everything that looks like a secret**.
This is on by default and matches:

- `.env`, `.env.*`, but not the templates `.env.example`, `.env.sample`, `.env.template`, `.env.dist` and `.env.defaults`
- private keys and stores: `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `id_rsa*`, `id_ed25519*`, `id_ecdsa*`, `id_dsa*`
- credential files: `.netrc`, `_netrc`, `.git-credentials`, `.htpasswd`, `.pgpass`, `credentials.json`, `*service-account*.json`, `*service_account*.json`, `*.tfvars`, `*.kdbx`
- credential folders: `.ssh`, `.aws`, `.azure`, `.gnupg`, `.kube`, `secrets`, `.secrets`

#### How it works

Your files are not touched.
Inside the sandbox each hidden file is covered by an empty, read-only file, and each hidden folder by an empty, read-only one.
The agent reads nothing from them, cannot write to them (`Read-only file system`), cannot delete or replace them (`Device or resource busy`), and the real content never enters the sandbox.

For the plan above, the session file contains (shortened):

```yaml
volumes:
  - type: bind
    source: "D:/code/myproject"
    target: "/workspace/myproject"
  # Hidden files: covered by an empty, read-only file.
  - type: bind
    source: "<your safeagentbox folder>/state/masks/empty"
    target: "/workspace/myproject/.env"
    read_only: true
# Hidden folders: empty and read-only for the agent.
tmpfs:
  - "/workspace/myproject/secrets:mode=0555,size=1m"
```

The agent does still see that *a file with that name exists*: hidden means empty, not invisible.
Everything is shown before the agent starts.
The plan lists each hidden file under its mount (`hides …`), and whatever stays readable is listed just as plainly (a `Readable` row and `shows …`).

#### Deciding file by file

The settings screen has **Hide secret files** and **Review hidden files (N)**, a checklist where `Space` switches a file between `hidden` and `visible`:

![The hidden files screen: .env, .env.local, config/api.pem and the secrets folder, each switched to hidden, with the rule that matched it](docs/screenshots/hidden-files.png)

From the command line:

| Flag | Effect |
|---|---|
| `--keep <pattern>` | Leave matching files readable, for example `--keep .env.production` when the agent has to run the app. They are listed in the plan as `Readable` |
| `--hide <pattern>` | Hide more, for example `--hide '*.kdbx'` or `--hide deploy/*.json` |
| `--no-hide` | Hide nothing. The plan then says so under `Hidden` |

A pattern without a slash matches the file name at any depth; a slash anchors it to the mounted folder; `*` and `**` are wildcards; an existing path is taken literally.
Rules that should apply to every run go into `maskPatterns` in `config.json`, where a leading `!` means "not a secret".

#### Limits of hiding

- **Only names are matched.** A secret in an unusually named file (`config.json`, `settings.py`, a `.txt` of tokens) stays readable unless you add a pattern for it.
- **Big folders are not scanned fully.** Dependencies, caches and build output (`node_modules`, `dist`, `.git`, `.venv`, …) are skipped, and the scan stops after 20 000 entries, 12 levels or 3 seconds per mounted folder. The plan says so when that happens; add paths with `--hide`.
- **Links are reported, not hidden.**
- **Git keeps the secret.** A `.env` that was committed is still in the history, so `git show HEAD:.env` reads it even while the file is hidden. The plan marks such files `(tracked by git)`. And because a hidden file looks empty, `git status` inside the sandbox reports it as modified: tell the agent to leave it alone, or use `--keep`.
- **A renamed folder breaks.** If the agent renames a folder that contains a hidden file, that folder cannot be listed inside the sandbox anymore (`ls` says it does not exist) until it is renamed back or a new session starts. This was seen on Docker Desktop for Windows; the files on the host are fine.
- **Files created during the session** are not hidden. They are the agent's own.

### Git inside the sandbox

A Windows folder seen from Linux confuses git: every file looks executable and owned by someone else.
The launcher reads a handful of **non-secret** settings from your own git for the start folder (`core.autocrlf`, `core.filemode`, `core.ignorecase`, `core.symlinks`, `user.name`, `user.email`) and mirrors them into the sandbox, so `git status` is clean and commits carry your identity.
Your global git config itself is never mounted.

## What it does not protect against

- **Changes inside folders you mark writable.** The agent can edit or delete anything there. Work in a git repository so you can review and revert, and use `m` to make a folder read-only when it only has to be consulted.
- **Secrets behind an unusual name.** Hiding works by name: a key in `config.json`, in a skipped folder such as `node_modules`, or in the git history of a mounted repository is still readable. In `allowlist` mode, anything the agent *can* read can still be sent to the allowlisted APIs. See [Limits of hiding](#limits-of-hiding).
- **Container escapes.** Docker isolates processes, but the container shares the host kernel. This is a strong guard rail against mistakes and prompt injection, not a virtual-machine boundary for deliberately hostile code.
- **DNS in `allowlist` mode.** On Docker Desktop nothing outside resolves from inside the agent (verified: only the proxy's own name; the proxy resolves the destinations). On other Docker setups the built-in DNS forwarder may still answer external names, which could in principle carry data out in a hostname. Connections are blocked either way.
- **Slow file access on Windows.** Docker Desktop shares Windows folders through a network-like layer: reading and editing is fine, installing thousands of files (`npm install` in a large project) is noticeably slower than native.
- **Your disk space.** Docker's data lives on the system drive by default on Windows.

## Configuration

To change the defaults, create `config.json` in [your safeagentbox folder](#where-your-files-live), on the model of [`config.example.json`](config.example.json).
Everything in it is optional.

```json
{
  "defaultAgent": "claude",
  "network": "full",
  "resources": "standard",
  "bookmarks": ["D:\\code", "/home/me/code"],
  "maskPatterns": ["*.kdbx", "!config/localhost.env"]
}
```

| Key | Effect |
|---|---|
| `defaultAgent` | Preselected in the menu, and used when there are no menus |
| `network` | The default `--net` |
| `resources` | The default `--res` |
| `bookmarks` | Folders in the browser's jump row (`1`–`9`) |
| `maskPatterns` | Extra hide rules for every run |

Environment variables:

| Variable | Effect |
|---|---|
| `SAFEAGENTBOX_DATA` | Keep `config.json`, the key files and the run state in another folder. See [Where your files live](#where-your-files-live) |
| `SAFEAGENTBOX_DOCKER` | Path of the `docker` binary to use |
| `SAFEAGENTBOX_FORCE_WINPTY=1` | Force the Git Bash bridge |
| `SAFEAGENTBOX_NO_WINPTY=1` | Never use the Git Bash bridge |
| `NO_COLOR` | Disable colours |

More ways to adapt it:

- **Allowlist:** edit `egress/allowlist.txt` in the package folder (the clone, or `$(npm root -g)/safeagentbox` when installed with npm). One domain per line; a leading dot means "and all subdomains". Applies on the next run, without a rebuild.
- **Extra tools in the image:** `docker compose -f <package folder>/docker-compose.yml build --build-arg EXTRA_APT_PACKAGES="build-essential" claude`
- **Pinned agent versions:** the same command with `--build-arg CLAUDE_CODE_VERSION=2.1.358`. The other build arguments are `PI_VERSION`, `KIMI_CODE_VERSION` and `OPENCODE_VERSION`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Docker is not reachable` | Start Docker Desktop and wait until the engine is running; on Linux, start the Docker daemon |
| `Docker Desktop cannot see that folder` | Settings → Resources → File sharing: share that drive (Hyper-V backend) |
| `No folders given … no terminal was detected` | Run it from a real terminal. In Git Bash, set `SAFEAGENTBOX_FORCE_WINPTY=1` |
| Menus look garbled, or keys do nothing | On Windows, use Windows Terminal. Disable colours with `NO_COLOR=1` |
| A session survived a closed terminal | `safeagentbox list`, then `safeagentbox stop <session>` or `safeagentbox clean --all` |
| An agent misbehaves after an update | `docker volume rm safeagentbox-<agent>-home` resets its settings and login |
| `.env` is hidden, but the agent must run the app with it | `--keep .env`, or make it `visible` in **Review hidden files**. The plan then lists it under `Readable` |
| A secret-looking file is still readable | It has an unusual name or sits in a skipped folder. Add `--hide <pattern>` or a rule in `maskPatterns` |
| `git status` shows `.env` as modified inside the sandbox | Expected: a hidden file looks empty. Do not let the agent commit that; use `--keep .env` if git must see the real file |
| A folder "does not exist" after the agent renamed it | It contains a hidden file. Rename it back from the host, or start a new session. Nothing was lost |
| You changed `Dockerfile` or `docker-compose.yml` | Run `safeagentbox build` |
| `config.json` or a key file is not picked up | It has to be in the folder `safeagentbox doctor` prints under **Your files** |

## Development

```sh
npm test
```

The suite uses Node's built-in test runner and has no dependencies.
It covers path handling and guardrails, session generation, the secret-file rules and scan, the command line, and the interactive screens driven by scripted keypresses.

Two scripts for the package itself:

```sh
node scripts/check-pack.js      # what npm would ship: lists the files, and refuses key files, config.json and state
node scripts/screenshots.js     # redraws the pictures in docs/screenshots from the real screens (needs Python 3 with Pillow)
```

The pictures are not made by hand: the script drives the launcher on a scripted terminal, the way the tests do, keeps every screen as it was drawn, and renders it with the Windows Terminal font. So they cannot drift from the interface.

The code is plain CommonJS with no build step:

- `bin/safeagentbox.js` is the entry point.
- `lib/` holds the launcher's modules (see [Project layout](#project-layout)).
- `test/` mirrors them, one file per module.

Adding an agent takes more than a line: an entry in `lib/agents.js`, a service in `docker-compose.yml`, the package in the `Dockerfile` and an example key file in `secrets/`.

## Project layout

```text
safeagentbox/
├── bin/safeagentbox.js   the launcher: options, menus, docker compose
├── lib/                   paths and guardrails, session writer, secret-file hiding,
│                          terminal UI, docker helpers
├── test/                  the test suite
├── scripts/               check-pack.js (what npm would ship) and the picture generator
├── docs/screenshots/      the pictures of this README, drawn from real screens
├── docker-compose.yml     the locked-down base definition
├── Dockerfile             the agent image: Node 24, the four agents, a small dev toolchain
├── egress/                the allowlist proxy (Squid) and allowlist.txt
├── secrets/               the example key files; your own go to your safeagentbox folder
├── config.example.json    the model for config.json
├── package.json           name, version, the `safeagentbox` bin, the test script
└── state/                 in a clone only, created at run time: session files, last run, masks/empty
```

`state/masks/empty` is the empty file that is bound read-only over each hidden secret.
`config.json`, your key files and `state/` are git-ignored and never land in the npm package; installed with npm they live in [your safeagentbox folder](#where-your-files-live).

## License

MIT — see [LICENSE](LICENSE).
