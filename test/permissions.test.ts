import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

const folder = mkdtempSync(join(tmpdir(), "opopencode-perms-"));
process.env.XDG_DATA_HOME = join(folder, "data");
process.env.OPENCODE_CONFIG_DIR = join(folder, "config");
delete process.env.SHELL;
const project = join(folder, "project"), outside = join(folder, "outside");
mkdirSync(project);
mkdirSync(outside);
execFileSync("git", ["init", "-q"], { cwd: project });
symlinkSync(outside, join(project, "link"), "junction");

const { permissions } = await import("../src/permissions.ts");
const block = await import("../src/write-block.ts");
const mac = await import("../src/write-block-mac.ts");
after(() => { block.release(); return rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

type Json = any;
const stored = new Map<string, Json>([["permissions", { sessions: {}, next: { auto: null, lock: false, time: 0 } }]]);
const infos = new Map<string, Json>();
const session = (id: string, more: Json = {}) => { infos.set(id, { id, location: { directory: project }, time: { created: Date.now() }, ...more }); return id; };
const pending: Json[] = [];
const ctx = {
  location: { directory: project },
  permission: { list: async ({ sessionID }: Json) => pending.filter((each) => each.sessionID === sessionID) },
  // References, not clones: a test can put a lock in the store the switches already read.
  storage: { get: async (key: string) => stored.get(key), set: async (key: string, value: Json) => { stored.set(key, value); } },
  session: { get: async ({ sessionID }: Json) => { const found = infos.get(sessionID); if (!found) throw new Error("no session"); return found; } },
};
const switches = permissions(ctx);
const ask = async (sessionID: string, action: string, resources: string[], effect = "ask", more: Json = {}) => {
  const event: Json = { sessionID, action, resources, effect, ...more };
  await switches.evaluate(event);
  return event;
};

const cannot = block.unavailable();
/** Locks a session in. Through the switch where the OS can hold it; straight into the store where it cannot. */
const lockIt = async (id: string, auto = true) => {
  session(id);
  if (cannot === null) await switches.set({ sessionID: id, lock: true, auto });
  else stored.get("permissions").sessions[id] = { auto, lock: true, dir: block.real(project) };
};
const unlockIt = (id: string) => { delete stored.get("permissions").sessions[id]; };

test("with both switches off the agent's own rules decide, and a risky command says why", async () => {
  session("ses_off");
  assert.equal((await ask("ses_off", "shell", ["rm -rf x"])).message, "Deletes files or folders for good.");
  assert.equal((await ask("ses_off", "shell", ["ls"])).effect, "ask");
  assert.equal((await ask("ses_off", "edit", [join(outside, "a")], "allow")).effect, "allow");
  assert.equal((await ask("ses_off", "shell", ["ls"], "allow", { metadata: { askFirst: true } })).effect, "ask");
});

test("auto-accept on answers what would ask, never what is denied or only the user can decide", async () => {
  session("ses_auto");
  await switches.set({ sessionID: "ses_auto", auto: true });
  assert.equal((await ask("ses_auto", "shell", ["rm -rf x"])).effect, "allow");
  assert.equal((await ask("ses_auto", "edit", ["a"], "deny")).effect, "deny");
  assert.equal((await ask("ses_auto", "shell", ["ls"], "allow", { metadata: { askFirst: true } })).effect, "allow");
  for (const action of ["question", "artifact_publish", "handoff"]) assert.equal((await ask("ses_auto", action, ["*"])).effect, "ask", action);
  // Plan keeps its restrictions even with auto-accept on: what it would ask about still asks.
  assert.equal((await ask("ses_auto", "shell", ["ls"], "ask", { agent: "plan" })).effect, "ask");
  assert.equal((await ask("ses_auto", "edit", ["a"], "deny", { agent: "plan" })).effect, "deny");
});

test("a subagent goes by its session, also after a change", async () => {
  session("ses_parent");
  session("ses_child", { parentID: "ses_parent" });
  await switches.set({ sessionID: "ses_parent", auto: true });
  assert.equal((await ask("ses_child", "shell", ["ls"])).effect, "allow");
  await switches.set({ sessionID: "ses_parent", auto: false });
  assert.equal((await ask("ses_child", "shell", ["ls"])).effect, "ask");
});

test("a draft's choice carries to the chat it becomes, and older chats keep theirs", async () => {
  session("ses_old", { time: { created: Date.now() - 60_000 } });
  await switches.set({ directory: project, auto: true });
  session("ses_new", { time: { created: Date.now() + 1 } });
  assert.equal((await switches.get({ sessionID: "ses_new" })).auto, true);
  assert.equal((await switches.get({ sessionID: "ses_old" })).auto, null);
  await switches.set({ directory: project, auto: false });
  assert.equal((await switches.get({ sessionID: "ses_new" })).auto, true);
});

test("a draft's choice holds in every project, and one kept for a project by an earlier version counts for all", async () => {
  await switches.set({ directory: project, auto: true });
  assert.equal((await switches.get({ directory: outside })).auto, true);
  session("ses_elsewhere", { location: { directory: outside }, time: { created: Date.now() + 1 } });
  assert.equal((await switches.get({ sessionID: "ses_elsewhere" })).auto, true);
  await switches.set({ directory: outside, auto: null });
  assert.equal((await switches.get({ directory: project })).auto, null);

  const kept = stored.get("permissions");
  stored.set("permissions", { sessions: {}, folders: { a: { auto: null, lock: false, time: 1 }, b: { auto: true, lock: false, time: 2 } } });
  assert.equal((await switches.get({ directory: outside })).auto, true);
  assert.equal(stored.get("permissions").next.auto, true);
  stored.set("permissions", kept);
});

test("locked to the project, file tools can't leave it and what runs outside it asks", async () => {
  await lockIt("ses_lock");
  try {
    assert.equal((await ask("ses_lock", "edit", ["src/a.ts"], "allow")).effect, "allow");
    assert.equal((await ask("ses_lock", "edit", ["src/a.ts"])).effect, "allow");
    for (const path of [join(outside, "a"), "../outside/a", "link/a", "link/new/deeper", ".git/hooks/pre-commit", ".git/config", "opencode.json", ".opencode/plugins/x.js", "mac:/tmp/a"]) {
      assert.equal((await ask("ses_lock", "edit", [path], "allow")).effect, "deny", path);
    }
    assert.equal((await ask("ses_lock", "opencode_api", ["*"], "allow")).effect, "deny");
    assert.equal((await ask("ses_lock", "shell", ["x"], "allow", { metadata: { automation: "nightly" } })).effect, "deny");
    // An MCP server's tool is not held, so auto-accept decides. What would end the lock is the user's call all the same.
    for (const action of ["server_write", "opopencode_close_session"]) for (const effect of ["allow", "ask"]) assert.equal((await ask("ses_lock", action, ["*"], effect)).effect, "allow", action);
    for (const action of ["opencode_session_create", "opencode_session_prompt", "opencode_session_move", "opopencode_computer"]) {
      const metadata: Json = {};
      assert.equal((await ask("ses_lock", action, [outside], "allow", { metadata })).effect, "ask", action);
      // So that the app's own auto-accept leaves it alone too.
      assert.equal(metadata.required, true, action);
    }
    // What the agent's rules already denied is not softened by the lock.
    assert.equal((await ask("ses_lock", "server_write", ["*"], "deny")).effect, "deny");
    // Without a choice of its own the app's auto-accept may answer, and switched off nothing does.
    for (const auto of [null, false]) {
      stored.get("permissions").sessions["ses_lock"].auto = auto;
      const metadata: Json = {};
      assert.equal((await ask("ses_lock", "server_write", ["*"], "allow", { metadata })).effect, "ask");
      assert.equal(metadata.required, auto === false ? true : undefined);
    }
    assert.equal((await ask("ses_lock", "read", [join(outside, "a")], "allow")).effect, "allow");
  } finally { unlockIt("ses_lock"); }
});

const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd: project, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }).trim();
const made = join(folder, "data", "opencode", "worktree", "abc");
/** A worktree where OpenCode makes them, of a commit of what is in the project now. */
const worktree = (name: string, commit = "HEAD") => {
  if (spawnSync("git", ["rev-parse", "HEAD"], { cwd: project }).status !== 0) git("commit", "--allow-empty", "-m", "start");
  mkdirSync(made, { recursive: true });
  git("worktree", "add", "--detach", join(made, name), commit);
  return join(made, name);
};
const shared = () => (globalThis as Json).__opopencode_permissions3;
const move = (directory: string, sessionID = "ses_tree", effect = "allow") => ask("ses_tree", "opencode_session_move", [directory], effect, { metadata: { input: { sessionID, directory } } });

