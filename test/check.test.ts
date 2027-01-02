import assert from "node:assert/strict";
import { test } from "node:test";
import { backupFor } from "../src/backup.ts";
import { checkBeforeDone, checks, unchecked } from "../src/check.ts";

type Json = any;
const user = { type: "user" };
const did = (name: string, input: Json, status = "completed") => ({ type: "assistant", content: [{ type: "tool", name, state: { status, input } }] });
const edit = (path: string, status?: string) => did("edit", { path }, status);
const run = (command: string) => did("shell", { command });

test("only code changed since the last check, in this turn, counts", () => {
  const cases: [boolean, Json[]][] = [
    [true, [user, edit("a.ts")]],
    [true, [user, run("npm test"), edit("a.ts")]],
    [false, [user, edit("a.ts"), run("npm test")]],
    [true, [user, edit("a.ts"), run("git checkout main && cat latest.log")]],
    [false, [user, edit("a.ts"), user, { type: "assistant", content: [{ type: "text", text: "yes" }] }]],
    [false, [user, edit("README.md")]],
    [false, [user, edit("a.ts", "error")]],
    [false, [user, { type: "assistant" }]],
    [true, [user, edit("CMakeLists.txt")]],
    [true, [user, did("agent_multi_replace_file_content", { TargetFile: "a.ts" })]],
    [true, [user, did("agent_delete", {})]],
    [false, [user, did("agent_mcp_opopencode_session_move", {})]],
    [false, [user, edit("a.ts"), did("run_check", { command: "npm test" })]],
    [true, [user, { ...run("sed -i s/a/b/ a.ts"), snapshot: { files: ["a.ts"] } }]],
    [false, [user, edit("a.ts"), { ...run("npm test"), snapshot: { files: ["coverage.json"] } }]],
    [false, [{ type: "synthetic" }, edit("a.ts")]],
    [false, [user, edit("a.ts"), { type: "idle", outcome: "interrupted" }, { type: "synthetic" }, { type: "assistant" }]],
    [true, [user, edit("a.ts"), { type: "idle", outcome: "succeeded" }, { type: "synthetic" }, { type: "assistant" }]],
    [true, [user, did("patch", { patchText: "*** Begin Patch\n*** Update File: notes.md\n*** Add File: src/b.ts\n*** End Patch" })]],
  ];
  for (const [want, messages] of cases) assert.equal(unchecked(messages), want, JSON.stringify(messages));
});

test("a command counts as a check when it runs one, not when it names one", () => {
  for (const command of ["npm test", "cd web && npm run check | tail -3", "CI=1 npx --yes tsc --noEmit", "npm run test:quick", "python3 -m unittest", "uv run pytest -q", "cargo clippy", "go vet ./...", "./gradlew :app:test", "node --test test/a.test.ts", "bash scripts/test.sh", "make lint", "bash -c 'npm test'", "pnpm exec vitest run"]) assert.equal(checks(command), true, command);
  for (const command of ["cat test/check.test.ts", "git add test/check.test.ts", "echo 'npm test'", "npm install eslint", "grep -rn test src", "git commit -m 'npm test passes'", "ls ./test", "node index.js"]) assert.equal(checks(command), false, command);
});

test("an agent is asked once, and not a subagent, Plan, one that waits for its work, or with the switch off", async () => {
  let session: Json = { agent: "build" }, on = true;
  const messages: Json[] = [user, edit("a.ts")];
  // Two messages a page, as a long turn doesn't fit into one.
  const pages = async (_method: string, path: string) => {
    const at = Number(new URL(path, "http://x").searchParams.get("cursor") ?? 0);
    return { data: messages.toReversed().slice(at, at + 2), cursor: at + 2 < messages.length ? { next: String(at + 2) } : {} };
  };
  const hook = checkBeforeDone({ session: {
    get: async () => ({ data: session }),
    synthetic: async (input: Json) => { messages.push({ type: "synthetic", ...input }); },
  } }, pages, async () => on);
  const asked = async (background: Json[] = []) => { const before = messages.length; await hook({ sessionID: "s", background }); return messages.length > before; };
  on = false;
  assert.equal(await asked(), false);
  on = true;
  assert.equal(await asked([{ kind: "shell", sessionID: "s" }]), false);
  for (const other of [{ agent: "build", parentID: "p" }, { agent: "plan" }]) { session = other; assert.equal(await asked(), false); }
  session = { agent: "build" };
  assert.equal(await asked([{ kind: "shell", sessionID: "child" }]), true);
  // It may change more and still not check: it was asked, and the turn has to end.
  messages.push(edit("b.ts"), { type: "compaction" }, edit("b.ts"), edit("b.ts"));
  assert.equal(await asked(), false);
  messages.push(user, edit("c.ts"));
  assert.equal(await asked(), true);
});

test("a chat goes on only on a model that is there, is another one, and isn't out itself", () => {
  const models = [{ providerID: "openai", id: "x" }, { providerID: "google-antigravity", id: "g/1" }];
  const now = [{ providerID: "openai", id: "x" }, undefined];
  const limits = (used: number) => () => ({ id: "", name: "", windows: [{ label: "Week", used, resetsAt: null, minutes: null, ahead: null }] });
  assert.deepEqual(backupFor("google-antigravity/g/1", now, models, limits(50)), { providerID: "google-antigravity", id: "g/1" });
  assert.equal(backupFor("google-antigravity/g/1", now, models, limits(100)), null);
  for (const wanted of [null, "openai/x", "openai/gone"]) assert.equal(backupFor(wanted, now, models, limits(0)), null);
  assert.equal(backupFor("google-antigravity/g/1", [now[0], { providerID: "google-antigravity", id: "g/1" }], models, limits(0)), null);
  const opus = () => ({ id: "claude", name: "", windows: [{ label: "Opus week", used: 100, resetsAt: null, minutes: null, ahead: null }] });
  const claude = ["claude-opus-5", "claude-sonnet-5"].map((id) => ({ providerID: "claude-agent", id }));
  assert.equal(backupFor("claude-agent/claude-opus-5", now, claude, opus), null);
  assert.notEqual(backupFor("claude-agent/claude-sonnet-5", now, claude, opus), null);
});
