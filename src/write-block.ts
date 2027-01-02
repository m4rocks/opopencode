// "Only write in this project": the system keeps a program, and all it starts, from writing outside the folders it is
// given. sandbox-exec on macOS, Microsoft's MXC on Windows (ported from m4code). Reading and the network stay open,
// except OpenCode's own credentials: with them a command could ask the server to write for it.
//
// Everything is started through a launcher that has the shell's own name, so OpenCode parses and passes the command as
// always. It reads what holds for the session from a file outside what any agent can write.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

import * as mac from "./write-block-mac.ts";
import * as windows from "./write-block-windows.ts";

const home = homedir();
export const base = join(process.env.XDG_DATA_HOME || join(home, ".local", "share"), "opopencode", "block");
export const sessions = join(base, "sessions");

/** The path the system compares: links are followed, also a link to nothing, which a write would create. */
export function real(path: string, depth = 0): string {
  const full = resolve(path);
  try {
    return realpathSync.native(full);
  } catch {
    try {
      if (depth < 20 && lstatSync(full).isSymbolicLink()) return real(resolve(dirname(full), readlinkSync(full)), depth + 1);
    } catch {}
    const parent = dirname(full);
    return parent === full ? full : join(real(parent, depth), basename(full));
  }
}

const folded = (path: string) => {
  const whole = path.endsWith(sep) ? path : path + sep;
  return process.platform === "linux" ? whole : whole.toLowerCase();
};
export const within = (path: string, folder: string) => folded(path).startsWith(folded(folder));

/** What one session may write, as real paths. */
export interface Rules {
  project: string;
  /** The folder git commits to, which a worktree has outside itself, and the worktree's own. */
  repository: string | null;
  gitDir: string | null;
  /** Folders of its own for temporary files and, for an external agent, its state. */
  scratch: string;
  state: string[];
  /** Read only inside the folders above: what would let a later program run outside them. */
  kept: string[];
  /** Neither read nor written. */
  secret: string[];
}