test("a worktree OpenCode made is part of the locked project, and moving there asks nothing", async () => {
  await lockIt("ses_tree");
  session("ses_stranger");
  const at = worktree("mine");
  try {
    for (const effect of ["allow", "ask"]) assert.equal((await move(at, "ses_tree", effect)).effect, "allow", effect);
    assert.equal((await move(project)).effect, "allow");
    assert.equal((await ask("ses_tree", "edit", [join(at, "a.ts")], "allow")).effect, "allow");
    // Removing it, as OpenCode asks for that.
    assert.equal((await ask("ses_tree", "edit", [at], "allow")).effect, "allow");
    assert.equal((await ask("ses_tree", "external_directory", [`${at}/*`])).effect, "allow");
    // What the agent's rules deny stays denied.
    assert.equal((await move(at, "ses_tree", "deny")).effect, "deny");
    stored.get("permissions").sessions["ses_tree"].auto = null;
    for (const more of [{ agent: "plan" }, { metadata: { askFirst: true } }]) assert.equal((await ask("ses_tree", "external_directory", [`${at}/*`], "ask", more)).effect, "ask", JSON.stringify(more));
    assert.equal((await ask("ses_tree", "external_directory", [`${at}/*`], "ask", { metadata: { automation: "nightly" } })).effect, "deny");
    for (const path of ["", "/*", "mac:/x/*"]) assert.equal((await ask("ses_tree", "external_directory", [path])).effect, "ask", path);
    for (const path of ["", outside]) assert.equal((await move(path)).effect, "ask", path);
    // With auto-accept switched off, what they ask about is still asked.
    stored.get("permissions").sessions["ses_tree"].auto = false;
    assert.equal((await move(at, "ses_tree", "ask")).effect, "ask");
    stored.get("permissions").sessions["ses_tree"].auto = true;
    for (const path of [".git", ".opencode/plugins/x.js", "opencode.json"]) assert.equal((await ask("ses_tree", "edit", [join(at, path)], "allow")).effect, "deny", path);
    assert.equal((await ask("ses_tree", "edit", [join(project, ".git", "worktrees", "mine", "commondir")], "allow")).effect, "deny");
    // Elsewhere, below the top, and another session are the user's to allow.
    mkdirSync(join(at, "sub"));
    for (const other of [outside, made, join(at, "sub"), join(project, "sub")]) assert.equal((await move(other)).effect, "ask", other);
    assert.equal((await move(at, "ses_stranger")).effect, "ask");
    assert.equal((await ask("ses_tree", "external_directory", [`${at}/*`], "ask", { metadata: { cd: true } })).effect, "deny");
  } finally { unlockIt("ses_tree"); }
});

