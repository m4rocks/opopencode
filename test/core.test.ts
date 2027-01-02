import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import test from "node:test";

import { queue } from "../src/shared.ts";

import { Turn, unseen } from "../src/acp.ts";
import { answerOf, callID, formOf, permissionsOf, plainHistory } from "../src/cards.ts";
import { distill } from "../src/distill.ts";
import { aheadOf, limits, resetOf, type Window } from "../src/limits.ts";

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const agent = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const seen = (...texts: string[]) => ({ count: texts.length, hash: createHash("sha256").update(JSON.stringify(texts)).digest("hex") });

test("the agent is told only what it hasn't heard", () => {
  const history = [user("one"), agent("1"), user("two")];
  assert.deepEqual(unseen(history, seen("one")), { before: "", parts: user("two").content });
  assert.deepEqual(unseen(history, seen())!.before, "user: one\n\nassistant: 1");
  const other = unseen([user("one"), agent("1"), user("two"), agent("from another model"), user("three")], seen("one"))!;
  assert.match(other.before, /two[\s\S]*from another model/);
  assert.deepEqual(other.parts, user("three").content);
});

test("messages OpenCode joined into one are still told apart", () => {
  const joined = [{ role: "user", content: [...user("one").content, ...user("two").content] }];
  assert.deepEqual(unseen(joined, seen("one")), { before: "", parts: user("two").content });
});

test("a rewound chat is a new conversation for the agent", () => {
  assert.equal(unseen([user("one")], seen("one", "two")), null);
  assert.equal(unseen([user("changed"), user("two")], seen("one")), null);
});

