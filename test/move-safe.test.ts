import assert from "node:assert/strict";
import { test } from "node:test";

import { all, change, get, id, open, pair, put, said, texts, unmoved } from "./move-setup.ts";

test("files changed there while a move fails are left alone", async () => {
  const { a, b, here, there, session } = await pair();
  change(here);
  b.fail = (call) => { if (call.endsWith("/session/import")) { put(there, "edit.txt", "mine now\n"); throw new Error("disk full"); } };
  await assert.rejects(a.moves.send(session, "there"), /disk full/);
  assert.equal(get(there, "edit.txt").toString(), "mine now\n");
  assert.deepEqual([open(a), b.sessions.size], [[session], 0]);
});

test("a move that falls through leaves the files another session arrived with", async () => {
  const { a, b, here, there, session } = await pair();
  change(here);
  const second = id("ses");
  a.sessions.set(second, { info: { ...structuredClone(a.sessions.get(session)!.info), id: second }, messages: [said("other")] });
  a.fail = (call) => { if (call === `PATCH /api/session/${session}`) throw new Error("off"); };
  b.fail = (call) => (call.endsWith("move.discard") ? "deaf" : undefined);
  await assert.rejects(a.moves.send(session, "there"));
  assert.equal((await a.moves.send(second, "there")).directory, there);
  b.fail = () => {};
  await assert.rejects(a.moves.send(session, "there"));
  assert.equal(get(there, "edit.txt").toString(), "one\ntwo\n");
});

test("an archive whose answer gets lost leaves the session open here", async () => {
  const setup = await pair();
  change(setup.here);
  let lost = false;
  setup.a.fail = (call) => { if (call.startsWith("PATCH") && !lost) { lost = true; return "drop"; } };
  await unmoved(setup, () => setup.a.moves.send(setup.session, "there"), /can't be reached/);
});

test("the project lock switched on during the move keeps the session here", async () => {
  const setup = await pair();
  setup.b.fail = (call) => { if (call.endsWith("move.receive")) setup.a.choice = { auto: null, lock: true }; };
  await unmoved(setup, () => setup.a.moves.send(setup.session, "there"), /went on while it was being moved/);
});

test("what is said while it moves keeps it here", async () => {
  const setup = await pair();
  setup.b.fail = (call) => { if (call.endsWith("move.receive")) setup.a.sessions.get(setup.session)!.messages.push(said("wait")); };
  await assert.rejects(setup.a.moves.send(setup.session, "there"), /went on while it was being moved/);
  assert.deepEqual([open(setup.a), setup.b.sessions.size, texts(setup.a, setup.session)], [[setup.session], 0, ["one", "two", "wait"]]);
});

test("of two moves at once one wins", async () => {
  const { a, b, session } = await pair();
  const both = await Promise.allSettled([a.moves.send(session, "there"), a.moves.send(session, "there")]);
  assert.deepEqual(both.map((each) => each.status), ["fulfilled", "rejected"]);
  assert.match((both[1] as PromiseRejectedResult).reason.message, /already being moved/);
  assert.deepEqual([open(a), open(b)], [[], [session]]);
});

test("the original is deleted once all of it is there, and kept when that isn't certain", async () => {
  const gone = await pair();
  await gone.a.moves.send(gone.session, "there");
  assert.deepEqual([gone.a.sessions.size, texts(gone.b, gone.session)], [0, ["one", "two"]]);
  await assert.rejects(gone.a.moves.send(gone.session, "there"), /already moved to there/);

  const cases: Record<string, (setup: Awaited<ReturnType<typeof pair>>) => void> = {
    "an older version there": ({ b }) => { b.fail = (call) => (call.endsWith("move.holds") ? "deaf" : undefined); },
    "a message missing there": ({ b, session }) => { b.fail = (call) => { if (call.endsWith("move.holds")) b.sessions.get(session)!.messages.pop(); }; },
    "a message sent after it moved": ({ a, b, session }) => { b.fail = (call) => { if (call.endsWith("move.holds")) a.sessions.get(session)!.messages.push(said("late")); }; },
    "a message waiting here since": ({ a, b }) => { b.fail = (call) => { if (call.endsWith("move.holds")) a.inbox.push({ type: "user" }); }; },
    "a side thread": ({ a }) => { a.sides.push({ id: "ses_side" }); },
  };
  for (const [what, prepare] of Object.entries(cases)) {
    const setup = await pair();
    prepare(setup);
    await setup.a.moves.send(setup.session, "there");
    assert.deepEqual([open(setup.a), open(setup.b), setup.a.sessions.size], [[], [setup.session], 1], what);
  }
});