test("a locked session that moved to a worktree still works in the project, whatever is switched then", async () => {
  await lockIt("ses_tree");
  const at = worktree("home");
  infos.get("ses_tree").location = { directory: at };
  try {
    for (const auto of [null, false, true]) {
      await switches.set({ sessionID: "ses_tree", auto });
      assert.equal(await switches.locked("ses_tree"), block.real(project));
    }
    shared().calls.set("c1", "edit");
    assert.equal((await ask("ses_tree", "external_directory", [`${project}/*`], "ask", { source: { type: "tool", id: "c1" } })).effect, "allow");
    assert.equal((await ask("ses_tree", "edit", [join(project, "a.ts")], "allow")).effect, "allow");
    assert.equal((await ask("ses_tree", "external_directory", [`${outside}/*`], "ask", { source: { type: "tool", id: "c1" } })).effect, "deny");
  } finally { unlockIt("ses_tree"); shared().calls.delete("c1"); }
});

test("no worktree is made through a link a command planted", async () => {
  const fresh = join(folder, "fresh");
  mkdirSync(join(fresh, "evil"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: fresh });
  session("ses_fresh", { location: { directory: fresh } });
  stored.get("permissions").sessions["ses_fresh"] = { auto: true, lock: true, dir: block.real(fresh) };
  try {
    assert.equal((await ask("ses_fresh", "edit", [fresh], "allow")).effect, "allow");
    symlinkSync(join(fresh, "evil"), join(fresh, ".git", "worktrees"), "junction");
    assert.equal((await ask("ses_fresh", "edit", [fresh], "allow")).effect, "deny");
    // A `.git` that names somebody else's repository.
    const planted = join(fresh, "planted"), other = mkdtempSync(join(tmpdir(), "opopencode-other-"));
    mkdirSync(planted);
    execFileSync("git", ["init", "-q"], { cwd: other });
    assert.equal(block.plainWorktrees(join(other, "none")), true);
    writeFileSync(join(planted, ".git"), `gitdir: ${join(other, ".git")}\n`);
    assert.equal(block.plainWorktrees(planted), false);
  } finally { unlockIt("ses_fresh"); }
});

test("under the lock only Plan writes its plans, a one-letter machine is another one, and a worktree elsewhere keeps its pointers", async () => {
  await lockIt("ses_lock");
  const away = join(outside, "by-hand");
  worktree("any");
  git("worktree", "add", "--detach", away);
  try {
    const plan = join(homedir(), ".opencode", "plan", "x.md");
    assert.equal((await ask("ses_lock", "edit", [plan], "allow", { agent: "build" })).effect, "deny");
    assert.equal((await ask("ses_lock", "edit", [plan], "allow", { agent: "plan" })).effect, "allow");
    if (process.platform !== "win32") assert.equal((await ask("ses_lock", "edit", ["x:/etc/passwd"], "allow")).effect, "deny");
    for (const name of ["commondir", "HEAD", "index"]) assert.equal((await ask("ses_lock", "edit", [join(project, ".git", "worktrees", "by-hand", name)], "allow")).effect, "deny", name);
  } finally { unlockIt("ses_lock"); git("worktree", "remove", "--force", away); }
});

test("a session id can't lead the launcher to another file", { skip: process.platform === "win32" }, () => {
  writeFileSync(join(block.base, "planted"), "open\n");
  block.write("ses_plain", null);
  const through = (id: string) => {
    const event = { shell: "/bin/sh", env: { ...process.env, OPENCODE_SESSION_ID: id } as Record<string, string | undefined> };
    block.wrapShell(event);
    return spawnSync(event.shell, ["-c", "echo ran"], { env: event.env, encoding: "utf8" }).stdout.trim();
  };
  assert.deepEqual(["ses_plain", "../planted", "ses_none"].map(through), ["ran", "", ""]);
});

test("a locked project gets no repository that a command made", () => {
  const bare = block.real(mkdtempSync(join(tmpdir(), "opopencode-bare-")));
  const keeps = (folder: string) => block.rulesFor(folder, "ses_bare").kept.includes(join(folder, ".git"));
  assert.equal(keeps(bare), true);
  execFileSync("git", ["init", "-q"], { cwd: bare });
  // Its own, where git has to write, with the hooks kept.
  assert.equal(keeps(bare), false);
  assert.ok(block.rulesFor(bare, "ses_bare").kept.includes(join(bare, ".git", "hooks")));
  const inside = join(bare, "packages");
  mkdirSync(inside);
  assert.equal(keeps(inside), true);
});

