// OpenCode asks the user again whenever a file of the window half changes, also when only its version does, and nobody
// may be at the desktop to answer. So `gui/plugin.toml` has a version of its own, raised when something else in `gui`
// changed since the last release, and only then.
// usage, after a build: node scripts/window-version.ts   Prints what to say in the release's notes.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/** The window half's files, by path. */
export type Files = Map<string, Buffer>;
const MANIFEST = "plugin.toml";
const VERSION = /^version = "(\d+)\.(\d+)\.(\d+)"$/m;

const versionOf = (files: Files): number[] => {
  const found = VERSION.exec(String(files.get(MANIFEST) ?? ""));
  if (found === null) throw new Error("gui/plugin.toml has no version such as 0.1.0");
  return found.slice(1).map(Number);
};
const rest = (files: Files) => new Map([...files].map(([name, bytes]) => [name, name === MANIFEST ? Buffer.from(String(bytes).replace(VERSION, "")) : bytes]));

/** What the notes say about the window half, or an error when its version doesn't fit what changed. `before`: the last release, or null for the first. */
export function windowNote(before: Files | null, now: Files): string {
  const version = versionOf(now);
  const asks = "This release changes the desktop window part, so OpenCode asks you to enable the plugin again. Until you do, the rest of it works on.";
  if (before === null || before.size === 0) return asks;
  const [old, last, next] = [versionOf(before), rest(before), rest(now)];
  const changed = [...new Set([...last.keys(), ...next.keys()])].filter((name) => !last.has(name) || !next.has(name) || !last.get(name)!.equals(next.get(name)!)).sort();
  const at = version.findIndex((part, index) => part !== old[index]);
  if (changed.length > 0 && (at < 0 || version[at]! < old[at]!)) throw new Error(`The window half changed (${changed.join(", ")}). Raise the version in gui/plugin.toml above ${old.join(".")}`);
  if (changed.length === 0 && at >= 0) throw new Error(`The window half didn't change. Set the version in gui/plugin.toml back to ${old.join(".")}, or OpenCode asks everyone to enable the plugin again for nothing`);
  return changed.length > 0 ? asks : "This release doesn't change the desktop window part, so OpenCode installs it without asking.";
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  const gui = join(root, "gui");
  // `scripts/release.mjs` leaves the same file out.
  const now: Files = new Map(readdirSync(gui, { recursive: true, withFileTypes: true }).filter((each) => each.isFile() && each.name !== "tsconfig.json")
    .map((each) => { const path = join(each.parentPath, each.name); return [relative(gui, path).replaceAll("\\", "/"), readFileSync(path)]; }));
  if (!now.has("github.page.js")) throw new Error("Run npm run build first");
  const released = git("branch", "--remotes", "--list", "origin/release").toString().trim() !== "";
  const names = released ? git("ls-tree", "-r", "-z", "--name-only", "origin/release", "gui/").toString().split("\0").filter(Boolean) : [];
  try {
    console.log(windowNote(released ? new Map(names.map((name) => [name.slice("gui/".length), git("show", `origin/release:${name}`)])) : null, now));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
