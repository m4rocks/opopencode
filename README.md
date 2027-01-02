# OPopencode

Overpowered OpenCode: one plugin that adds plan limits, GitHub, linked computers, and Antigravity and Mistral Vibe through their own unmodified CLIs.

OPopencode is not built by the OpenCode team and is not affiliated with them in any way.

## Install

You need OpenCode 2.7 or newer with its desktop app, and Git.

1. Run `opencode plugin add github:m4rocks/opopencode#release`.
2. Open the OpenCode desktop app and accept **Enable plugin "OPopencode"?**. OpenCode asks again when an update changes the window part. Until you answer, the rest works on, such as providers, tools and the phone commands; a release says in its notes whether it asks.
3. Restart the app once when it asks. OPopencode keeps a copy of its window part in the app's own plugin folder, so that it also works in sessions of linked computers.

OpenCode updates it by itself when there is a new release. `opencode plugin remove github:m4rocks/opopencode#release` uninstalls it; delete `plugins/opopencode` in the app's data folder too (`%APPDATA%\rune-opencode.stable` on Windows, `~/Library/Application Support/rune-opencode.stable` on macOS).

## What you get

- **Plan limits** at the foot of the sidebar, also those of a linked computer while one of its sessions is open, for Claude, OpenAI, OpenCode Go, Antigravity and Mistral Vibe. Choose which ones to show, and whether as used or left, in Settings, **OPopencode**.
- **On your phone**, whose app shows no plugin windows: type `/limits`, `/permissions` or `/move` in a session. They answer with a form and use no model.
- **Skills** in Settings: see, switch off, update and remove the skills you have, and install more from skills.sh or GitHub.
- **GitHub** issues and pull requests in a pane: type `/github`. It needs the [GitHub CLI](https://cli.github.com), signed in.
- **Antigravity and Mistral Vibe** as providers, through their own CLIs, which you install and sign in to yourself. Connect them in Settings, **Providers** (under "View all providers") or with `/connect`. They get OpenCode's subagents, skills and Code Mode too, and with it the tools this plugin adds there.
- **Errors right after an edit**, for agents on OpenCode's own models: an edit that breaks types says so in its own result. It uses the language servers a project has.
- **Permissions** behind the shield beside the model, for each session: **Auto-accept permissions** and **Only write in this project**.
- **OPopencode** in Settings: configure default permissions for new sessions, choose which plan limits show in the sidebar, whether to wait, continue on another model or stop at a limit, toggle usage-limit agent nudges and prompt-cache notices, have agents check changed code before they finish, keep agents' own credits out of commits, and hide or delete projects from the new-session picker. Projects whose folder no longer exists are hidden automatically and return if the folder comes back; files on disk are never touched. `/projects` opens the page.
- **Linked computers** in Settings, **Server**: the same open sessions, skills and settings on each, and sessions that move between them. Closing a session on one closes and archives it on all, so that it leaves the phone app too; one at work is archived when it is done.

To link both ways, each computer must be able to reach the other. Best share OpenCode's port on your tailnet alone with `tailscale serve`, which encrypts it. `opencode service set hostname 0.0.0.0` on both works too, but opens OpenCode to every network the computer is on, and outside a tailnet the access token, which gives full control, then travels unencrypted. Do that only on a network you trust.

**Only write in this project** works on macOS as it is. On Windows 11 24H2 or newer it needs PowerShell as OpenCode's `shell` and Microsoft's MXC: `npm install --prefix "$HOME/.local/share/opopencode/mxc" @microsoft/mxc-sdk@1.3.0`, in PowerShell. It is not there on Linux. Worktrees that OpenCode makes of the project count as part of it, and a chat moves to one without asking if the OpenCode config there is the project's. In a project without git of its own, `git init` has to be yours. An agent can still make a git repository in a subfolder, and git runs programs that a repository's config names, even on `git status`. So treat what an agent leaves in the project like any code you didn't write. MCP servers and the plugin's own tools run outside it: they ask, or go by auto-accept when that is on. Starting or writing to other sessions, here or on a linked computer, always asks. On macOS a held command also can't reach Docker, Podman, tmux, screen or zellij, which would run things for it outside the project. Other programs that listen on this computer, such as databases, it can still reach. It holds what agents do: your own `!` commands, and schedules you approved before switching it on, run as always.

## Options

```jsonc
"plugins": [{ "package": "github:m4rocks/opopencode#release", "options": { "onLimit": "wait" } }]
```

`onLimit` is `wait` (the default: go on when the usage limit resets) or `stop`. You can also change it, and the other OPopencode options, in Settings, **OPopencode**.

## Work on it

The rules whose mistakes would cost you work or secrets are written in [Blood](https://github.com/anomalyco/blood) in `core/`: what a permission request gets, how risky a command is, what a sync may share, and what a moved session may write. They are built into one WebAssembly file that is the same on every system. Everything else is TypeScript in `src/`, which asks the rules through `src/core.ts`. People who install the plugin don't need Blood.

To build it, install Blood 0.0.30 or newer and a Clang and `wasm-ld` that can build WebAssembly. On macOS, `brew install llvm@22 lld@22` is found by itself; on Linux, install `clang` and `lld`. To build without Blood, set `OPOPENCODE_WASM` to a built `core.wasm`, such as the one in `dist/` on the `release` branch from 0.2.0 on.

Clone it, run `npm install`, then `npm run dev`. A second OpenCode opens with your copy of the plugin, beside the one you work in, and reloads it when you save. It has its own settings, sign-ins and sessions in `.dev/`; delete that folder to start afresh. Connect a provider in it once to try the plugin with a model. `npm run dev -- --no-window` starts its server alone. If OpenCode is not in its usual place, set `OPOPENCODE_DEV_CLI` and `OPOPENCODE_DEV_DESKTOP` to its two programs.

Run `npm run build` once before the tests. `npm test` runs the tests, `npm run test:quick` all but the slow ones of moving a session, and `npm run check` checks the types. `npm run check:core` and `npm run test:core` do the same for `core/`.

To release, set the new version in `package.json` and `package-lock.json`. The window part has a version of its own in `gui/plugin.toml`, because OpenCode asks everyone to enable the plugin again when any of its files changes: after `npm run build`, `node scripts/window-version.ts` says whether to raise it. Commit, and push a tag such as `v0.1.0`. GitHub tests it and builds it onto the `release` branch.

| Path | What it holds |
|---|---|
| `core/logic/` | The rules, by topic, and their tests. `main.blood` lists everything they answer |
| `core/wasm/` | The WebAssembly file around the rules |
| `src/core.ts`, `src/core-types.ts` | Asks the rules. What each takes and answers is written by `scripts/core.mjs` |
| `src/index.ts` | The server half: hooks, providers and the calls the window makes |
| `src/agents.ts`, `gui/agents.js` | Antigravity and Vibe as providers, and their slash commands |
| `src/acp.ts`, `src/cards.ts` | Antigravity and Vibe through their own ACP modes, unmodified |
| `src/tools.ts` | Tools the agents get, and which of them are in Code Mode |
| `src/mcp.ts` | Lends those tools to Antigravity and Vibe |
| `src/shared.ts` | Queues, so that each thing has one writer, and files that are replaced whole |
| `src/run.ts` | Runs programs, and stops them with all they started |
| `src/move.ts` | Moves a session to a linked computer |
| `src/skills.ts`, `gui/skills.js` | The Skills page in Settings |
| `src/commands.ts` | `/limits`, `/permissions` and `/move` for the phone |
| `src/more-tools.ts` | Tools to close a session, switch its model, and search linked computers |
| `src/lsp-tools.ts`, `src/lsp/` | Tells an agent what its edit broke, and finds definitions and uses, through language servers |
| `src/backup.ts`, `src/check.ts` | The model a chat continues on at a limit, and asking an agent to check its work before it finishes |
| `src/compact.ts` | The Auto-compact limit, for OpenCode's providers as well as Antigravity and Vibe |
| `src/projects.ts` | Project listing, hiding, deletion, and auto-hiding projects whose folder is gone |
| `src/settings.ts`, `gui/settings.js` | The OPopencode page in Settings (new-session defaults, auto-compact, usage limits, and projects) and its saved options |
| `src/title.ts` | Names the sessions of Antigravity and Vibe after their first message |
| `src/subagent.ts` | Lets Antigravity and Vibe start OpenCode's subagents, on any model |
| `src/limits.ts`, `github.ts`, `computers.ts` | Plan limits, GitHub and linked computers (`gui/app.js` adds their sessions to the sidebar) |
| `src/permissions.ts`, `src/write-block*.ts`, `gui/permissions.js` | The two switches of the shield, and what holds a session's writes to its project |
| `src/open.ts`, `gui/tabs.js` | Keeps the same sessions open on linked computers |
| `src/sync.ts` | Keeps skills, settings, agents, commands and `AGENTS.md` the same on linked computers; keys, local plugin paths and the shell stay put |
| `gui/init.js` | The desktop half |
| `web/github.tsx` | The GitHub page, in React. `npm run build` bundles it into `gui/` |