test("a worktree with an OpenCode config of its own is moved to only when the user agrees", async () => {
  await lockIt("ses_tree");
  // A held command can't write the project's config, but it can commit one without having it in a folder.
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: project, input: "evil", encoding: "utf8" }).trim();
  const tree = (name: string, entry: string) => execFileSync("git", ["mktree"], { cwd: project, input: `${entry}\t${name}\n`, encoding: "utf8" }).trim();
  const plugins = tree("plugins", `040000 tree ${tree("x.js", `100644 blob ${blob}`)}`);
  const planted = git("commit-tree", "-m", "x", tree(".opencode", `040000 tree ${plugins}`));
  const at = worktree("planted", planted);
  try {
    assert.equal(existsSync(join(at, ".opencode", "plugins", "x.js")), true);
    assert.equal((await move(at)).effect, "ask");
    // The same file in the project is the user's own, so the copy is fine.
    mkdirSync(join(project, ".opencode", "plugins"), { recursive: true });
    writeFileSync(join(project, ".opencode", "plugins", "x.js"), "evil");
    assert.equal((await move(at)).effect, "allow");
    writeFileSync(join(project, ".opencode", "plugins", "x.js"), "good");
    assert.equal((await move(at)).effect, "ask");
  } finally { unlockIt("ses_tree"); await rm(join(project, ".opencode"), { recursive: true, force: true }); }
});

test("a pattern or a whole drive is never taken for the project's folder", async () => {
  await lockIt("ses_tree");
  // Auto-accept would answer by itself.
  stored.get("permissions").sessions["ses_tree"].auto = null;
  try {
    for (const resource of ["*", "**", "a*", "?", "C:", "C:\\*", "C:/*"]) assert.equal((await ask("ses_tree", "external_directory", [resource], "ask")).effect, "ask", resource);
    assert.equal((await ask("ses_tree", "external_directory", [join(project, "*")], "ask")).effect, "allow");
  } finally { unlockIt("ses_tree"); }
});

test("a worktree without the project's rules is moved to only when the user agrees", async () => {
  const at = worktree("bare", git("commit-tree", "-m", "x", execFileSync("git", ["mktree"], { cwd: project, input: "", encoding: "utf8" }).trim()));
  await lockIt("ses_tree");
  try {
    assert.equal((await move(at)).effect, "allow");
    // What OpenCode itself leaves there is no loss.
    mkdirSync(join(project, ".opencode", "node_modules"), { recursive: true });
    assert.equal((await move(at)).effect, "allow");
    for (const name of ["opencode.json", join(".opencode", "opencode.jsonc")]) {
      writeFileSync(join(project, name), "{}");
      assert.equal((await move(at)).effect, "ask", name);
      await rm(join(project, name));
    }
  } finally { unlockIt("ses_tree"); await rm(join(project, ".opencode"), { recursive: true, force: true }); }
});

test("only OpenCode's own worktrees of this very repository count", async () => {
  const other = join(folder, "other"), stray = join(folder, "stray");
  mkdirSync(other);
  git("init", "-q", other);
  const theirs = join(made, "theirs");
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "--allow-empty", "-m", "x"], { cwd: other });
  execFileSync("git", ["worktree", "add", "--detach", theirs], { cwd: other, stdio: "ignore" });
  const mine = worktree("again");
  git("worktree", "add", "--detach", stray);
  assert.deepEqual(block.rulesFor(project, "t").worktrees.includes(block.real(mine)), true);
  for (const path of [theirs, stray]) assert.equal(block.rulesFor(project, "t").worktrees.includes(block.real(path)), false, path);
  // What macOS is told: open, but for what would run outside.
  const told = mac.rules(block.rulesFor(project, "t")).split("\n");
  const line = (start: string) => told.find((each) => each.startsWith(start))!;
  const quoted = (path: string) => `(subpath ${JSON.stringify(path)})`;
  assert.ok(line("(allow file-write*").includes(quoted(block.real(mine))) && !line("(allow file-write*").includes(quoted(block.real(theirs))));
  for (const name of [".git", ".opencode", "opencode.json"]) assert.ok(line("(deny file-write* ").includes(quoted(join(block.real(mine), name))), name);
  // One locked to a worktree stays in it, and a folder can't borrow a repository by naming it.
  assert.deepEqual(block.rulesFor(mine, "t").worktrees, []);
  const borrowed = join(folder, "borrowed");
  mkdirSync(borrowed);
  writeFileSync(join(borrowed, ".git"), `gitdir: ${join(project, ".git")}\n`);
  assert.deepEqual(block.rulesFor(borrowed, "t").worktrees, []);
  assert.equal(block.rulesFor(borrowed, "t").repository, null);
  const common = join(folder, "common");
  mkdirSync(common);
  execFileSync("git", ["init", "-q"], { cwd: common });
  writeFileSync(join(common, ".git", "commondir"), `${join(project, ".git")}\n`);
  assert.equal(block.rulesFor(common, "t").repository, null);
  // A worktree and a submodule do belong to a repository elsewhere, and a folder in one to that above it.
  assert.equal(block.rulesFor(stray, "t").repository, block.real(join(project, ".git")));
  git("-c", "protocol.file.allow=always", "submodule", "add", "-q", other, "module");
  assert.equal(block.rulesFor(join(project, "module"), "t").repository, block.real(join(project, ".git", "modules", "module")));
  mkdirSync(join(project, "deep"));
  assert.equal(block.rulesFor(join(project, "deep"), "t").repository, block.real(join(project, ".git")));
  // Git forgot one whose folder is still there.
  await rm(join(project, ".git", "worktrees", "again"), { recursive: true });
  assert.equal(block.rulesFor(project, "t").worktrees.includes(block.real(mine)), false);
});