test("a tool's result is shown once, and an unfinished one is closed", () => {
  const parts: any[] = [];
  const turn = new Turn((part) => parts.push(part));
  turn.update({ sessionUpdate: "tool_call", toolCallId: "a", kind: "execute", rawInput: { CommandLine: "ls" }, status: "in_progress" });
  turn.update({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed" });
  turn.update({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed" });
  turn.update({ sessionUpdate: "tool_call", toolCallId: "b", kind: "execute", rawInput: { CommandLine: "pwd" }, status: "in_progress" });
  turn.end("end_turn", {});
  assert.deepEqual(parts.map((part) => [part.type, part.toolCallId, part.isError]), [["tool-call", "op_a", undefined], ["tool-result", "op_a", false], ["tool-call", "op_b", undefined], ["tool-result", "op_b", true], ["finish", undefined, undefined]]);
});

test("files outside the project ask as external", () => {
  const cwd = process.cwd();
  const actions = (call: any) => permissionsOf(call, cwd).map((each) => each.action);
  assert.deepEqual(actions({ kind: "edit", rawInput: { Path: "a.txt", Content: "x" } }), ["edit"]);
  assert.deepEqual(actions({ kind: "edit", rawInput: { Path: "../a.txt", Content: "x" } }), ["external_directory", "edit"]);
  assert.deepEqual(actions({ name: "multi_replace_file_content", kind: "edit", rawInput: { TargetFile: "../.ssh/config" } }), ["external_directory", "edit"]);
  assert.deepEqual(actions({ kind: "delete", locations: [{ path: "a.txt" }] }), ["edit"]);
  assert.deepEqual(actions({ kind: "execute", rawInput: { CommandLine: "ls", Cwd: ".." } }), ["external_directory", "shell"]);
  assert.deepEqual(permissionsOf({ kind: "execute", rawInput: { CommandLine: "rm -rf x" } }, cwd)[0]!.resources, ["rm -rf x"]);
  assert.deepEqual(permissionsOf({ kind: "execute", rawInput: { CommandLine: "git status && rm -rf ../x" } }, cwd)[0]!.resources, ["git status && rm -rf ../x", "git status", "rm -rf ../x"]);
});

test("a path the agent names in args is asked about like any other", () => {
  assert.deepEqual(permissionsOf({ kind: "read", args: { path: resolve("/elsewhere/x") } }, resolve("/work")).map((each) => each.action), ["external_directory", "read"]);
  assert.deepEqual(permissionsOf({ kind: "execute", args: { command: "ls", cwd: resolve("/elsewhere") } }, resolve("/work")).map((each) => each.action), ["external_directory", "shell"]);
});

test("a typed answer goes to the question's other field", () => {
  const params = { requestedSchema: { properties: { q1: { type: "string", title: "Pick", oneOf: [{ const: "1", title: "Red" }] }, q1_other: { type: "string" } } } };
  assert.equal(formOf(params).length, 1);
  assert.deepEqual(answerOf(params, { q1: "1" }), { q1: "1" });
  assert.deepEqual(answerOf(params, { q1: "green" }), { q1_other: "green" });
});

test("only the agent's own calls become text for other models", () => {
  const messages: any[] = [{ role: "assistant", content: [{ type: "tool-call", id: callID("x"), name: "edit", input: {}, providerExecuted: true }, { type: "tool-call", id: "y", name: "search", input: {}, providerExecuted: true }] }];
  plainHistory(messages);
  assert.deepEqual(messages[0].content.map((part: any) => part.type), ["text", "tool-call"]);
});

test("pace, resets and check output", () => {
  const now = Date.now();
  assert.equal(aheadOf(75, now + 150 * 60_000, 300, now), 25);
  assert.equal(resetOf({ id: "c", name: "C", windows: [{ label: "w", used: 100, resetsAt: now + 5, minutes: 1, ahead: 0 }, { label: "x", used: 20, resetsAt: now + 99, minutes: 1, ahead: 0 }] }, now), now + 5);
  const out = distill([...Array(200).fill("ok"), "Error: boom", ...Array(200).fill("ok")].join("\n"));
  assert.match(out, /Error: boom/);
  assert.ok(out.split("\n").length < 40);
});

test("only the plans of the providers that are on are asked about", async () => {
  const asked: string[] = [];
  const reader = (id: string): [string, string, () => Promise<Window[]>] => [id, id, async () => { asked.push(id); return [{ label: "Week", used: 10, resetsAt: null, minutes: null, ahead: null }]; }];
  const readers = ["claude", "codex", "antigravity", "vibe"].map(reader);
  assert.deepEqual((await limits(["opencode", "google-antigravity"], true, readers)).map((each) => each.id), ["antigravity"]);
  assert.deepEqual(asked, ["antigravity"]);
  // Turned on later, it is asked; the one just read isn't asked again.
  assert.deepEqual((await limits(["google-antigravity", "openai"], false, readers)).map((each) => each.id), ["codex", "antigravity"]);
  assert.deepEqual(asked, ["antigravity", "codex"]);
  // A reading kept through an update goes by the new name.
  assert.deepEqual((await limits(["openai"], false, readers.map(([id, , read]: any) => [id, "New name", read]) as any)).map((each) => each.name), ["New name"]);
  assert.deepEqual(asked, ["antigravity", "codex"]);
});

test("every call the window and other computers make is one the plugin answers", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const files = (folder: string) => readdirSync(new URL(`../${folder}/`, import.meta.url)).filter((name) => /\.(ts|js)$/.test(name) && name !== "github.page.js").map((name) => readFileSync(new URL(`../${folder}/${name}`, import.meta.url), "utf8"));
  const asked = new Set([...files("gui"), ...files("src")].flatMap((text) => [...text.matchAll(/\b(?:call|callHome|far|plugin|pluginFn)\((?:computer, |await [^"]*?, )?"([a-z]+(?:\.[A-Za-z]+)?)"/g)].map((match) => match[1]!)));
  const { Rpc } = await import("../src/index.ts");
  assert.ok(asked.has("move.send") && asked.has("move.receive"));
  assert.deepEqual([...asked].filter((name) => !(name in Rpc.methods)), []);
});

test("the plugin's seldom used tools are in Code Mode, and nothing else is", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { default: plugin } = await import("../src/index.ts");
  const directory = mkdtempSync(join(tmpdir(), "opopencode-tools-"));
  const stored = new Map<string, unknown>();
  const added: any[] = [];
  const spaces: string[] = [];
  const generic = { add: () => {}, namespace: ({ name, description }: any) => { assert.ok(description, name); spaces.push(name); }, update: () => {}, method: { update: () => {} } };
  const hooked = async () => {};
  const ctx: any = {
    location: { directory },
    storage: { get: async (key: string) => stored.get(key), set: async (key: string, value: unknown) => { stored.set(key, value); } },
    integration: { transform: async (work: (editor: any) => void) => work(generic), connect: { external: async () => {} }, connection: { active: async () => undefined, status: async () => {} } },
    provider: { transform: async (work: (editor: any) => void) => work(generic), reload: async () => {} },
    model: { transform: async () => {}, reload: async () => {} },
    agent: { list: async () => [] },
    event: { subscribe: async function* () {} },
    skill: { list: async () => [] },
    session: { hook: hooked, list: async () => ({ data: [] }), get: async () => null },
    permission: { hook: hooked, list: async () => [] },
    tool: { hook: hooked, transform: async (work: (editor: any) => void) => work({ ...generic, add: (tool: any) => added.push(tool) }), list: async () => [] },
    shell: { hook: hooked },
    command: { transform: async (work: (editor: any) => void) => work(generic), list: async () => [] },
    aisdk: { hook: hooked },
    rpc: { register: async () => ({ events: { emit: async () => {} } }) },
  };
  const moved = (globalThis as any).__opopencode_moved;
  (globalThis as any).__opopencode_moved = Promise.resolve();
  let stop: (() => void) | undefined;
  try {
    stop = await plugin.setup(ctx);
    const names = (codemode: boolean) => added.filter((each) => each.options.codemode === codemode).map((each) => [each.options.namespace, each.name].filter(Boolean).join(".")).sort();
    assert.deepEqual(names(true).filter((name) => !name.startsWith("lsp.")), ["computers.list", "computers.move", "computers.read", "computers.search", "computers.send", "limits.used", "session.close", "session.set_model"]);
    assert.deepEqual(names(false), ["ask_user_async", "run_with_secret", "todowrite"]);
    assert.ok(added.every((each) => !each.options.codemode || spaces.includes(each.options.namespace)));
  } finally {
    stop?.();
    if (moved === undefined) delete (globalThis as any).__opopencode_moved;
    else (globalThis as any).__opopencode_moved = moved;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a risky command is told from one that only looks like it", async () => {
  const { riskOf } = await import("../src/index.ts");
  const risky: [RegExp, string[]][] = [
    [/^Deletes files/, ["rm -rf x", "rm -R x", "rm -v -f x", "rm x -rf", "rm --recursive --force x", "/bin/rm -fr x", "ls && rm -r x", "find . -name a -delete", "find . -exec rm {} +", "Remove-Item x -Recurse", "rd /s x"]],
    [/^Overwrites history/, ["git push --force", "git push -f origin main", "git push origin main --force-with-lease", "git push origin +main", "git push --mirror", "git -C dir push -uf origin x"]],
    [/^Deletes a branch or tag/, ["git push origin --delete x", "git push -d origin x", "git push origin :x"]],
    [/^Throws away/, ["git reset --hard", "git reset HEAD~1 --hard", "git clean -fd", "git clean -d --force", "git checkout -- a", "git checkout .", "git checkout HEAD .", "git checkout -f", "git switch --discard-changes x", "git restore a", "git stash drop", "git -C dir reset --hard"]],
    [/^Deletes a branch, also/, ["git branch -D x", "git branch --delete --force x", "git -C . branch -D x", "git -c a=b --no-pager branch -D x"]],
  ];
  for (const [why, commands] of risky) for (const command of commands) assert.match(riskOf(command) ?? "none", why, command);
  for (const command of ["rm x", "rm my-file", "docker run --rm -it -f x", "npm run rm-rf", "find . -name rm", "git push", "git push origin feature-f", "git push -u origin fix/a", "git push --follow-tags", "git push origin a:b", "git push origin x; ls -f", "git reset a", "git checkout main", "git checkout -b f", "git checkout ./a", "git checkout .github", "git switch x", "git switch -- main", "git stash", "git branch -d x", "git branch", "git status"]) assert.equal(riskOf(command), undefined, command);
});

test("a limit that is known outlives a bad answer, until it resets", async () => {
  const { knownLimits, limitsOf } = await import("../src/limits.ts");
  const at = Date.now() + 60_000;
  const week = (used: number, resetsAt: number | null): Window => ({ label: "Week", used, resetsAt, minutes: null, ahead: null });
  let answer: () => Promise<Window[]> = async () => [week(100, at), week(50, null)];
  let reads = 0;
  const readers: any = [["vibe", "Vibe", () => { reads++; return answer(); }]];
  const read = (refresh = true) => limits(["mistral-vibe"], refresh, readers);
  await read();
  answer = async () => { throw new Error("no answer"); };
  // The page says what went wrong, and a waiting chat still knows when to go on.
  for (let times = 0; times < 2; times++) assert.deepEqual(await read(times === 0), [{ id: "vibe", name: "Vibe", windows: [week(100, at)], error: "no answer" }]);
  assert.deepEqual(limitsOf("mistral-vibe")?.windows, [week(100, at)]);
  assert.equal(resetOf(limitsOf("mistral-vibe")), at);
  // One that has reset since isn't kept, or every question would read anew.
  const now = Date.now;
  Date.now = () => at + 1;
  try { await read(); } finally { Date.now = now; }
  assert.deepEqual(knownLimits().find((each) => each.id === "vibe")?.windows, []);
  answer = async () => [week(100, at)];
  await read();
  // An answer that says there are none is believed.
  answer = async () => [];
  await read();
  assert.equal(resetOf(knownLimits().find((each) => each.id === "vibe")), null);
  // Those who ask at once share one answer, and the next one is asked anew.
  let tell = (_: Window[]) => {};
  answer = () => new Promise((resolve) => { tell = resolve; });
  reads = 0;
  const all = Promise.all([read(), read(), read(false)]);
  tell([week(7, at)]);
  assert.deepEqual((await all).map(([plan]) => plan!.windows[0]!.used), [7, 7, 7]);
  assert.equal(reads, 1);
  answer = async () => [week(8, at)];
  assert.equal((await read())[0]!.windows[0]!.used, 8);
  assert.equal(reads, 2);
});

test("a line goes on after a failure, and waits for what an older version of this plugin still writes", async () => {
  let free = () => {};
  (globalThis as any).__opopencode_testing = { last: new Promise<void>((resolve) => { free = resolve; }) };
  const order: number[] = [];
  const first = queue("testing")(async () => { order.push(1); throw new Error("no"); });
  const second = queue("testing")(async () => { order.push(2); });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(order, []);
  free();
  await assert.rejects(first, /no/);
  await second;
  assert.deepEqual(order, [1, 2]);
});
