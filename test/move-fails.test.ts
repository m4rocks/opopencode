import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { change, computer, get, open, pair, put, texts, unmoved } from "./move-setup.ts";

for (const where of ["the project's folder", "a worktree"]) test(`a move that fails halfway leaves ${where} and both sides as they were, and works the next time`, async () => {
  const setup = await pair();
  const { a, b, here, there, session } = setup;
  change(here);
  if (where === "a worktree") put(there, "mine.txt", "mine");
  b.fail = (call) => { if (call.endsWith("/session/import")) throw new Error("disk full"); };
  await unmoved(setup, () => a.moves.send(session, "there"), /disk full/);
  b.fail = () => {};
  const moved = await a.moves.send(session, "there");
  assert.deepEqual([open(a), open(b), get(moved.directory, "edit.txt").toString()], [[], [session], "one\ntwo\n"]);
});

test("a session that can't be archived here is taken back there", async () => {
  const setup = await pair();
  change(setup.here);
  setup.a.fail = (call) => { if (call.startsWith("PATCH")) throw new Error("no"); };
  await unmoved(setup, () => setup.a.moves.send(setup.session, "there"), /answered 500/);
});

test("a receipt that gets lost doesn't make two copies", async () => {
  const setup = await pair();
  change(setup.here);
  setup.b.fail = (call) => (call.endsWith("move.receive") ? "drop" : undefined);
  await unmoved(setup, () => setup.a.moves.send(setup.session, "there"), /can't be reached/);
});

test("the other computer going away at the last step never leaves two open copies, and moving again finishes", async () => {
  const { a, b, session } = await pair();
  for (const how of ["deaf", "drop"] as const) {
    b.fail = (call) => (call.endsWith("move.finish") ? how : undefined);
    await assert.rejects(a.moves.send(session, "there"), /Move it again to finish/);
    assert.ok(open(a).length + open(b).length <= 1);
  }
  b.fail = () => {};
  assert.equal((await a.moves.send(session, "there")).sessionID, session);
  assert.deepEqual([open(a), open(b), texts(b, session)], [[], [session], ["one", "two"]]);
  await assert.rejects(a.moves.send(session, "there"), /already moved to there/);
});

test("a move cut off by a crash is cleared away by the next one", async () => {
  const { a, b, here, there, session } = await pair();
  change(here); put(there, "mine.txt", "mine");
  // Nothing after the arrival reaches the other side, as if this computer went off.
  a.fail = (call) => { if (call.startsWith("PATCH")) throw new Error("off"); };
  b.fail = (call) => (call.endsWith("move.discard") ? "deaf" : undefined);
  await assert.rejects(a.moves.send(session, "there"));
  assert.deepEqual([open(a), open(b), b.sessions.size], [[session], [], 1]);
  a.fail = () => {}; b.fail = () => {};
  const moved = await a.moves.send(session, "there");
  assert.deepEqual([open(a), open(b), b.sessions.size, readdirSync(join(b.home, "app")).length], [[], [session], 1, 1]);
  assert.equal(get(moved.directory, "edit.txt").toString(), "one\ntwo\n");
});

test("work done in a leftover folder isn't cleared away", async () => {
  const { a, b, here, there, session } = await pair();
  change(here);
  a.fail = (call) => { if (call.startsWith("PATCH")) throw new Error("off"); };
  b.fail = (call) => (call.endsWith("move.discard") ? "deaf" : undefined);
  await assert.rejects(a.moves.send(session, "there"));
  put(there, "edit.txt", "worked on\n");
  a.fail = () => {}; b.fail = () => {};
  const moved = await a.moves.send(session, "there");
  assert.notEqual(moved.directory, there);
  assert.equal(get(there, "edit.txt").toString(), "worked on\n");
});
