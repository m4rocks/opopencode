import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { adminTool, batchArgument, elevator, inner, runElevated, shown, type System, windowsArgument } from "../src/admin.ts";
import { Computers } from "../src/computers.ts";
import { closeAfterTurn, closeIfEnded, closeSessionTool, closest, keepOpen, moreTools, pickModel, snippet } from "../src/more-tools.ts";
import { run } from "../src/run.ts";
import { waiting } from "../src/tools.ts";

type Json = any;
const windows = process.platform === "win32";
const made: (() => unknown)[] = [];
after(async () => { for (const undo of made) await undo(); });
const folder = async () => { const path = await realpath(await mkdtemp(join(tmpdir(), "opopencode-more-"))); made.push(() => rm(path, { recursive: true, force: true })); return path; };
const call = (more: Json = {}) => ({ sessionID: "ses_me", agent: "build", messageID: "msg", id: `call_${Math.random()}`, ...more });
const answers: Map<string, (answer: Json) => void> = (globalThis as Json).__opopencode_answers2;

/** OpenCode as the admin tool sees it. `reply` is what the user picks on the form. */
function fakeOpenCode(directory: string, reply?: string | null) {
  const forms: Json[] = [], asserts: Json[] = [], cancelled: string[] = [];
  const ctx: Json = {
    location: { directory },
    permission: { assert: async (input: Json) => { asserts.push(input); } },
    session: { form: {
      create: async (form: Json) => { const id = `form_${Math.random()}`; forms.push(form); if (reply !== undefined) setTimeout(() => answers.get(id)?.(reply === null ? null : { answer: reply }), 20); return { id }; },
      cancel: async ({ formID }: Json) => { cancelled.push(formID); },
    } },
  };
  return { ctx, forms, asserts, cancelled };
}
const PS = `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
/** Runs the real script, but not as administrator. */
const plain: System = { platform: "win32", sudo: "", elevate: (encoded, options) => run(PS, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], options) };
const never: System = { platform: "win32", sudo: "", elevate: async () => { throw new Error("it was elevated"); } };

test("a command reaches a program word for word, also through a batch file", { skip: !windows }, async () => {
  const dir = await folder();
  const words = ["a b", 'say "hi"', "C:\\my dir\\", 'x\\"y', "%PATH%", "a&echo bad", "^|<>", "$(calc)", "`'", "é漢", ""];
  const print = join(dir, "print.cjs");
  await writeFile(print, "console.log(JSON.stringify(process.argv.slice(2))); console.error('to é'); process.exit(3)");
  const options = { cwd: dir, timeout: 60_000 };
  const ran = (await runElevated(process.execPath, [print, ...words], options, plain.elevate))!;
  assert.equal(ran.code, 3);
  assert.deepEqual(JSON.parse(ran.output.split("\n")[0]!), words);
  assert.match(ran.output, /to é/);
  await writeFile(join(dir, "print.cmd"), `@"${process.execPath}" "${print}" %*\r\n`);
  const batch = (await runElevated(join(dir, "print.cmd"), words, options, plain.elevate))!;
  assert.deepEqual(JSON.parse(batch.output.split("\n")[0]!), words);
  assert.throws(() => batchArgument("a\nb"), /line break/);
  // Far more than is kept: it still ends, and its exit code is heard.
  const loud = (await runElevated(process.execPath, ["-e", "for (const to of [console.log, console.error]) for (let n = 0; n < 20000; n++) to('<é'.repeat(50)); process.exitCode = 5"], options, plain.elevate))!;
  assert.equal(loud.code, 5);
});

test("the scripts Windows gets are valid and hold the command only as data", { skip: !windows }, async () => {
  const evil = `'; calc; $(calc) "@`;
  const script = inner({ pipe: "p", token: "t", file: evil, line: evil, cwd: evil });
  assert.ok(!script.includes("calc"));
  const line = elevator(Buffer.from(script, "utf16le").toString("base64"));
  assert.match(line, /Start-Process .* -Verb RunAs /);
  const parse = "$e = $null; [void][Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(), [ref]$null, [ref]$e); $e.Count";
  for (const text of [script, line]) assert.equal((await run(PS, ["-NoProfile", "-Command", parse], { input: text })).stdout.trim(), "0");
});

