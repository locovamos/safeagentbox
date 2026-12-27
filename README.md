# safeagentbox

**Run Claude Code, Kimi Code, opencode and pi in a locked-down Docker sandbox, with access to only the folders you pick.**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](#license)
![Agents](https://img.shields.io/badge/agents-Claude%20Code%20%7C%20Kimi%20Code%20%7C%20opencode%20%7C%20pi-8A2BE2)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-339933)
![Docker Compose](https://img.shields.io/badge/Docker%20Compose-%3E%3D2.24-2496ED)
![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)

[Install](#install) · [Usage](#usage) · [Command line](#command-line) · [Security](#security) · [Hidden files](#hidden-files-secrets-inside-a-folder) · [Hide rules](#hide-rules-you-write-yourself) · [Configuration](#configuration) · [Troubleshooting](#troubleshooting)

---

Coding agents run shell commands, read files and follow instructions they find in those files.
With your own user's permissions, a mistake or a prompt injection can reach everything you can: SSH keys, cloud credentials, `.env` files, every other project on the disk.

`safeagentbox` is a command-line tool that runs an AI coding agent in a container where none of that exists.
You choose the folders, and only those are mounted, writable or read-only.
Secret files inside them are hidden from the agent.
The network can be cut down to an allowlist or switched off.
And nothing starts before you have seen exactly what the agent will get:

![safeagentbox in use: the command is typed, an agent is picked, two folders are marked (one of them read-only), every hidden file is reviewed, and the plan is printed before the session starts](docs/screenshots/demo.gif)

*One whole run, from `safeagentbox` to the plan, on a demo folder.*

## Features

- **Four agents.** Claude Code, Kimi Code, opencode and pi are installed in the sandbox image, and their own arguments are passed through.
- **Only the folders you pick exist.** Browse and mark them in a terminal menu, each one writable or read-only. Drive roots, your home folder and credential folders are refused.
- **Secrets inside those folders are hidden.** `.env` files, private keys and credential folders appear empty and read-only to the agent, and you decide file by file.
- **Your own rules, written in the menu.** By name, by path or as a regular expression; you see what a rule does to your folders before you keep it, for one run or for every run.
- **Menus that go back.** `Esc` goes back one step on every screen and nothing chosen is lost; the first screen offers the previous run as it was.
- **Closed by default.** Non-root user, read-only root filesystem, all capabilities dropped, no networking. Each session adds only what you chose.
- **Full internet, an allowlist or offline.** In allowlist mode the agent sits on an internal network whose only exit is a proxy for the domains you allow.
- **Bounded and separate.** CPU, memory and process limits per session, and one home volume per agent, so logins and settings never mix.
- **Git works inside.** The start folder's line-ending settings and your git name and email are mirrored in, so `git status` is clean and commits carry your identity.
- **Installs with npm, no dependencies.** The launcher uses only Node built-ins and is written for Windows, Linux and macOS alike; Docker Compose does the rest.

## Install

| | |
|---|---|
| Docker | with **Compose v2.24+** (the `docker compose` command) |
| Node.js | **18+** |

```sh
npm install -g safeagentbox
```

Straight from GitHub: `npm install -g github:locovamos/safeagentbox`.
From a clone: `node bin/safeagentbox.js`.

```sh
safeagentbox doctor    # checks Docker, the images, the networks and the terminal
safeagentbox           # the menu; builds the sandbox image on first use (about 1.3 GB)
```

On Windows, run it from PowerShell or Windows Terminal; in Git Bash the launcher re-launches itself through `winpty`.

**Signing in.** The agents start signed-out. Log in once inside the sandbox — the login stays in that agent's own volume — or pass an API key file, see [`secrets/README.md`](secrets/README.md). `--ephemeral-home` starts with a blank, temporary home instead.

**Your files.** `config.json`, the key files and the run state are kept in one folder that updates never replace: `%APPDATA%\safeagentbox` on Windows, `~/Library/Application Support/safeagentbox` on macOS, `~/.config/safeagentbox` on Linux, or the clone itself. `safeagentbox doctor` prints it; `SAFEAGENTBOX_DATA` moves it.

## Usage

`safeagentbox` with no options opens three screens.
`Esc` (or `Backspace`) goes back one step on every screen, and nothing chosen on the way is lost.
The pictures are the real screens, from a dry run on a demo folder.

**1. Pick the agent.** `↑` `↓` and `Enter`, or a number key.
The last column says whether the agent can start right away: `login kept` (a home volume from an earlier run exists), `API key` (a key file is in `secrets/`) or `no login yet`.
Once there was a run, **Same as last time** opens the list: the previous agent, folders and settings, straight to the review.

![The agent picker: Claude Code, Kimi Code, opencode and pi, with the command and the npm package each one runs, and whether a login is kept](docs/screenshots/agent-picker.png)

**2. Mark folders.** This screen decides exactly what the agent will be able to see.
Nothing is mounted until you mark it. Here `myproject` is writable and the start folder, and `api-specs` is read-only:

![The folder browser: myproject is marked writable and chosen as the start folder, api-specs is marked read-only, and a line says how many secret-looking files will be hidden](docs/screenshots/folders.png)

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
| `b` | bookmark the folder you are looking at, or remove the bookmark |
| `h` | show or hide system folders such as `node_modules` |
| `1`–`9` | jump to the start folder, your home folder, a drive (Windows), a bookmark or a recent folder |
| `Enter` on `[ Done ]` | on to the review. With nothing marked, the folder you are looking at is used |
| `Esc` | back to the agent picker; the marks stay |
| `Ctrl-C` | cancel |

From the first marked folder on, a line says how many secret-looking files the marked folders contain, so you know what the review will be about.
The marked folders are checked while you browse and while the review is open: the screens come up at once and show the result as soon as it is in, and they are checked again only when the folders or the rules change.
A folder that would expose too much is refused (see [Security](#security)), and a folder inside a marked one is skipped.
Repositories are marked `[git]`.

**3. Review, then start.** Every mount is listed here, the settings are grouped, and **Start** is the confirmation.

![The review screen: the two mounted folders, then the groups Access (network, resources), Secret files (hide secret files, review hidden files, hide rules) and Agent (keep login and settings, extra agent arguments), and the buttons Start Claude Code, Change folders, Save as my defaults and Cancel](docs/screenshots/settings.png)

| Row | Does |
|---|---|
| Network | `←`/`→` or `Enter`: full internet, allowlist only or offline |
| Resources | `light`, `standard` or `heavy` limits |
| Start in | which writable folder the agent starts in, when there are several |
| Hide secret files | off means the agent can read every `.env`, key and credential folder inside the mounted folders |
| Review hidden files (N) | the per-file checklist, see [Hidden files](#hidden-files-secrets-inside-a-folder) |
| Hide rules (N) | the rules in use and where to write your own, see [Hide rules you write yourself](#hide-rules-you-write-yourself) |
| Keep login & settings | keep the agent's home volume, or start with a temporary home |
| Extra agent arguments | added after the agent's own command, for example `--continue` |
| Start / Change folders / Save as my defaults / Cancel | what they say. `Esc` goes back to the folders; `Ctrl-C` quits |

Rows in brackets are buttons: `↑` `↓` to reach one, `Enter` to press it.

## Command line

```text
safeagentbox [run] [options] [folder ...] [-- <agent arguments>]
safeagentbox shell [options] [folder ...] [-- <command>]
```

```sh
safeagentbox ~/code/myproject                      # this folder, then pick the agent
safeagentbox -a kimi ~/code/app --ro ~/docs/api-specs
safeagentbox -a opencode . -- --auto               # everything after -- goes to the agent
safeagentbox --net allowlist -a claude .           # only the allowlisted domains
safeagentbox --keep .env.production -a claude .    # leave that one file readable
safeagentbox --last                                # same setup as the previous run
safeagentbox -a claude -n .                        # dry run: plan, session file and command; nothing runs
safeagentbox shell ~/code/myproject                # a plain bash shell inside the same sandbox
```

### Options

| Option | Meaning |
|---|---|
| `-a`, `--agent <id>` | `claude`, `kimi`, `opencode` or `pi` |
| `<folder>`, `--rw <folder>` | a folder the agent may read **and write**; repeatable |
| `--ro <folder>` | a folder the agent can only read; repeatable |
| `--cwd <folder>` | the writable folder the agent starts in (default: the first one) |
| `-l`, `--last` | reuse the agent, folders and settings of the previous run |
| `--net <mode>` | `full` (default), `allowlist` or `off` |
| `--res <profile>` | `light`, `standard` (default) or `heavy` |
| `--cpus <n>`, `--memory <4g>`, `--pids <n>` | override the profile's limits |
| `--ephemeral-home` | start with a blank, temporary home: no saved login, nothing kept |
| `--hide <pattern>` | also hide matching files; repeatable |
| `--keep <pattern>` | leave matching files readable; repeatable |
| `--no-hide` | hide nothing |
| `-y`, `--yes` | no menus: use the given flags and the defaults |
| `-n`, `--dry-run` | print the plan, the session file and the docker command; nothing runs |
| `--no-build` | fail instead of building a missing image |
| `--pull` | pull the base images when building |
| `--allow-protected` | allow locations that are refused by default, with a warning |
| `--verbose` | also print the docker command, and error details |
| `-h`, `--help` | the help text |
| `-v`, `--version` | the version |

`--network`, `--resources` and `--primary` are long names of `--net`, `--res` and `--cwd`.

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

### Other commands

| Command | Does |
|---|---|
| `safeagentbox build` | build the sandbox image and the proxy image |
| `safeagentbox update` | look up the newest agent versions and rebuild with them |
| `safeagentbox list` | running sessions and the agents' home volumes |
| `safeagentbox stop [session]` | stop and remove running sessions (`--all` for every one) |
| `safeagentbox clean [session]` | remove leftover stopped containers (`--all` for every one) |
| `safeagentbox doctor` | check Docker, the images, the networks and the terminal, and list your files |

## Security

Before anything starts, the launcher prints what the agent will get, written from the session it is about to run.
`rw` and `ro` are the access, `*` marks the start folder, and `hides` lists the files covered inside that mount:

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

`--dry-run` prints the plan, the session file and the exact docker command, and starts nothing.

| Guarantee | How |
|---|---|
| The agent sees only your marked folders | Bind mounts; the rest of the disk is never mounted. Read-only mounts are enforced by the kernel |
| It cannot read your logins, SSH keys, `.aws`, `.config`, … | Nothing from your home folder is mounted, and the launcher **refuses** to mount a drive root, your home folder, any dot-folder in it, known credential folders, or safeagentbox's own folders (`--allow-protected` overrides, with a warning) |
| Secrets *inside* a mounted folder stay unreadable | Hidden by default: each match is covered inside the sandbox by an empty, read-only file or folder. Nothing on your disk is changed |
| Each agent only has its own credentials | One named volume per agent; an API key file is passed to its agent only |
| It cannot become root or trash the container | Non-root user, all capabilities dropped, `no-new-privileges`, read-only root filesystem |
| It cannot exhaust the machine | CPU, memory and process-count limits per session |
| It cannot reach arbitrary hosts | `--net allowlist`: an internal network with no route to the internet, and a proxy that forwards only to the allowlisted domains. `--net off` removes networking |
| No secrets in images or logs | API keys are never baked into images or written to session files |

### Network modes

| `--net` | Meaning |
|---|---|
| `full` (default) | Normal internet access, which is what agents expect |
| `allowlist` | Only the domains in [`egress/allowlist.txt`](egress/allowlist.txt): the agents' APIs plus package registries and GitHub. Comment out the "optional dev egress" block for a strict **model-APIs-only** sandbox |
| `off` | No network at all. Agents are happiest with auto-approve here |

### Hidden files (secrets inside a folder)

A mounted folder is mounted whole, including its `.env`.
So before every run the launcher scans the mounted folders and **hides everything that looks like a secret**: `.env` and `.env.*` (not the templates such as `.env.example`), private keys (`*.pem`, `*.key`, `*.p12`, `id_rsa*`, …), credential files (`.netrc`, `.git-credentials`, `credentials.json`, …) and credential folders (`.ssh`, `.aws`, `.azure`, `.gnupg`, `.kube`, `secrets`).

Your files are not touched.
Inside the sandbox each hidden file is replaced by an empty, read-only one, and each hidden folder by an empty, read-only one: the agent reads nothing from them, cannot write to them, and the real content never enters the sandbox.
The agent does still see that *a file with that name exists*: hidden means empty, not invisible.

![The hidden files screen: .env, .env.local, config/api.pem and the secrets folder, each switched to hidden, with the rule that matched it](docs/screenshots/hidden-files.png)

Whatever stays readable is listed in the plan (`Readable`, `shows`), so an exposure is never silent.

| Flag | Effect |
|---|---|
| `--keep <pattern>` | Leave matching files readable, for example `--keep .env.production` when the agent has to run the app |
| `--hide <pattern>` | Hide more: a name, a path or a regular expression, for example `--hide '*.kdbx'`, `--hide deploy/*.json` or `--hide 're:\.p12$'` |
| `--no-hide` | Hide nothing |

A pattern is written the same way everywhere — in the menu, in `--hide`, in `--keep` and in `maskPatterns` — see [Hide rules you write yourself](#hide-rules-you-write-yourself).

**Limits of hiding.**
Only names are matched, so a secret in an unusually named file (`config.json`, a `.txt` of tokens) stays readable unless you add a pattern.
Dependency, cache and build folders (`node_modules`, `dist`, `.git`, `.venv`, …) are not scanned, and the scan stops after 20 000 entries, 12 levels or 3 seconds per folder; the plan says so.
A `.env` that was committed is still in the git history, and `git status` inside the sandbox reports the hidden file as modified.
Files created during the session are the agent's own.

### Hide rules you write yourself

The built-in list cannot know what a secret is called in your project.
On **Hide rules** you write a rule and see what it does to the marked folders before you keep it — for this run only, or saved in `config.json` for every run.

![A rule written in the menu: a regular expression is typed, the two key files it would hide are listed, and the rule is saved for every run](docs/screenshots/rules.gif)

*One rule for two kinds of key files, written as a regular expression.*

| A rule written | Finds | Example |
|---|---|---|
| a name | that file or folder name at any depth | `*.kdbx`, `.npmrc` |
| a path (it has a slash) | that path inside each mounted folder; `*` and `**` are wildcards | `deploy/*.json`, `config/**/localhost.env` |
| `re:` + a regular expression | every file or folder whose path inside the mounted folder matches | `re:\.(ppk\|ovpn)$`, `re:/^docs\/internal/i` |

A regular expression is matched against the path inside the mounted folder (`src/config/api.json`), so a file name is simply the end of that path.
On Windows it matches without regard to case, unless it brings its own flags (`re:/…/` followed by `i`, `m`, `s` or `u`); an expression that is not valid is refused with the reason.

![Testing a rule: the pattern, the two files it would hide, and the buttons Use it for this run, Save it for every run, Change the pattern and Discard it](docs/screenshots/rule-test.png)

Rules apply in order and the last match wins.
A `!` in front means "not a secret", and **Keep files visible** writes one when a rule hides a file the agent needs; a file kept for one run stays listed as readable, so the exposure is never silent.
Each rule shows what it does on your folders (`hides 2 files`, `keeps nothing visible here`), and **Remove a rule** takes one away again, from `config.json` too.

A rule that takes too long on your folders (a regular expression that backtracks badly on long file names, say) cannot freeze the menus: the check runs in a thread of its own and is stopped after a moment.
The screen then names the rule, so you can make it simpler or find those files by name or by path instead.
Until the marked folders can be checked, **Start** stays refused: a check that did not finish proves nothing.

![The hide rules screen: the saved rule under "From config.json, for every run", what it hides here, and the buttons Add a rule, Remove a rule and Back to the settings](docs/screenshots/rules.png)

### What it does not protect against

- **Changes inside folders you mark writable.** Work in a git repository so you can review and revert, and make a folder read-only when it only has to be consulted.
- **Secrets behind an unusual name**, in a skipped folder, or in the git history of a mounted repository. In `allowlist` mode, anything the agent *can* read can still be sent to the allowlisted APIs.
- **Container escapes.** The container shares the host kernel: this is a strong guard rail against mistakes and prompt injection, not a virtual-machine boundary for deliberately hostile code.
- **DNS in `allowlist` mode.** Some Docker setups still resolve external names from inside the agent, which could carry data out in a hostname; connections are blocked either way.
- **Slow file access on Windows.** Reading and editing is fine; installing thousands of files is slower than native.

## Configuration

Create `config.json` in your safeagentbox folder (see **Your files** under [Install](#install)), on the model of [`config.example.json`](config.example.json).
Everything in it is optional, and the menu writes it for you: **Save as my defaults** stores the agent, network and limits, **Save it for every run** a hide rule, and `b` a bookmark.
Other keys in the file are kept.

```json
{
  "defaultAgent": "claude",
  "network": "full",
  "resources": "standard",
  "bookmarks": ["D:\\code", "/home/me/code"],
  "maskPatterns": ["*.kdbx", "re:\\.(ppk|ovpn)$", "!config/localhost.env"]
}
```

| Key | Effect |
|---|---|
| `defaultAgent` | Preselected in the menu, and used when there are no menus |
| `network` | The default `--net` |
| `resources` | The default `--res` |
| `bookmarks` | Folders in the browser's jump row (`1`–`9`) |
| `maskPatterns` | Extra hide rules for every run, written as in [Hide rules you write yourself](#hide-rules-you-write-yourself) |

| Variable | Effect |
|---|---|
| `SAFEAGENTBOX_DATA` | Keep `config.json`, the key files and the run state in another folder |
| `SAFEAGENTBOX_DOCKER` | Path of the `docker` binary to use |
| `SAFEAGENTBOX_FORCE_WINPTY=1` | Force the Git Bash bridge |
| `SAFEAGENTBOX_NO_WINPTY=1` | Never use the Git Bash bridge |
| `NO_COLOR` | Disable colours |

- **Allowlist:** edit `egress/allowlist.txt` in the package folder. One domain per line; a leading dot means "and all subdomains". Applies on the next run, without a rebuild.
- **Extra tools or pinned agent versions in the image:** `docker compose -f <package folder>/docker-compose.yml build --build-arg EXTRA_APT_PACKAGES="build-essential" claude`. The build arguments are `EXTRA_APT_PACKAGES`, `CLAUDE_CODE_VERSION`, `KIMI_CODE_VERSION`, `OPENCODE_VERSION` and `PI_VERSION`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Docker is not reachable` | Start Docker Desktop and wait until the engine is running; on Linux, start the Docker daemon |
| `Docker Desktop cannot see that folder` | Settings → Resources → File sharing: share that drive |
| `No folders given … no terminal was detected` | Run it from a real terminal. In Git Bash, set `SAFEAGENTBOX_FORCE_WINPTY=1` |
| Menus look garbled, or keys do nothing | On Windows, use Windows Terminal. Disable colours with `NO_COLOR=1` |
| A session survived a closed terminal | `safeagentbox list`, then `safeagentbox stop <session>` or `safeagentbox clean --all` |
| An agent misbehaves after an update | `docker volume rm safeagentbox-<agent>-home` resets its settings and login |
| `.env` is hidden, but the agent must run the app with it | Make it `visible` in **Review hidden files**, or `--keep .env` |
| A secret-looking file is still readable | It has an unusual name or sits in a skipped folder. Write a rule on **Hide rules**, or `--hide <pattern>` |
| A rule hides a file the agent needs | Make the file `visible` in **Review hidden files**, write the opposite rule (**Keep files visible**), or `--keep <pattern>` |
| A saved rule is wrong or no longer wanted | **Hide rules → Remove a rule**; it is taken out of `config.json` too |
| The review says a rule takes too long, or `Start is refused` | The folders could not be checked to the end. Remove or simplify the rule the screen names (**Hide rules → Remove a rule**), or unmark the folder that cannot be read; **Start** is refused until the check can finish |
| The same network mode or limits on every run | Set them and press **Save as my defaults** |
| `git status` shows `.env` as modified inside the sandbox | Expected: a hidden file looks empty. Use `--keep .env` if git must see the real file |
| A folder "does not exist" after the agent renamed it | It contains a hidden file. Rename it back from the host, or start a new session. Nothing was lost |
| `config.json` or a key file is not picked up | It has to be in the folder `safeagentbox doctor` prints under **Your files** |

## Keywords

coding agent sandbox · AI coding agent isolation · run Claude Code in Docker · Claude Code sandbox · Kimi Code · opencode · pi coding agent · protect `.env` files and SSH keys from an AI agent · prompt injection protection · restrict agent file access · hide secrets from an AI agent with glob and regex rules · Docker Compose sandbox · interactive terminal menu · zero-dependency Node.js CLI · Windows, macOS, Linux

## License

MIT — see [LICENSE](LICENSE).
