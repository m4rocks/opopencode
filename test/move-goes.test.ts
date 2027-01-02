import assert from "node:assert/strict";
import { mkdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { change, computer, get, git, id, open, pair, put, said, texts, unmoved, type Json } from "./move-setup.ts";

test("the result of a command the user ran goes along for the agent's next turn", async () => {
  const { a, b, session } = await pair();
  a.inbox.push({ id: "msg_1", type: "synthetic", payload: { text: "ran it", metadata: { source: "shell" } }, delivery: "steer" });
  await a.moves.send(session, "there");
  assert.deepEqual([open(b), b.news], [[session], [{ sessionID: session, text: "ran it", metadata: { source: "shell" }, resume: false }]]);
});

test("what waits for a subagent goes along, also under a new id", async () => {
  const { a, b, session } = await pair();
  const child = id("ses");
  a.sessions.set(child, { info: { id: child, parentID: session, time: {}, location: { directory: a.projects[0] } }, messages: [] });
  a.inbox.push({ sessionID: child, type: "synthetic", payload: { text: "for it" } });
  b.sessions.set(session, { info: { id: session, time: { archived: 1 }, location: {} }, messages: [said("another")] });
  const moved = await a.moves.send(session, "there");
  assert.notEqual(moved.sessionID, session);
  const arrived = [...b.sessions.values()].find((each) => each.info.parentID === moved.sessionID)!.info.id;
  assert.deepEqual(b.news, [{ sessionID: arrived, text: "for it", resume: false }]);
  assert.equal(a.sessions.size, 0);
});

test("a move that broke off is not finished with a conversation that went on since", async () => {
  const { a, b, session } = await pair();
  b.fail = (call) => (call.endsWith("move.finish") ? "drop" : undefined);
  await assert.rejects(a.moves.send(session, "there"), /Move it again to finish/);
  a.sessions.get(session)!.messages.push(said("later"));
  b.fail = () => {};
  await assert.rejects(a.moves.send(session, "there"), /already moved/);
  assert.deepEqual(texts(a, session), ["one", "two", "later"]);
});

test("the project lock goes along, and where it can't be had nothing moves", async () => {
  const setup = await pair();
  const { a, b, session } = setup;
  a.choice = { auto: true, lock: true };
  b.unlockable = true;
  await unmoved(setup, () => a.moves.send(session, "there"), /not supported there.*Turn it off/);
  b.unlockable = false;
  await a.moves.send(session, "there");
  assert.deepEqual([open(b), b.chosen], [[session], [[session, { auto: true, lock: true }]]]);
});

test("a session kept to its project doesn't go to a computer that wouldn't keep it there", async () => {
  const setup = await pair();
  setup.a.choice = { auto: null, lock: true };
  const { receive } = setup.b.moves;
  setup.b.moves.receive = async (parcel: Json) => { const { locked: _, ...old } = await receive.call(setup.b.moves, parcel); return old as Json; };
  await unmoved(setup, () => setup.a.moves.send(setup.session, "there"), /too old to keep/);
});

test("a forked session's messages get new ids too", async () => {
  const { a, b, session } = await pair();
  const message = { ...said("one"), id: "msg_000000000001ABC_3" };
  a.sessions.get(session)!.messages = [message];
  b.sessions.set(session, { info: { id: session, time: { archived: 1 }, location: {} }, messages: [message, said("another")] });
  const moved = await a.moves.send(session, "there");
  assert.notEqual(moved.sessionID, session);
  assert.deepEqual([texts(b, moved.sessionID), a.sessions.size], [["one"], 0]);
});

test("a git project inside the project doesn't stop a failed move from being undone", async () => {
  const setup = await pair();
  change(setup.here);
  const inner = join(setup.here, "inner");
  mkdirSync(inner); git(inner, "init", "-q"); put(inner, "a", "a"); git(inner, "add", "-A"); git(inner, "commit", "-qm", "x");
  setup.b.fail = (call) => { if (call.endsWith("/session/import")) throw new Error("disk full"); };
  await unmoved(setup, () => setup.a.moves.send(setup.session, "there"), /disk full/);
});

test("a busy session, a subagent's and one with a message waiting stay", async () => {
  const setup = await pair();
  const { a, session } = setup;
  const child = id("ses");
  a.sessions.set(child, { info: { id: child, parentID: session, time: {}, location: {} }, messages: [] });
  const go = (which = session) => () => a.moves.send(which, "there");
  await unmoved(setup, go(child), /subagent/);
  a.active.add(child); await unmoved(setup, go(), /busy/); a.active.clear();
  a.inbox.push({}); await unmoved(setup, go(), /message waiting/); a.inbox.length = 0;
  a.inbox.push({ sessionID: child, type: "user" }); await unmoved(setup, go(), /message waiting/); a.inbox.length = 0;
  a.shells.push({ command: "npm run dev", metadata: { sessionID: child } }); await unmoved(setup, go(), /still runs.*npm run dev/); a.shells.length = 0;
  a.jobs.push({ kind: "subagent", title: "look" }); await unmoved(setup, go(), /still runs.*look/); a.jobs.length = 0;
  a.sessions.get(session)!.info.revert = { messageID: "x" }; await unmoved(setup, go(), /undo/); delete a.sessions.get(session)!.info.revert;
  put(setup.here, ".git/MERGE_HEAD", git(setup.here, "rev-parse", "HEAD")); await unmoved(setup, go(), /middle of a merge/);
});

test("a project folder that was copied there, or whose files were only touched, takes the changes", async () => {
  const { a, here, there, session } = await pair();
  change(here);
  const later = new Date(Date.now() + 5000);
  for (const name of ["edit.txt", "gone.txt", "logo.bin"]) utimesSync(join(there, name), later, later);
  assert.equal((await a.moves.send(session, "there")).directory, there);
  assert.equal(get(there, "edit.txt").toString(), "one\ntwo\n");
});