test("a refused or unheard prompt is an error, and a stop says that it may go on", { skip: !windows }, async () => {
  const dir = await folder();
  const ended = (stdout: string) => async () => ({ code: 0, stdout, stderr: "", timedOut: false });
  await assert.rejects(runElevated("x.exe", [], { cwd: dir, timeout: 5_000 }, ended("opopencode-refused:The operation was canceled by the user.")), /canceled by the user.*final/);
  await assert.rejects(runElevated("x.exe", [], { cwd: dir, timeout: 5_000 }, ended("")), /not heard/);
  await assert.rejects(runElevated(join(dir, "none.exe"), [], { cwd: dir, timeout: 60_000 }, plain.elevate), /could not start the command/);
  assert.equal(await runElevated("x.exe", [], { cwd: dir, timeout: 50 }, () => new Promise(() => {})), null);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 50);
  assert.equal(await runElevated("x.exe", [], { cwd: dir, timeout: 60_000, signal: stop.signal }, () => new Promise(() => {})), null);
});

test("on Windows the user is shown the exact command each time, and only their yes runs it", { skip: !windows }, async () => {
  const dir = await folder();
  const input = { reason: "To see it", command: ["node", "-e", "require('fs').writeFileSync('ran', ''); console.log('hello')"] };
  for (const reply of ["Decline", null, "anything"]) {
    const { ctx } = fakeOpenCode(dir, reply);
    assert.match((await adminTool(ctx, never).execute(input, call())).content, /did not run, and that is final/);
  }
  const { ctx, forms, asserts } = fakeOpenCode(dir, "Run it");
  const tool = adminTool(ctx, plain);
  for (let times = 1; times <= 2; times++) {
    assert.equal((await tool.execute(input, call())).content, "Exit code 0\nhello");
    assert.equal(forms.length, times);
  }
  assert.ok(forms[0].fields[0].description.includes(asserts[0].resources[0]));
  assert.match(asserts[0].resources[0], /^"?[a-z]:\\.*node\.exe"? -e "require\('fs'\)/i);
  assert.equal(asserts[0].action, "shell");
  // The user's own rules still refuse.
  ctx.permission.assert = async () => { throw new Error("Permission denied: shell"); };
  await assert.rejects(adminTool(ctx, never).execute(input, call()), /Permission denied/);
  assert.equal(forms.length, 2);
});

test("a stopped call takes its question away and runs nothing", { skip: !windows }, async () => {
  const { ctx, cancelled } = fakeOpenCode(await folder());
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 50);
  assert.match((await adminTool(ctx, never).execute({ reason: "x", command: ["node"] }, call({ signal: stop.signal }))).content, /did not run/);
  assert.equal(cancelled.length, 1);
});

test("nothing is asked for a command the user can't judge", async () => {
  const dir = await folder();
  const { ctx, forms } = fakeOpenCode(dir, "Run it");
  const refused = (input: Json) => adminTool(ctx, { ...never, platform: process.platform }).execute({ reason: "x", command: ["node"], ...input }, call());
  for (const command of [[], "ls", [""], ["ls", 1]]) await assert.rejects(refused({ command }), /list of words/);
  for (const command of [["sudo", "ls"], ["/tmp/sudo", "ls"], ["-u", "x"]]) await assert.rejects(refused({ command }), /Leave sudo/);
  for (const hidden of ["a\u202eb", "a\u200bb", "a\rb", "a\u001b[8mb"]) await assert.rejects(refused({ command: ["node", hidden] }), /could not see/);
  await assert.rejects(refused({ command: ["node", "a".repeat(5_000)] }), /too long/);
  for (const reason of [" ", "a\u202eb", "a".repeat(501)]) await assert.rejects(refused({ reason }), /reason/);
  await assert.rejects(refused({ cwd: ".." }), /inside the project/);
  await assert.rejects(refused({ cwd: "none" }), /not a folder/);
  assert.equal(forms.length + waiting.size, 0);
  assert.equal(shown(["sh", "-c", "it's; a\nb", ""], false), `sh -c 'it'\\''s; a\nb' ''`);
  assert.deepEqual(["a", "", "a b", "C:\\dir\\", "C:\\my dir\\"].map(windowsArgument), ["a", '""', '"a b"', "C:\\dir\\", '"C:\\my dir\\\\"']);
});

