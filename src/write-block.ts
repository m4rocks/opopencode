// "Only write in this project": the system keeps a program, and all it starts, from writing outside the folders it is
// given. sandbox-exec on macOS, Microsoft's MXC on Windows (ported from m4code). Reading and the network stay open,
// except OpenCode's own credentials: with them a command could ask the server to write for it.
//
// Everything is started through a launcher that has the shell's own name, so OpenCode parses and passes the command as
// always. It reads what holds for the session from a file outside what any agent can write.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
  worktrees: string[];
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

/**
 * Whether the project is really of the repository git finds. A `.git` in it may be a command's own, naming any other
 * repository, which would then be open for writing. What a worktree or a submodule belongs to names it back.
 */
function belongs(project: string, { repository, gitDir }: { repository: string; gitDir: string }): boolean {
  const own = join(project, ".git");
  if (within(repository, project) || lstatSync(own, { throwIfNoEntry: false }) === undefined) return true;
  if (within(gitDir, project)) return false;
  const named = (file: string, pattern: RegExp) => { try { return pattern.exec(readFileSync(join(gitDir, file), "utf8"))?.[1]?.trim(); } catch { return undefined; } };
  const back = named("gitdir", /^(.+)$/m), tree = named("config", /^\s*worktree\s*=\s*"?([^"\n]+)"?\s*$/m);
  return (back !== undefined && folded(real(dirname(resolve(gitDir, back)))) === folded(project)) || (tree !== undefined && folded(real(resolve(gitDir, tree))) === folded(project));
}