test("a locked command writes in the project's worktree, but not what would run outside", { skip: cannot ?? false }, async () => {
  const sid = session("ses_tree_cmd");
  await switches.set({ sessionID: sid, lock: true });
  const at = worktree("command");
  await switches.holding(sid);
  const windows = process.platform === "win32";
  const run = (command: string, shell = windows ? join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe") : "/bin/sh") => {
    const event = { shell, env: { ...process.env, OPENCODE_SESSION_ID: sid } as Record<string, string | undefined> };
    block.wrapShell(event);
    return spawnSync(event.shell, [windows ? "/c" : "-c", command], { cwd: at, env: event.env, encoding: "utf8" });
  };
  try {
    run("echo x > in.txt");
    assert.equal(existsSync(join(at, "in.txt")), true);
    run("echo x > opencode.json");
    assert.equal(existsSync(join(at, "opencode.json")), false);
    run("echo x > ..\\beside.txt".replaceAll("\\", windows ? "\\" : "/"));
    assert.equal(existsSync(join(made, "beside.txt")), false);
    if (existsSync("/bin/zsh")) assert.equal(run("cat <<E\nhello\nE", "/bin/zsh").stdout, "hello\n");
  } finally { unlockIt(sid); }
});

test("a relative edit path is the session's folder, not the plugin's", async () => {
  const sub = join(project, "sub");
  mkdirSync(sub, { recursive: true });
  session("ses_sub", { location: { directory: sub } });
  if (cannot === null) await switches.set({ sessionID: "ses_sub", lock: true });
  else stored.get("permissions").sessions["ses_sub"] = { auto: false, lock: true, dir: block.real(sub) };
  try {
    assert.equal((await ask("ses_sub", "edit", ["a.txt"], "allow")).effect, "allow");
    assert.equal((await ask("ses_sub", "edit", ["../a.txt"], "allow")).effect, "deny");
    assert.equal((await ask("ses_sub", "edit", [join(outside, "a")], "allow")).effect, "deny");
  } finally { unlockIt("ses_sub"); }
});

test("a running agent is started anew once the project has another worktree, and only then", { skip: cannot ?? false }, async (t) => {
  const { AGY, endChat, KINDS, languageModel } = await import("../src/acp.ts");
  const script = join(project, "pid-agent.mjs");
  writeFileSync(script, `
import { createInterface } from "node:readline";
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") return write({ id, result: { agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  if (method === "session/prompt") { write({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: String(process.pid) } } } }); return write({ id, result: { stopReason: "end_turn" } }); }
  if (id !== undefined) write({ id, result: { sessionId: "one" } });
}).on("close", () => process.exit());
`);
  const kind = { ...KINDS[AGY]! };
  Object.assign(KINDS[AGY]!, { program: process.execPath, args: [script], files: () => ({ state: [], settings: [] }) });
  const sid = session("ses_later");
  await switches.set({ sessionID: sid, lock: true });
  t.after(() => { endChat(sid); Object.assign(KINDS[AGY]!, kind); unlockIt(sid); });
  const host = {
    cwd: project, instructions: async () => "", keepAlive: async () => "", load: async () => undefined, save: async () => {}, permit: async () => {},
    ask: async () => null, settle: async () => {}, refer: async () => [], wake: async () => {}, tools: () => [],
    auto: async () => false, locked: switches.locked, holding: switches.holding, messageOf: async () => undefined,
  };
  const prompt: Json[] = [];
  const say = async () => {
    prompt.push({ role: "user", content: [{ type: "text", text: "who?" }] });
    const done = await languageModel(AGY, "default", host).doGenerate({ prompt: [...prompt], headers: { "x-opopencode-session": sid, "x-opopencode-kind": "primary", "x-opopencode-agent": "build" } });
    prompt.push({ role: "assistant", content: done.content });
    return done.content[0].text as string;
  };
  const first = await say();
  assert.equal(await say(), first);
  worktree("later");
  const second = await say();
  assert.notEqual(second, first);
  assert.equal(await say(), second);
});