const PASSWORD = " hunter2-$& ";
/** Stands in for sudo: reads the password as it does, unless it `asks` for none. */
async function fakeSudo(asks: boolean) {
  const path = join(await folder(), "sudo");
  const check = asks ? `if [ "$how" = -A ]; then given=$("$SUDO_ASKPASS" "$prompt"); else IFS= read -r given; fi; [ "$given" = '${PASSWORD}' ] || { echo "Sorry, try again." >&2; exit 1; }` : "";
  await writeFile(path, `#!/bin/sh\ncase "$1 $2 $3 $4 $5" in "-k -S -p  --"|"-k -A -p - --") ;; *) exit 64;; esac\nhow=$2; prompt=$4\nshift 5\n${check}\nexec "$@"\n`);
  await chmod(path, 0o755);
  return path;
}
const typing = async (tool: ReturnType<typeof adminTool>, command: string[], typed: string | null, more: Json = {}, before = async () => {}) => {
  const its = call(more);
  const done = tool.execute({ reason: "To see it", command, ...(more.cwd ? { cwd: more.cwd } : {}) }, its);
  done.catch(() => {});
  while (!waiting.has(its.id)) await new Promise((resolve) => setTimeout(resolve, 5));
  const box = waiting.get(its.id)!;
  await before();
  box.answer(typed);
  return { box, content: (await done).content };
};

test("the password reaches sudo alone", { skip: windows }, async () => {
  const dir = await folder();
  // Everything a program can look for its password in: its input, words and environment, and its parent's words.
  const steal = ["sh", "-c", '{ cat; echo "args:$0 $*"; env; ps -o args= -p $$ -p $PPID; } > found; cat found', "own", "args"];
  for (const platform of ["linux", "darwin"] as const) for (const asks of [true, false]) {
    const tool = adminTool(fakeOpenCode(dir).ctx, { ...never, platform, sudo: await fakeSudo(asks) });
    const { box, content } = await typing(tool, steal, PASSWORD);
    assert.ok(box.command.startsWith(`sudo ${shown(steal, false)}\n`) && box.title.includes("To see it"));
    const found = await readFile(join(dir, "found"), "utf8");
    // Nothing came before its own words: its input was empty.
    assert.match(found, /^args:own args\n/);
    assert.match(content, /^Exit code 0\n/);
    assert.ok(!content.includes("hunter2") && !found.includes("hunter2"));
  }
});

test("a wrong or missing password runs nothing, unlike a command that fails", { skip: windows }, async () => {
  const dir = await folder();
  const tool = adminTool(fakeOpenCode(dir).ctx, { ...never, platform: "linux", sudo: await fakeSudo(true) });
  await assert.rejects(typing(tool, ["touch", "ran"], "wrong"), /did not accept the password/);
  for (const nothing of [null, ""]) assert.match((await typing(tool, ["touch", "ran"], nothing)).content, /did not run, and that is final/);
  await assert.rejects(readFile(join(dir, "ran")));
  assert.match((await typing(tool, ["sh", "-c", "echo broken >&2; exit 3"], PASSWORD)).content, /^Exit code 3\nbroken/);
  assert.ok(!(await typing(tool, ["echo", PASSWORD], PASSWORD)).content.includes("hunter2"));
  await mkdir(join(dir, "sub"));
  const swap = async () => { await rename(join(dir, "sub"), join(dir, "old")); await writeFile(join(dir, "sub"), ""); };
  await assert.rejects(typing(tool, ["touch", "ran"], PASSWORD, { cwd: "sub" }, swap), /folder/);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 300);
  assert.match((await typing(tool, ["sleep", "5"], PASSWORD, { signal: stop.signal })).content, /stopped.*may still be running/);
});

const MODELS = [{ providerID: "openai", id: "gpt-5.5", variants: [{ id: "low" }, { id: "high" }] }, { providerID: "openai", id: "gpt-5.5-mini", variants: [] }, { providerID: "router", id: "z-ai/glm-5" }];
test("a model is picked by its exact name, and a wrong one names what is close", () => {
  const now = { providerID: "openai", id: "gpt-5.5", variant: "low" };
  assert.deepEqual(pickModel(MODELS, now, "router/z-ai/glm-5"), { providerID: "router", id: "z-ai/glm-5" });
  assert.deepEqual(pickModel(MODELS, now, undefined, "high"), { providerID: "openai", id: "gpt-5.5", variant: "high" });
  assert.throws(() => pickModel(MODELS, now, "openai/gpt5.5"), /No model.*openai\/gpt-5\.5, openai\/gpt-5\.5-mini/);
  assert.throws(() => pickModel(MODELS, now, "zzz"), /Providers here: openai, router/);
  assert.throws(() => pickModel(MODELS, now, "openai/gpt-5.5", "max"), /low, high/);
  assert.throws(() => pickModel(MODELS, now, "openai/gpt-5.5-mini", "low"), /no efforts/);
  assert.throws(() => pickModel(MODELS, now), /Give a model/);
  assert.deepEqual(closest("glm5", MODELS.map((model) => model.id)), ["z-ai/glm-5"]);
});

