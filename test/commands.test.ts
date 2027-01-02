import assert from "node:assert/strict";
import { test } from "node:test";

import { commands } from "../src/commands.ts";

type Json = any;
/** The commands with a user who gives these answers, one form after the other. */
function phone(answers: Json[], more: Json = {}) {
  const forms: Json[] = [], set: Json[] = [], sent: Json[] = [], read: boolean[] = [];
  const all = commands({
    ask: async (sessionID, title, fields) => { forms.push({ sessionID, title, fields }); return answers.shift() ?? null; },
    limits: async (refresh = false) => { read.push(refresh); return [{ id: "go", name: "OpenCode Go", windows: [{ label: "5 hours", used: 7.4, resetsAt: null, minutes: 300, ahead: null }] }, { id: "claude", name: "Claude", windows: [], error: "Not signed in" }]; },
    switches: { get: async () => ({ auto: null, lock: false, problem: null, ...more.now }), set: async (input: Json) => { if (more.refuse) throw new Error("no lock here"); set.push(input); return {} as Json; } },
    computers: { list: async () => (more.computers ?? ["buzzard", "viglen"]).map((name: string) => ({ name, url: "", token: "" })) },
    moves: { send: async (...input: Json[]) => { sent.push(input); return {} as Json; } },
  });
  const run = async (name: string, text = "") => { await all.find((each) => each.name === name)!.execute({ sessionID: "ses_1", prompt: { text } }); for (let turn = 0; turn < 10; turn++) await new Promise(setImmediate); };
  return { forms, set, sent, read, run };
}

test("/limits lists every plan and reads them again when asked", async () => {
  const { forms, read, run } = phone([{ answer: "Refresh" }, { answer: "Close" }]);
  await run("limits");
  assert.equal(forms[0].fields[0].description, "OpenCode Go\n  5 hours: 7% used\n\nClaude\n  Not signed in");
  assert.deepEqual([forms.length, read], [2, [false, true]]);
});

test("/permissions changes only what was changed", async () => {
  const both = phone([{ auto: true, lock: true }]);
  await both.run("permissions");
  assert.deepEqual([both.forms[0].fields.map((each: Json) => each.default), both.set], [[false, false], [{ sessionID: "ses_1", auto: true, lock: true }]]);
  for (const answer of [{ auto: false, lock: false }, null]) {
    const none = phone([answer]);
    await none.run("permissions");
    assert.deepEqual(none.set, []);
  }
  const without = phone([{ auto: false }], { now: { auto: true, problem: "not here" } });
  await without.run("permissions");
  assert.deepEqual([without.forms[0].fields.length, without.set], [1, [{ sessionID: "ses_1", auto: false }]]);
});

test("/move asks where to, takes a name, and moves nothing when cancelled", async () => {
  const asked = phone([{ answer: "viglen" }]);
  await asked.run("move");
  const named = phone([]);
  await named.run("move", " Buzzard ");
  assert.deepEqual([asked.sent, named.sent, named.forms], [[["ses_1", "viglen"]], [["ses_1", "buzzard"]], []]);
  for (const answer of [{ answer: "Cancel" }, null]) { const none = phone([answer]); await none.run("move"); assert.deepEqual(none.sent, []); }
  const alone = phone([], { computers: [] });
  await alone.run("move");
  assert.match(alone.forms[0].fields[0].description, /No computer is linked yet/);
});

test("what goes wrong is said in a form", async () => {
  const { forms, run } = phone([{ lock: true }], { refuse: true });
  await run("permissions");
  assert.match(forms[1].fields[0].description, /no lock here/);
});