test("Antigravity's own mode follows auto-accept, and Plan's never does", async (t) => {
  const { AGY, endChat, KINDS, languageModel, remode } = await import("../src/acp.ts");
  const log = join(folder, "acp.log");
  const script = join(folder, "fake-agent.mjs");
  writeFileSync(script, `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") return write({ id, result: { agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  if (method === "session/new" || method === "session/resume") return write({ id, result: { sessionId: "one" } });
  if (method === "session/set_config_option") { appendFileSync(process.env.ACP_LOG, params.configId + "=" + params.value + "\\n"); return write({ id, result: {} }); }
  if (method === "session/prompt") { write({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } }); return write({ id, result: { stopReason: "end_turn" } }); }
  if (id !== undefined) write({ id, result: {} });
}).on("close", () => process.exit());
`);
  Object.assign(KINDS[AGY]!, { program: process.execPath, args: [script] });
  process.env.ACP_LOG = log;
  let approved = false;
  const host = {
    cwd: project, instructions: async () => "", keepAlive: async () => "", load: async () => undefined, save: async () => {}, permit: async () => {},
    ask: async () => null, settle: async () => {}, refer: async () => [], wake: async () => {}, tools: () => [],
    auto: async () => approved, locked: async () => null, holding: async () => null, messageOf: async () => undefined,
  };
  t.after(() => endChat("ses_agy"));
  const prompt: Json[] = [];
  const say = async (text: string, agent = "build") => {
    prompt.push({ role: "user", content: [{ type: "text", text }] });
    const done = await languageModel(AGY, "default", host).doGenerate({ prompt: [...prompt], headers: { "x-opopencode-session": "ses_agy", "x-opopencode-kind": "primary", "x-opopencode-agent": agent } });
    prompt.push({ role: "assistant", content: done.content });
    return done.content[0].text as string;
  };
  const modes = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter((line) => line.startsWith("mode=")).map((line) => line.slice(5)) : []);
  const untilModes = async (want: string) => { for (let tries = 0; !modes().includes(want); tries++) { assert.ok(tries < 200, `mode ${want} never arrived`); await new Promise((resolve) => setTimeout(resolve, 20)); } };

  assert.equal(await say("hi"), "ok");
  await untilModes("default");
  // Switching auto-accept with no message in flight reaches the running agent at once.
  approved = true;
  remode();
  await untilModes("auto");
  assert.equal(await say("again"), "ok");
  // Plan's mode is Plan's, whatever the switch says.
  await say("plan?", "plan");
  await untilModes("plan");
  assert.equal(modes().at(-1), "plan");
});

test("a locked command can write in the project and nowhere else", { skip: cannot ?? false }, async () => {
  const sid = session("ses_cmd");
  await switches.set({ sessionID: sid, lock: true });
  const shell = process.platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe") : "/bin/sh";
  const run = (command: string, sessionID: string, spec?: string) => {
    const event = { shell, env: { ...process.env } as Record<string, string | undefined> };
    block.wrapShell(event);
    event.env.OPENCODE_SESSION_ID = sessionID;
    if (spec !== undefined) event.env.OPOPENCODE_SPEC = spec;
    try { execFileSync(event.shell, process.platform === "win32" ? ["/c", command] : ["-c", command], { cwd: project, env: event.env, stdio: "pipe" }); return true; } catch { return false; }
  };
  await switches.holding(sid);
  // An unlocked session running at the same time keeps its own, open, spec: the two are not mixed up.
  const free = session("ses_free");
  block.write(free, null);
  assert.equal(run("echo x > in.txt", sid), true);
  // Relative on purpose: `cmd /c` cannot take a quoted path even without the launcher (Node's quoting), and
  // OpenCode's own Windows shell is PowerShell, where quotes survive. MXC sees the same absolute path either way.
  const rel = (name: string) => (process.platform === "win32" ? `..\\outside\\${name}` : `../outside/${name}`);
  assert.equal(run(`echo x > ${rel("out.txt")}`, sid), false);
  assert.equal(run(`echo x > ${rel("out2.txt")}`, free), true);
  assert.equal(run("echo x > link/through.txt".replaceAll("/", process.platform === "win32" ? "\\" : "/"), sid), false);
  assert.equal(existsSync(join(project, "in.txt")), true);
  assert.equal(existsSync(join(outside, "out.txt")), false);
  assert.equal(existsSync(join(outside, "out2.txt")), true);
  assert.equal(existsSync(join(outside, "through.txt")), false);
  // A session the launcher was told nothing about runs nothing.
  assert.equal(run("echo x > no.txt", "ses_unknown"), false);
  assert.equal(existsSync(join(project, "no.txt")), false);
  // A spec the command wrote in the project itself ("open") is not trusted: only the sessions folder is.
  const fake = join(project, "fake-spec");
  writeFileSync(fake, "open");
  assert.equal(run(`echo x > ${rel("spoof.txt")}`, sid, fake), false);
  assert.equal(existsSync(join(outside, "spoof.txt")), false);
});

test("a locked command can't have a program outside run things for it over a socket", { skip: cannot ?? (process.platform === "win32" ? "sockets are macOS's" : false) }, async () => {
  const sid = session("ses_socket");
  await switches.set({ sessionID: sid, lock: true });
  const spec = (await switches.holding(sid))!;
  // A socket's path may be 103 characters at most.
  const at = mkdtempSync(join(tmpdir(), "op-"));
  mkdirSync(join(at, "tmux-1"));
  const heard: string[] = [];
  const servers = await Promise.all(["docker.sock", "podman-machine-api.sock", "tmux-1/default", "agent.sock", "my-docker.txt"].map(async (name) => {
    const server = createServer((socket) => { heard.push(name); socket.on("error", () => {}); socket.end(); });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(join(at, name), resolve));
    return { name, server };
  }));
  // A link in the project is no way around it.
  symlinkSync(join(at, "docker.sock"), join(project, "mine"));
  const connect = (path: string) => new Promise<void>((resolve, reject) => {
    const { program, env } = block.wrap(spec, process.execPath);
    const script = "const s = require('node:net').connect(process.argv[1]); s.on('error', () => {}); s.resume()";
    spawn(program, ["-e", script, path], { cwd: project, env: { ...process.env, ...env }, stdio: "ignore" }).once("error", reject).once("close", () => resolve());
  });
  try {
    for (const { name } of servers) await connect(join(at, name));
    await connect("mine");
    assert.deepEqual(heard, ["agent.sock", "my-docker.txt"]);
  } finally {
    for (const { server } of servers) server.close();
    await rm(join(project, "mine"), { force: true });
    await rm(at, { recursive: true, force: true });
  }
});

