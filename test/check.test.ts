import assert from "node:assert/strict";
import { test } from "node:test";
import { backupFor } from "../src/backup.ts";
import { checkBeforeDone, unchecked } from "../src/check.ts";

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
    [true, [user, did("patch", { patchText: "*** Begin Patch\n*** Update File: notes.md\n*** Add File: src/b.ts\n*** End Patch" })]],
  ];
  for (const [want, messages] of cases) assert.equal(unchecked(messages), want, JSON.stringify(messages));
});

test("an agent is asked once, and not a subagent, Plan, one that waits for its work, or with the switch off", async () => {
  let session: Json = { agent: "build" }, on = true;
  const messages: Json[] = [user, edit("a.ts")];
  const hook = checkBeforeDone({ session: {
    get: async () => ({ data: session }), context: async () => ({ data: messages }),
    synthetic: async (input: Json) => { messages.push({ type: "synthetic", ...input }); },
  } }, async () => on);
  const asked = async (background: Json[] = []) => { const before = messages.length; await hook({ sessionID: "s", background }); return messages.length > before; };
  on = false;
  assert.equal(await asked(), false);
  on = true;
  assert.equal(await asked([{ kind: "shell", sessionID: "s" }]), false);
  for (const other of [{ agent: "build", parentID: "p" }, { agent: "plan" }]) { session = other; assert.equal(await asked(), false); }
  session = { agent: "build" };
  assert.equal(await asked([{ kind: "shell", sessionID: "child" }]), true);
  // It may change more and still not check: it was asked, and the turn has to end.
  messages.push(edit("b.ts"));
  assert.equal(await asked(), false);
  messages.push(user, edit("c.ts"));
  assert.equal(await asked(), true);
});

test("a chat goes on only on a model that is there, is another one, and isn't out itself", () => {
  const models = [{ providerID: "openai", id: "x" }, { providerID: "google-antigravity", id: "g/1" }];
  const now = { providerID: "openai", id: "x" };
  const limits = (used: number) => () => ({ id: "", name: "", windows: [{ label: "Week", used, resetsAt: Date.now() + 60_000, minutes: null, ahead: null }] });
  assert.deepEqual(backupFor("google-antigravity/g/1", now, models, limits(50)), { providerID: "google-antigravity", id: "g/1" });
  assert.equal(backupFor("google-antigravity/g/1", now, models, limits(100)), null);
  for (const wanted of [null, "openai/x", "openai/gone"]) assert.equal(backupFor(wanted, now, models, limits(0)), null);
});