const repositories = new Map<string, { repository: string; gitDir: string } | null>();
function repositoryOf(project: string) {
  if (!repositories.has(project)) {
    try {
      const [common, own] = execFileSync("git", ["rev-parse", "--git-common-dir", "--git-dir"], { cwd: project, encoding: "utf8", windowsHide: true, timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim().split(/\r?\n/);
      repositories.set(project, { repository: real(resolve(project, common!)), gitDir: real(resolve(project, own!)) });
    } catch {
      return null;
    }
  }
  return repositories.get(project)!;
}

/** OpenCode's sign-ins, its database (which holds linked computers' tokens), the server's password, and the desktop app's own folders, which hold other servers' passwords. */
function secrets(): string[] {
  const data = join(process.env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode");
  const state = join(process.env.XDG_STATE_HOME || join(home, ".local", "state"), "opencode");
  const named = (folder: string, name: RegExp) => { try { return readdirSync(folder).filter((each) => name.test(each)).map((each) => join(folder, each)); } catch { return []; } };
  const apps = process.platform === "win32" ? process.env.APPDATA || join(home, "AppData", "Roaming") : join(home, "Library", "Application Support");
  return [join(data, "auth.json"), ...named(data, /\.db(-wal|-shm|-journal)?$/), join(state, "service.json"), ...named(state, /^service.*\.json$/), ...named(apps, /^(rune-opencode|ai\.opencode\.desktop)(\.|$)/), join(base, "run")];
}

/** What a session working in `directory` may write. `agent` adds what an external agent needs to work at all. */
export function rulesFor(directory: string, id: string, agent: { state: string[]; settings: string[] } = { state: [], settings: [] }): Rules {
  const project = real(directory);
  // A rule on a whole drive doesn't reach what is on it, and would leave nothing closed anyway.
  if (dirname(project) === project) throw new Error("The project is a whole drive");
  const git = repositoryOf(project);
  const scratch = join(real(tmpdir()), `opopencode-${id.replace(/\W/g, "_")}`);
  mkdirSync(scratch, { recursive: true });
  const inGit = git === null ? [] : [
    ...["hooks", "config", "config.lock", "config.worktree"].map((name) => join(git.repository, name)),
    ...(folded(git.gitDir) === folded(git.repository) ? [] : [...["config", "config.lock", "config.worktree", "commondir", "gitdir"].map((name) => join(git.gitDir, name)), join(project, ".git")]),
  ];
  return {
    project, scratch, repository: git?.repository ?? null, gitDir: git?.gitDir ?? null,
    state: agent.state.map((path) => { mkdirSync(path, { recursive: true }); return real(path); }),
    // A project's own OpenCode config can add plugins, which the server would run with no limit.
    kept: [...inGit, ...["opencode.json", "opencode.jsonc", ".opencode"].map((name) => join(project, name)), ...agent.settings.filter((path) => folded(real(path)) !== folded(project))],
    secret: secrets(),
  };
}

/** Why a file tool may not write `path`, or null. The same line the system draws for commands. */
export function outsideRules(rules: Rules, path: string, extra: string[] = []): string | null {
  const at = real(path);
  if (![rules.project, rules.repository, rules.scratch, ...extra.map((each) => real(each))].some((root) => root !== null && within(at, root))) return `${path} is outside this project`;
  if ([...rules.kept, ...rules.secret].some((kept) => within(at, real(kept)))) return `${path} could change what runs outside this project`;
  return null;
}

let found: { reason: string | null } | null = null;
/** Why this computer can't enforce it, or null when it can. */
export function unavailable(): string | null {
  return (found ??= { reason: process.platform === "win32" ? windows.unavailable() : process.platform === "darwin" ? mac.unavailable() : "Not supported on Linux yet" }).reason;
}
/** Looks again, after the user installed what was missing. */
export const recheck = () => { found = null; };

/** Why it can't be enforced for this project, or null. */
export function problem(directory: string): string | null {
  const reason = unavailable();
  if (reason !== null) return reason;
  const project = real(directory);
  if (dirname(project) === project) return "The project is a whole drive";
  return process.platform === "win32" ? windows.unholdable(project) : null;
}

/** Why it is no use switching it on for this project, or null. */
export const useless = (directory: string): string | null => problem(directory) ?? (process.platform === "win32" ? windows.shellProblem(real(directory)) : null);

/** Writes what holds for `id` now: nothing is held (`null` directory), or only that project may be written. */
export function write(id: string, directory: string | null, agent?: { state: string[]; settings: string[] }): string {
  mkdirSync(sessions, { recursive: true });
  const file = join(sessions, id.replace(/[^\w-]/g, "_"));
  let body = "open";
  if (directory !== null) {
    const reason = problem(directory);
    if (reason !== null) throw new Error(`Writes can't be kept in this project: ${reason}`);
    const rules = rulesFor(directory, id, agent);
    if (process.platform === "win32") body = windows.spec(rules);
    else {
      body = mac.rules(rules);
      writeFileSync(`${file}.env`, `export TMPDIR='${rules.scratch.replaceAll("'", "'\\''")}'\n`, { mode: 0o600 });
    }
  }
  if (!existsSync(file) || readFileSync(file, "utf8") !== body) writeFileSync(file, body, { mode: 0o600 });
  return file;
}

const launchers = new Map<string, string>();
/** The launcher under the name of `program`. */
function launcher(program: string): string {
  const name = basename(program);
  let path = launchers.get(name);
  if (path === undefined || !existsSync(path)) {
    const folder = join(base, "bin");
    mkdirSync(folder, { recursive: true });
    if (process.platform === "win32") path = windows.launcher(folder, name);
    else {
      path = join(folder, name);
      writeFileSync(path, mac.LAUNCHER.replaceAll("__SESSIONS__", sessions.replaceAll("'", "'\\''")), { mode: 0o700 });
      chmodSync(path, 0o700);
    }
    launchers.set(name, path);
  }
  return path;
}

/** Makes a shell command OpenCode is about to start go through the launcher, which knows the session by its id. */
export function wrapShell(event: { shell: string; env: Record<string, string | undefined> }) {
  mkdirSync(sessions, { recursive: true });
  delete event.env.OPOPENCODE_SPEC;
  Object.assign(event.env, { OPOPENCODE_SHELL: event.shell, OPOPENCODE_SESSIONS: sessions });
  event.shell = launcher(event.shell);
}

/** How to start a program held by the file `spec`. */
export function wrap(spec: string, program: string): { program: string; env: Record<string, string> } {
  const path = isAbsolute(program) ? program : which(program);
  return { program: launcher(process.platform === "win32" && !/\.exe$/i.test(path) ? `${path}.exe` : path), env: { OPOPENCODE_SPEC: spec, OPOPENCODE_SHELL: path } };
}

function which(program: string): string {
  for (const folder of (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":")) {
    for (const name of process.platform === "win32" ? [`${program}.exe`] : [program]) if (folder && existsSync(join(folder, name))) return join(folder, name);
  }
  throw new Error(`${program} was not found`);
}

/** Releases what was held for sessions, once nothing is kept in a project. */
export function release() {
  windows.unpin();
  // Not removed: a command that waits for the user's answer goes through the launcher, which looks for its file.
  for (const name of existsSync(sessions) ? readdirSync(sessions) : []) {
    if (name.endsWith(".env")) rmSync(join(sessions, name), { force: true });
    else writeFileSync(join(sessions, name), "open", { mode: 0o600 });
  }
}