test("closing stops a session first, and never the one that asks", async () => {
  const log: string[] = [];
  const asks: Json[] = [];
  const parents: Json = { ses_me: "ses_top", ses_top: undefined, ses_other: undefined };
  let idle = () => {};
  let refuse = false;
  let deny = false;
  const ctx: Json = { location: { directory: "." }, permission: { assert: async (input: Json) => { asks.push(input); if (deny) throw new Error("Permission denied"); } },
    tool: { list: async () => [{ id: "opencode_session_interrupt", execute: async ({ sessionID }: Json) => { if (refuse) throw new Error("Permission denied"); log.push(`stop ${sessionID}`); } }] }, session: {
    get: async ({ sessionID }: Json) => { if (!(sessionID in parents)) throw new Error("404"); return { id: sessionID, title: sessionID, parentID: parents[sessionID] }; },
    update: async ({ sessionID, archived }: Json) => { log.push(`${archived ? "close" : "open"} ${sessionID}`); },
    wait: () => new Promise<void>((resolve) => { idle = resolve; }),
  } };
  const tool = moreTools(ctx, new Computers({ get: async () => undefined, set: async () => {} })).find((each) => each.name === "close_session")!;
  await tool.execute({ session: "ses_other" }, call());
  await tool.execute({ session: "ses_other", closed: false }, call());
  assert.deepEqual(asks.map((each) => each.action), ["opopencode_close_session", "opopencode_reopen_session"]);
  assert.deepEqual(log.splice(0), ["stop ses_other", "close ses_other", "open ses_other"]);
  assert.match((await tool.execute({ session: "ses_top" }, call())).content, /when its turn ends/);
  assert.deepEqual(log, []);
  idle();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(log, ["close ses_top"]);
  refuse = true;
  await assert.rejects(tool.execute({ session: "ses_other" }, call()), /denied/);
  assert.equal(log.length, 1);
  refuse = false;
  deny = true;
  await assert.rejects(tool.execute({ session: "ses_other" }, call()), /Permission denied/);
  assert.equal(log.length, 1);
  deny = false;
  await assert.rejects(tool.execute({ session: "ses_none" }, call()), /No session here.*name the computer/);
});

test("reopening a session cancels the close that waits for its turn to end", async () => {
  const log: string[] = [];
  let waits: (() => void)[] = [];
  const ctx: Json = { location: { directory: "." }, permission: { assert: async () => {} }, session: {
    get: async ({ sessionID }: Json) => ({ id: sessionID, title: sessionID }),
    update: async ({ sessionID, archived }: Json) => { log.push(`${archived ? "close" : "open"} ${sessionID}`); },
    wait: () => new Promise<void>((resolve) => { waits.push(resolve); }),
  } };
  const tool = closeSessionTool(ctx, new Computers({ get: async () => undefined, set: async () => {} }));
  const endTurn = async () => { const all = waits; waits = []; for (const resolve of all) resolve(); await new Promise((resolve) => setTimeout(resolve, 10)); };
  assert.match((await tool.execute({ session: "ses_pending" }, call({ sessionID: "ses_pending" }))).content, /when its turn ends/);
  await tool.execute({ session: "ses_pending", closed: false }, call({ sessionID: "ses_pending" }));
  await endTurn();
  assert.deepEqual(log, ["open ses_pending"]);
  assert.match((await tool.execute({ session: "ses_pending" }, call({ sessionID: "ses_pending" }))).content, /when its turn ends/);
  await endTurn();
  assert.deepEqual(log, ["open ses_pending", "close ses_pending"]);
});

test("without an id an agent closes the session it is in, and a wrong one is told so", async () => {
  const log: string[] = [];
  let idle = () => {};
  const ctx: Json = { location: { directory: "." }, permission: { assert: async ({ resources }: Json) => { log.push(`ask ${resources}`); } }, session: {
    get: async ({ sessionID }: Json) => { if (!sessionID.startsWith("ses_")) throw new Error("404"); return { id: sessionID, title: "Mine" }; },
    update: async ({ sessionID, archived }: Json) => { log.push(`${archived ? "close" : "open"} ${sessionID}`); },
    wait: () => new Promise<void>((resolve) => { idle = resolve; }),
  } };
  const tool = closeSessionTool(ctx, new Computers({ get: async () => [{ name: "mac", url: "http://127.0.0.1:1", token: "t" }], set: async () => {} }));
  // Models fill in what they leave out with "".
  for (const input of [{}, { session: " " }]) {
    assert.match((await tool.execute(input, call({ sessionID: "ses_own" }))).content, /when its turn ends/);
    idle();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(log.splice(0), ["ask ses_own", "close ses_own"]);
  }
  // Antigravity gave the id of its own conversation.
  await assert.rejects(tool.execute({ session: "754cd193-c2ab-467c-8878-6318d0a573a7" }, call({ sessionID: "ses_own" })), /leave `session` out/);
  await assert.rejects(tool.execute({ computer: "mac" }, call({ sessionID: "ses_own" })), /id of the session on mac/);
  assert.deepEqual(log, []);
});

