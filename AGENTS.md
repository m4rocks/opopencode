# OPopencode

An OpenCode 2.7 plugin with two halves. `src/` is the server half, whose safety rules are written in Blood in `core/`, and `gui/` is the desktop half. `web/` is the GitHub page, which the build bundles into `gui/github.page.js`. The table at the end of `README.md` says what each file holds.

## The OpenCode you run in is the user's own

It loads the released plugin (`github:m4rocks/opopencode#release`), not this checkout. Try changes in the dev OpenCode:

- `npm run dev` opens a second OpenCode window with this checkout's plugin. Saving in `core/`, `src/`, `web/` or `gui/` rebuilds and reloads it. Closing the window or pressing Ctrl+C stops it.
- `npm run dev -- --no-window` starts only its server. Agents should use this unless the window matters, and run it in the background.
- The server is at `http://127.0.0.1:4597`. The user name is `opencode` and the password is in `.dev/password`, new at each start. Don't print it.
- To call a method of the plugin, send `POST /api/rpc/opopencode/<method>?location[directory]=<absolute path of the scratch project>` with the body `{"input":{}}`.
- If port 4597 is in use, the user probably has the dev OpenCode open. Use that one and don't stop it.

Its settings, sign-ins, sessions and window data are in `.dev/`, and it opens the scratch project `.dev/app/Documents/Default Project`. Antigravity, Vibe, Claude and `gh` still use the user's real sign-ins, so don't change anything on GitHub through it.

Never do these to the user's own OpenCode:

- Restart or stop it, including with `opencode service restart` or by ending processes by name. End only processes you started, by ID.
- Edit `~/.config/opencode`, `~/.local/share/opencode`, `~/.local/state/opencode` or the desktop app's data folder.
- Put this checkout's path in its `plugins`. OpenCode watches a local plugin's whole folder, so every write here would reload the plugin in the user's sessions.
- Copy its sign-ins into `.dev/`. Two copies of one sign-in can sign each other out.
- Add projects to it. Showing a picture from a folder outside this project adds that folder as a project, so keep the pictures for your reports in `.try/`, which git ignores. If one was added anyway, tell the user and have it removed before you finish.

## Checks

- `npm run build` comes first: the tests use `dist/core.wasm`. After a change in `core/`, `node scripts/core.mjs` is enough. Don't build while tests run, as the build empties `dist/`.
- `npm run check:core` and `npm run test:core` check and test `core/`.
- `npm run check` checks the types of `src/`, `web/`, `test/` and `gui/`.
- `npm run test:quick` runs all tests but the slow ones of moving a session. Run `npm test` after changing `src/move.ts` and before a release.
- `node --test test/<name>.test.ts` runs one file.
- With **Only write in this project** on, Windows refuses the links that some tests make, and `skills`, `sync`, `lsp`, `permissions` and `more-tools` fail. Say so in your report, and don't work around the lock.
- CI runs the build, the types and all tests on Linux, macOS and Windows.

## Code

- `core/logic/` holds the rules whose mistakes cost a user work or secrets: what a permission request gets, how risky a command is, what may leave this computer, what a sync or a moved session may change. Everything else is TypeScript in `src/`.
- The core only answers. It can't wait, read a file or ask OpenCode, so `src/` looks up the facts and hands them over. A fact that is missing must lead to a refusal.
- To add a rule: write a function of one argument in `core/logic/`, name it in `answer` in `main.blood`, and run `node scripts/core.mjs`. That writes its types to `src/core-types.ts`, and `core("name", input)` in `src/` is checked against them.
- Patterns in the core are `const`s made with `re`. That engine takes time in proportion to the text, whatever is in it, and knows no lookaround but `(?!x)` of one character. Only ASCII counts as `\w` and `\s`, so text from outside goes through `spaced` first.
- Test a rule in `core/logic/tests.blood`, with random input (`seed: u64, mut random: std.Tape`) where it has a promise to keep. `test/core-answers.json` holds what the rules answered when they were TypeScript. Change an answer there only when the rule is meant to change.
- All files of `core/logic/` share one namespace, so names must be unique. Read Blood's skill (`skills/blood/SKILL.md` in its repository) before writing it.
- Node runs the `.ts` files directly. Import with the `.ts` ending, and use only syntax that can be erased: no enums, namespaces or parameter properties.
- `gui/*.js` is plain CommonJS with JSDoc types, and is not bundled.
- The plugin has no runtime dependencies. Ask before adding any package.
- Run programs through `src/run.ts`, and never build a shell command out of data.
- OpenCode loads the plugin once for each project folder. State that the folders share lives on `globalThis.__opopencode_*`, and what they all write goes through a `queue` of `src/shared.ts`.
- Never read another CLI's stored sign-in to call its vendor's API. Use only what the unmodified CLIs report.
- Comments are short, in plain English, and say why.

## Releases

Release only when the user asks. `README.md` has the steps. The version is in `package.json` and `package-lock.json`, and both must match. `gui/plugin.toml` has its own: raise it only when `node scripts/window-version.ts` says so, as OpenCode asks every user again when a file in `gui/` changes.