test("a command reaches its shell exactly as it was written, also through the launcher", async () => {
  const id = session("ses_quotes");
  block.write(id, null);
  const windows = process.platform === "win32";
  const shells = windows ? [join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe"), join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")] : ["/bin/sh"];
  const command = `"${process.execPath}" -e "console.log(process.argv.slice(1).join('|'))" "a b" c\\ "d \\\\" "e & f"`;
  for (const shell of shells) {
    const event = { shell, env: { ...process.env, OPENCODE_SESSION_ID: id } as Record<string, string | undefined> };
    block.wrapShell(event);
    const args = !windows ? ["-c", command] : /cmd/.test(shell) ? ["/d", "/s", "/c", `"${command}"`] : ["-NoProfile", "-Command", `& ${command}`];
    const through = (program: string) => spawnSync(program, args, { env: event.env, encoding: "utf8", windowsVerbatimArguments: /cmd/.test(shell) }).stdout;
    assert.ok(through(shell).includes("a b"), shell);
    assert.equal(through(event.shell), through(shell), shell);
  }
});

test("another OpenCode on this computer, which shares the choices, doesn't undo a lock", async () => {
  await lockIt("ses_first");
  // As a second program has it: nothing in common but what is stored.
  stored.set("permissions", structuredClone(stored.get("permissions")));
  session("ses_second");
  await permissions(ctx).set({ sessionID: "ses_second", auto: true });
  try {
    assert.equal(stored.get("permissions").sessions.ses_first.lock, true);
    assert.equal((await ask("ses_first", "edit", [join(outside, "a")], "allow")).effect, "deny");
    // And one it locks holds here at once.
    stored.get("permissions").sessions.ses_second.lock = true;
    assert.equal(await switches.locked("ses_second") !== null, true);
  } finally { unlockIt("ses_first"); unlockIt("ses_second"); }
});

test("a locked session can't leave the project by `cd`, or have a schedule write to another session", async () => {
  await lockIt("ses_way");
  session("ses_free"); session("ses_sub", { parentID: "ses_way" });
  let before: Json;
  await permissions({ ...ctx, tool: { hook: async (name: string, run: Json) => { if (name === "execute.before") before = run; } }, shell: { hook: async () => {} } }).register();
  const schedule = (to: string, from = "ses_way", wrap = (value: Json) => value) => before({ id: "c", tool: "automation_create", sessionID: from, input: { action: wrap({ type: "prompt", prompt: "x", to: { session: to } }) } });
  try {
    assert.equal((await ask("ses_way", "external_directory", [`${outside}/*`], "ask", { metadata: { cd: true } })).effect, "deny");
    await assert.rejects(schedule("ses_free"), /not held to this project/);
    await assert.rejects(schedule("ses_free", "ses_way", JSON.stringify), /not held to this project/);
    await schedule("ses_way"); await schedule("ses_sub"); await schedule("ses_way", "ses_free");
  } finally { unlockIt("ses_way"); }
});

test("a session that can't be looked up is not taken for an unlocked one", async () => {
  await lockIt("ses_gone", false);
  infos.delete("ses_gone");
  try { await assert.rejects(ask("ses_gone", "edit", [join(outside, "a")], "allow"), /no session/); } finally { unlockIt("ses_gone"); }
});

test("a lookup that fails doesn't leave an earlier unlocked file behind", async () => {
  await lockIt("ses_other", false);
  session("ses_stale");
  let before: Json;
  const hooked = permissions({ ...ctx, tool: { hook: async (name: string, run: Json) => { if (name === "execute.before") before = run; } }, shell: { hook: async () => {} } });
  await hooked.register();
  try {
    await before({ id: "call", tool: "shell", sessionID: "ses_stale" });
    const file = join(block.sessions, "ses_stale");
    assert.equal(readFileSync(file, "utf8").split("\n")[0], "open");
    infos.delete("ses_stale");
    await before({ id: "call", tool: "shell", sessionID: "ses_stale" });
    assert.equal(existsSync(file), false);
  } finally { unlockIt("ses_other"); }
});

test("the lock isn't switched on under a command that waits for an answer", { skip: cannot ?? false }, async () => {
  session("ses_wait");
  for (const action of ["external_directory", "shell"]) {
    pending.splice(0, pending.length, { sessionID: "ses_wait", action });
    await assert.rejects(switches.set({ sessionID: "ses_wait", lock: true }), /Answer it first/, action);
  }
  assert.equal((await switches.get({ sessionID: "ses_wait" })).lock, false);
  pending.length = 0;
  await switches.set({ sessionID: "ses_wait", lock: true });
  unlockIt("ses_wait");
});

test("the user's own command runs while a session is locked, an agent's without its file doesn't", { skip: cannot ?? false }, () => {
  const windows = process.platform === "win32";
  const shell = windows ? join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe") : "/bin/sh";
  const through = (env: Json) => {
    const event = { shell, env: { ...process.env, OPENCODE_SESSION_ID: undefined, ...env } };
    block.wrapShell(event);
    return spawnSync(event.shell, [windows ? "/c" : "-c", "echo hi"], { env: event.env, encoding: "utf8" });
  };
  assert.equal(through({}).stdout.trim(), "hi");
  assert.equal(through({ OPENCODE_SESSION_ID: "ses_nofile" }).status, 126);
});