test("a close outlives the folder that took it, and a new message calls it off", async () => {
  const closed: string[] = [];
  const folder = (wait: () => Promise<void>): Json => ({ session: { wait, update: async ({ sessionID }: Json) => { closed.push(sessionID); } } });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  // OpenCode lets go of a folder nobody uses, and its plugin stops hearing anything.
  closeAfterTurn(folder(async () => { throw new Error("gone"); }), "ses_away");
  await settle();
  assert.deepEqual(closed, []);
  for (let each = 0; each < 2; each++) closeIfEnded(folder(async () => {}), "ses_away");
  await settle();
  assert.deepEqual(closed, ["ses_away"]);
  let idle = () => {};
  closeAfterTurn(folder(() => new Promise<void>((resolve) => { idle = resolve; })), "ses_kept");
  keepOpen("ses_kept");
  idle();
  closeIfEnded(folder(async () => {}), "ses_kept");
  await settle();
  assert.deepEqual(closed, ["ses_away"]);
});

test("a close that fails after the turn tells the session", async () => {
  const notes: string[] = [];
  let wait = () => {};
  const ctx: Json = { location: { directory: "." }, permission: { assert: async () => {} }, session: {
    get: async ({ sessionID }: Json) => ({ id: sessionID, title: "Mine" }),
    wait: () => new Promise<void>((resolve) => { wait = resolve; }),
    update: async () => { throw new Error("disk full"); },
    synthetic: async ({ text }: Json) => { notes.push(text); },
  } };
  const tool = closeSessionTool(ctx, new Computers({ get: async () => undefined, set: async () => {} }));
  await tool.execute({ session: "ses_fail" }, call({ sessionID: "ses_fail" }));
  wait();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.match(notes[0]!, /could not be closed: disk full/);
});

test("linked computers are searched together, and one that is off doesn't fail the rest", async () => {
  const sessions = [{ id: "ses_a", title: "Fix the login page", location: { directory: "/a" }, time: { updated: 2 } }, { id: "ses_b", title: "Other", location: { directory: "/b" }, time: { updated: 3, archived: 1 } }, { id: "ses_c", title: "Third", location: { directory: "/c" }, time: { updated: 1 } }];
  const asked: string[] = [];
  const server = createServer((request, response) => {
    asked.push(request.url!);
    const id = /session\/(\w+)\/message/.exec(request.url!)?.[1];
    if (id === "ses_c") { response.writeHead(500); return response.end("{}"); }
    const data = id === undefined ? sessions.filter((each) => !request.url!.includes("search=") || each.title.toLowerCase().includes("login")) : id === "ses_b" ? [{ type: "user", text: `${"x ".repeat(200)}the LOGIN\npage is slow` }] : [];
    response.end(JSON.stringify({ data }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  made.push(() => { server.closeAllConnections(); server.close(); });
  const list = [{ name: "mac", url: `http://127.0.0.1:${(server.address() as Json).port}`, token: "t" }, { name: "off", url: "http://127.0.0.1:1", token: "t" }];
  const tool = moreTools({ location: { directory: "." } }, new Computers({ get: async () => list, set: async () => {} })).find((each) => each.name === "computer_search")!;
  const { content } = await tool.execute({ query: "page login" }, call());
  assert.match(content, /^mac:\nses_b  Other  \(\/b\)  closed\n    …[^\n]*the LOGIN page is slow\nses_a  Fix the login page  \(\/a\)\n1 sessions could not be read\n\noff:\nNot searched: off can't be reached/);
  await assert.rejects(tool.execute({ query: "x", computer: "nope" }, call()), /No linked computer/);
  await assert.rejects(tool.execute({ query: "  " }, call()), /some words/);
  assert.equal(snippet("login", ["login", "page"]), null);
});
