# OPopencode

Overpowered OpenCode: one plugin that adds plan limits, GitHub, linked computers, and Antigravity and Mistral Vibe through their own unmodified CLIs. It needs OpenCode 2.7.

OPopencode is not built by the OpenCode team and is not affiliated with them in any way.

## Try it

1. Run `git clone https://github.com/m4rocks/opopencode`, then `npm install` and `npm run build` in that folder.
2. Add the folder to `plugins` in `~/.config/opencode/opencode.jsonc`:

   ```jsonc
   "plugins": ["C:/Users/you/Developer/opopencode"]
   ```

3. Open the OpenCode desktop app, accept "Enable plugin OPopencode?". Limits are at the foot of the sidebar, `/github` opens GitHub, closing a session archives it, and Settings has **Agent Providers** (turn Antigravity and Vibe on or off) and, under **Server**, **Linked computers**. Linking works both ways when each computer can reach the other: run `opencode service set hostname 0.0.0.0` on both.

Remove the line to uninstall it.

## Options

```jsonc
"plugins": [{ "package": "C:/Users/you/Developer/opopencode", "options": { "onLimit": "wait" } }]
```

`onLimit` is `wait` (the default: go on when the usage limit resets) or `stop`.

## Layout

| Path | What it holds |
|---|---|
| `src/index.ts` | The server half: hooks, providers and the calls the window makes |
| `src/acp.ts`, `src/cards.ts` | Antigravity and Vibe through their own ACP modes, unmodified |
| `src/tools.ts` | Tools the agents get |
| `src/limits.ts`, `github.ts`, `computers.ts` | Plan limits, GitHub and linked computers (`gui/app.js` adds their sessions to the sidebar) |
| `src/sync.ts` | Keeps skills, settings, agents, commands and `AGENTS.md` the same on linked computers; keys stay put |
| `gui/init.js` | The desktop half |
| `web/github.tsx` | The GitHub page, in React. `npm run build` bundles it into `gui/` |

`npm test` runs the tests and `npm run check` checks the types.
