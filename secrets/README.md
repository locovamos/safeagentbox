# API keys for the sandboxed agents (optional)

Each agent gets **only its own file**, so a sandboxed Claude Code can never read
your Kimi key. Nothing is baked into the image: each file is passed straight to
that agent's container by Docker Compose.

The files live in the `secrets` folder of **your safeagentbox folder**: the
clone itself after `git clone`; `%APPDATA%\safeagentbox` on Windows,
`~/Library/Application Support/safeagentbox` on macOS and
`~/.config/safeagentbox` on Linux after `npm install -g`.
`safeagentbox doctor` prints the folder.

1. Copy an example there:  `cp secrets/claude.env.example secrets/claude.env`
   (the examples are in the package, next to this file).
2. Fill in the key(s) you use and delete the lines you don't.
3. Done — `safeagentbox` picks the file up on the next run
   (`safeagentbox doctor` lists the files it finds).

Not required: you can also just log in once inside the sandbox. The login is
stored in that agent's own Docker volume (`safeagentbox-<agent>-home`) and
survives restarts — it never touches your own configuration.

These files are plain `KEY=value` lines (no quotes). In a clone they are
git-ignored.
