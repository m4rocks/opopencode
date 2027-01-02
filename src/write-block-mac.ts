// The write block on macOS: sandbox-exec, with rules in the sandbox's own language. Ported from m4code.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { blood } from "./core.ts";
import { real, type Rules } from "./write-block.ts";

const SANDBOX = "/usr/bin/sandbox-exec";
/** What package managers keep between projects. Named one by one: `~/.cache` and `~/Library/Caches` hold anything. */
export const CACHES = [
  ".npm", ".bun/install", ".cargo/registry", ".cargo/git", ".gradle/caches", ".m2/repository", ".cache/gh", ".cache/node", ".cache/pip", ".cache/pnpm", ".cache/uv", ".cache/vite-plus",
  ".local/share/pnpm/store", ".local/share/uv", ".local/state/gh", ".local/state/pnpm", "Library/pnpm/store", "Library/Caches/bun", "Library/Caches/electron", "Library/Caches/electron-builder",
  "Library/Caches/go-build", "Library/Caches/ms-playwright", "Library/Caches/node-gyp", "Library/Caches/pip", "Library/Caches/pnpm", "Library/Caches/Yarn", "go/pkg",
];

/**
 * The launcher, under the shell's own name. `__SESSIONS__` is replaced with the sessions folder when it is written.
 * OpenCode names the session of every agent's command, so one without is the user's own (\`!\` in the message box) and runs
 * as it is. A command whose spec is missing or not in that folder runs nothing: the folder is outside
 * what any held command may write, so a command cannot plant an `open` spec of its own there.
 */
export const LAUNCHER = `#!/bin/sh
real=$OPOPENCODE_SHELL
spec=$OPOPENCODE_SPEC
sessions='__SESSIONS__'
[ -z "$spec" ] && [ -n "$OPENCODE_SESSION_ID" ] && spec=$sessions/$OPENCODE_SESSION_ID
unset OPOPENCODE_SPEC OPOPENCODE_SHELL OPOPENCODE_SESSIONS
[ -z "$spec" ] && exec "$real" "$@"
case "$spec" in "$sessions"/*) ;; *) echo "OPopencode couldn't tell whether this command may write outside the project, so it did not run." >&2; exit 126;; esac
[ -f "$spec" ] || { echo "OPopencode couldn't tell whether this command may write outside the project, so it did not run." >&2; exit 126; }
read -r first < "$spec"
[ "$first" = open ] && exec "$real" "$@"
unset OPENCODE_SERVER_PASSWORD OPENCODE_PASSWORD
[ -f "$spec.env" ] && . "$spec.env"
exec ${SANDBOX} -f "$spec" "$real" "$@"
`;

/** Parents are followed, the last part not, so a link planted there can't widen a rule. */
const lexical = (path: string) => (dirname(resolve(path)) === resolve(path) ? resolve(path) : join(real(dirname(resolve(path))), basename(path)));
function userCache(): string[] {
  try {
    return [execFileSync("/usr/bin/getconf", ["DARWIN_USER_CACHE_DIR"], { encoding: "utf8", timeout: 5_000 }).trim()].filter(Boolean);
  } catch {
    return [];
  }
}

export const rules = (given: Rules, home = homedir()): string => blood("block.macRules", [given, home, [...CACHES.map((path) => join(home, path)), ...userCache()]], {
  reals: (paths: string[]) => paths.map((path) => real(path)), lexicals: (paths: string[]) => paths.map(lexical),
});

/** Tried for real: a write outside has to fail under the sandbox on this Mac. */
export function unavailable(): string | null {
  if (!existsSync(SANDBOX)) return "sandbox-exec is missing";
  const folder = mkdtempSync(join(tmpdir(), "opopencode-probe-"));
  try {
    execFileSync(SANDBOX, ["-p", `(version 1)(allow default)(deny file-write*)`, "/bin/sh", "-c", `! echo x > '${join(folder, "x")}'`], { stdio: "ignore", timeout: 10_000 });
    return existsSync(join(folder, "x")) ? "macOS did not hold a test write" : null;
  } catch {
    return "macOS did not run the test sandbox";
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
