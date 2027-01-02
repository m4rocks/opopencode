import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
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
const risk = (command: string) => (command.startsWith("rm -rf") ? "Deletes." : undefined);
const ask = async (sessionID: string, action: string, resources: string[], effect = "ask", more: Json = {}) => {
  const event: Json = { sessionID, action, resources, effect, ...more };
  await switches.evaluate(event, risk);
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
  assert.equal((await ask("ses_off", "shell", ["rm -rf x"])).message, "Deletes.");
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
    // An MCP server's tool is not held, so it stays the user's call, also with auto-accept on...
    assert.equal((await ask("ses_lock", "server_write", ["*"], "allow")).effect, "ask");
    assert.equal((await ask("ses_lock", "server_write", ["*"])).effect, "ask");
    // ...but what the agent's rules already denied is not softened to an ask by the lock.
    assert.equal((await ask("ses_lock", "server_write", ["*"], "deny")).effect, "deny");
    assert.equal((await ask("ses_lock", "read", [join(outside, "a")], "allow")).effect, "allow");
  } finally { unlockIt("ses_lock"); }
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
    cwd: project, instructions: "", load: async () => undefined, save: async () => {}, permit: async () => {},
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