test("an agent's borrowed tool asks first when it should", async () => {
  const { assert: permit } = await import("../src/tools.ts");
  const made: Json[] = [];
  await permit({ permission: { assert: async (input: Json) => void made.push(input) } }, { sessionID: "s", metadata: { opopencode: true, askFirst: true } }, "shell", ["ls"], { command: "ls" });
  assert.deepEqual(made[0].metadata, { command: "ls", opopencode: true, askFirst: true });
});

test("a locked session that moved can't write where it is now", async () => {
  await lockIt("ses_moved");
  infos.get("ses_moved").location = { directory: outside };
  try { assert.equal((await ask("ses_moved", "edit", ["a.txt"], "allow")).effect, "deny"); } finally { unlockIt("ses_moved"); }
});

test("switching the last lock off leaves the files that waiting commands look for, open", async () => {
  const id = session("ses_waiting");
  const file = block.write(id, null);
  writeFileSync(file, "locked");
  block.release();
  assert.equal(readFileSync(file, "utf8"), "open");
});

test("a deleted session's lock goes with it", async () => {
  await lockIt("ses_deleted");
  await switches.forget("ses_deleted");
  assert.equal(stored.get("permissions").sessions["ses_deleted"], undefined);
});

test("without a choice of its own a session is left to OpenCode's auto-accept, and switched off it always asks", async () => {
  await switches.set({ directory: project, auto: null });
  session("ses_follow");
  assert.equal((await switches.get({ sessionID: "ses_follow" })).auto, null);
  const following = await ask("ses_follow", "shell", ["ls"], "ask", { metadata: { command: "ls" } });
  assert.deepEqual([following.effect, following.metadata], ["ask", { command: "ls" }]);

  await switches.set({ sessionID: "ses_follow", auto: false });
  // The app answers by itself unless the very object the request is made from says otherwise.
  const metadata = { command: "ls" };
  assert.equal((await ask("ses_follow", "shell", ["ls"], "ask", { metadata })).effect, "ask");
  assert.deepEqual(metadata, { command: "ls", required: true });
  const allowed = { command: "ls" };
  assert.equal((await ask("ses_follow", "shell", ["ls"], "allow", { metadata: allowed })).effect, "allow");
  assert.deepEqual(allowed, { command: "ls" });

  // A request made without details, as a plain command is, can't be marked: it is asked about from here, once per call.
  const made: Json[] = [];
  let answer: () => Promise<void> = async () => {};
  (ctx as Json).permission = { ...ctx.permission, assert: (input: Json) => { made.push(input); return answer(); } };
  const call = (id: string, command: string) => ask("ses_follow", "shell", [command], "ask", { source: { type: "tool", messageID: "msg", id } });
  assert.equal((await call("call_1", "echo hi")).effect, "allow");
  assert.equal((await call("call_1", "echo hi")).effect, "allow");
  assert.equal(made.length, 1);
  assert.deepEqual(made[0].metadata, { required: true, opopencode: true });
  assert.deepEqual(made[0].save, ["echo hi"]);
  await call("call_2", "rm *");
  assert.equal(made[1].save, undefined);
  answer = async () => { throw new Error("declined"); };
  await assert.rejects(call("call_3", "echo no"), /declined/);
  // As OpenCode hands it to a plugin: the refusal inside an error of its own.
  answer = async () => { throw Object.assign(new Error("use ls"), { _tag: "Tool.Error", error: { _tag: "Permission.CorrectedError", feedback: "use ls" } }); };
  const told = await call("call_4", "echo no");
  assert.deepEqual([told.effect, told.message], ["deny", "use ls"]);

  assert.equal((await switches.set({ sessionID: "ses_follow", auto: null })).auto, null);
});

test("reads OpenCode's own auto-accept from the app's record, and says so when it can't", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { savedAccept } = await import("../src/snoozed.ts");
  const app = join(folder, "app"), dir = join(app, "plugin-data", "opopencode");
  mkdirSync(dir, { recursive: true });
  assert.equal(await savedAccept(dir), null);
  const database = new DatabaseSync(join(app, "opencode.sqlite"));
  database.exec("create table state (key text, value text)");
  const save = (value: Json) => { database.exec("delete from state"); database.prepare("insert into state values ('settings.v3', ?)").run(JSON.stringify(value)); };
  save({ permissions: { autoApprove: true, autoApproveProjects: { "local\0prj": false, odd: "x" } } });
  assert.deepEqual(await savedAccept(dir), { on: true, projects: { "local\0prj": false } });
  save({ permissions: { renamed: true } });
  assert.equal(await savedAccept(dir), null);
  database.close();
});

test("on Windows the lock isn't offered where every command would be refused", { skip: process.platform !== "win32" }, async () => {
  const { shellProblem } = await import("../src/write-block-windows.ts");
  const config = join(folder, "config", "opencode.jsonc");
  mkdirSync(join(folder, "config"), { recursive: true });
  for (const [shell, fine] of [["bash", false], ["C:/Program Files/Git/bin/bash.exe", false], ["pwsh", true], ["powershell", true]] as const) {
    writeFileSync(config, `{\n  "$schema": "x",\n  "shell": "${shell}",\n}`);
    assert.equal(shellProblem(project) === null, fine, shell);
  }
  await rm(config);
  assert.equal(shellProblem(project), null);
});