const repositories = new Map<string, { repository: string; gitDir: string } | null>();
/** Whether git could find a repository at all, which spares starting it before every command of a project without one. */
function hasGit(project: string): boolean {
  for (let at = project; ; at = dirname(at)) {
    if (lstatSync(join(at, ".git"), { throwIfNoEntry: false }) !== undefined || existsSync(join(at, "HEAD"))) return true;
    if (dirname(at) === at) return process.env.GIT_DIR !== undefined;
  }
}
function repositoryOf(project: string) {
  if (!repositories.has(project)) {
    if (!hasGit(project)) return null;
    try {
      const [common, own] = execFileSync("git", ["rev-parse", "--git-common-dir", "--git-dir"], { cwd: project, encoding: "utf8", windowsHide: true, timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim().split(/\r?\n/);
      const git = { repository: real(resolve(project, common!)), gitDir: real(resolve(project, own!)) };
      if (!belongs(project, git)) return null;
      repositories.set(project, git);
    } catch {
      return null;
    }
  }
  return repositories.get(project)!;
}

/**
 * The worktrees OpenCode made of this project, which count as part of it. They are looked for in OpenCode's own folder,
 * where no held command may make one: git's list is inside the project, so a command could add any folder to it. A
 * session locked to a worktree stays in that one.
 */
function worktreesOf(project: string, git: { repository: string; gitDir: string } | null): { folder: string; gitDir: string }[] {
  // A `.git` that is a file or a link can name any other repository, and a command may have put it there.
  const main = lstatSync(join(project, ".git"), { throwIfNoEntry: false })?.isDirectory() && git !== null && folded(join(project, ".git")) === folded(git.repository);
  if (!main) return [];
  const root = real(join(process.env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode", "worktree"));
  const folders = (at: string) => { try { return readdirSync(at, { withFileTypes: true }).filter((each) => each.isDirectory()).map((each) => join(at, each.name)); } catch { return []; } };
  return folders(root).flatMap(folders).flatMap((folder) => {
    try {
      const named = /^gitdir: (.+)$/m.exec(readFileSync(join(folder, ".git"), "utf8"))?.[1];
      if (named === undefined) return [];
      const gitDir = real(resolve(folder, named.trim()));
      // Git may have forgotten one whose folder is still there.
      return lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory() && folded(dirname(gitDir)) === folded(join(git.repository, "worktrees")) ? [{ folder, gitDir }] : [];
    } catch { return []; }
  });
}
/** Whether git makes a new worktree's own folder in the repository. Through a link it would use one a command prepared, with its hooks. */
export function plainWorktrees(project: string): boolean {
  const git = repositoryOf(real(project));
  // One there that isn't the project's own: git would write to the repository it names.
  if (git === null) return lstatSync(join(real(project), ".git"), { throwIfNoEntry: false }) === undefined;
  return lstatSync(join(git.repository, "worktrees"), { throwIfNoEntry: false })?.isSymbolicLink() !== true;
}
/** Lets go of what is held in git's folder for the worktree `path`, until the next command. */
export function letGo(rules: Rules, path: string) {
  if (process.platform !== "win32") return;
  const at = folded(real(path));
  const found = rules.worktrees.some((each) => folded(each) === at) ? worktreesOf(rules.project, repositoryOf(rules.project)).find((each) => folded(each.folder) === at) : undefined;
  if (found) windows.unpin(found.gitDir);
}
/** The worktrees of a repository that are outside `project`, as git's folders for them. */
function elsewhere(repository: string, project: string): string[] {
  const root = join(repository, "worktrees");
  try {
    return readdirSync(root).map((name) => join(root, name)).filter((each) => {
      try { return !within(real(dirname(resolve(each, readFileSync(join(each, "gitdir"), "utf8").trim()))), project); } catch { return false; }
    });
  } catch { return []; }
}
/** What decides which repository a worktree belongs to, and so whose hooks git runs in it. */
const pointers = (gitDir: string) => ["config", "config.lock", "config.worktree", "commondir", "gitdir"].map((name) => join(gitDir, name));
/** A project's own OpenCode config can add plugins, which the server would run with no limit. */
const configs = (folder: string) => ["opencode.json", "opencode.jsonc", ".opencode"].map((name) => join(folder, name));

/** Where its rules can be. The rest of `.opencode` is often left out of git, so a worktree lacks it by rights. */
const ruled = (folder: string) => [folder, join(folder, ".opencode")].flatMap((at) => ["opencode.json", "opencode.jsonc"].map((name) => join(at, name)));

/** Whether all there is at `path` is at `model` too, byte for byte. A link counts as different. */
function copied(path: string, model: string): boolean {
  const [own, other] = [path, model].map((each) => lstatSync(each, { throwIfNoEntry: false }));
  if (own === undefined) return true;
  if (own.isDirectory()) return other?.isDirectory() === true && readdirSync(path).every((name) => copied(join(path, name), join(model, name)));
  return own.isFile() && other?.isFile() === true && own.size === other.size && readFileSync(path).equals(readFileSync(model));
}

/**
 * Whether a session may move to `path` without a word: the project itself, or a worktree whose OpenCode config is the
 * project's. A command can commit another config, which a new worktree then has, and OpenCode would run its plugins. Or commit none, and the
 * project's own rules would be gone.
 */
export function movable(rules: Rules, path: string): boolean {
  const at = folded(real(path));
  if (at === folded(rules.project)) return true;
  const worktree = rules.worktrees.find((each) => folded(each) === at);
  return worktree !== undefined && configs(worktree).every((each, index) => copied(each, configs(rules.project)[index]!)) && ruled(worktree).every((each, index) => existsSync(each) || !existsSync(ruled(rules.project)[index]!));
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
  const own = join(project, ".git");
  // Where the project has no repository of its own, a command could make one with hooks, which OpenCode's git then runs.
  const inGit = git !== null && folded(own) === folded(git.repository) ? [] : [own];
  if (git !== null) inGit.push(
    ...["hooks", "config", "config.lock", "config.worktree"].map((name) => join(git.repository, name)),
    ...(folded(git.gitDir) === folded(git.repository) ? [] : pointers(git.gitDir)),
  );
  const made = worktreesOf(project, git);
  // Another worktree's branch, staged files and hooks are no part of this project, though git keeps them in here.
  if (git !== null) inGit.push(...elsewhere(git.repository, project).filter((each) => !made.some(({ gitDir }) => folded(real(gitDir)) === folded(real(each)))));
  const worktrees = made.map(({ folder }) => folder);
  inGit.push(...made.flatMap(({ folder, gitDir }) => [join(folder, ".git"), ...pointers(gitDir)]));
  return {
    project, worktrees, scratch, repository: git?.repository ?? null, gitDir: git?.gitDir ?? null,
    state: agent.state.map((path) => { mkdirSync(path, { recursive: true }); return real(path); }),
    kept: [...inGit, ...[project, ...worktrees].flatMap(configs), ...agent.settings.filter((path) => folded(real(path)) !== folded(project))],
    secret: secrets(),
  };
}

/** Why a file tool may not write `path`, or null. The same line the system draws for commands. */
export function outsideRules(rules: Rules, path: string, extra: string[] = []): string | null {
  const at = real(path);
  if (![rules.project, ...rules.worktrees, rules.repository, rules.scratch, ...extra.map((each) => real(each))].some((root) => root !== null && within(at, root))) return `${path} is outside this project`;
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

/** In one go: a command that is starting may be reading it. */
function replace(file: string, body: string) {
  if (existsSync(file) && readFileSync(file, "utf8") === body) return;
  const next = `${file}.${process.pid}.new`;
  writeFileSync(next, body, { mode: 0o600 });
  // Windows replaces no file that is open.
  try { renameSync(next, file); } catch { rmSync(next, { force: true }); writeFileSync(file, body, { mode: 0o600 }); }
}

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
      const scratch = rules.scratch.replaceAll("'", "'\\''");
      // zsh writes a here-document to a file of its own, in /tmp whatever TMPDIR says.
      replace(`${file}.env`, `export TMPDIR='${scratch}' TMPPREFIX='${scratch}/zsh'\n`);
    }
  }
  replace(file, body);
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
