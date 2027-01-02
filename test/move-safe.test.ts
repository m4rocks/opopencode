import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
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

test("a message or a new name that comes just before the original is deleted keeps it", async () => {
  const late = await pair();
  late.a.fail = (call) => { if (call.endsWith(`${late.session}/inbox`) && late.a.saved.get("moves.sent")?.[late.session]?.stage === "done") late.a.sessions.get(late.session)!.messages.push(said("late")); };
  await late.a.moves.send(late.session, "there");
  assert.ok(texts(late.a, late.session)?.includes("late"));
  const named = await pair();
  named.b.fail = (call) => { if (call.endsWith("session/import")) named.a.sessions.get(named.session)!.info.title = "Renamed"; };
  await assert.rejects(named.a.moves.send(named.session, "there"), /went on while it was being moved/);
  assert.deepEqual([open(named.a), named.b.sessions.size], [[named.session], 0]);
});

test("under new ids every message is looked for, not counted", async () => {
  for (const swap of [false, true]) {
    const { a, b, session, there } = await pair();
    b.sessions.set(session, { info: { ...a.sessions.get(session)!.info, location: { directory: there }, time: { archived: 1 } }, messages: [said("another")] });
    b.fail = (call) => { if (swap && call.endsWith("move.holds")) [...b.sessions.values()].find((each) => each.info.id !== session)!.messages.splice(1, 1, said("instead")); };
    await a.moves.send(session, "there");
    assert.equal(a.sessions.has(session), swap);
  }
});

test("a session that took the id meanwhile isn't deleted", async () => {
  const { a, b, session, there } = await pair();
  b.fail = (call) => { if (call.endsWith("session/import")) b.sessions.set(session, { info: { ...a.sessions.get(session)!.info, location: { directory: there } }, messages: [said("other")] }); };
  await assert.rejects(a.moves.send(session, "there"), /already exists/);
  assert.deepEqual([open(a), texts(b, session)], [[session], ["other"]]);
});

test("an ignored file made in the new worktree keeps it from being taken back", async () => {
  const { a, b, there, session } = await pair();
  put(there, "keep.txt", "other work\n");
  let folder = "";
  a.fail = (call) => { if (call.startsWith("PATCH") && folder === "") { folder = b.sessions.get(session)!.info.location.directory; put(folder, ".env", "mine"); a.sessions.get(session)!.messages.push(said("more")); } };
  await assert.rejects(a.moves.send(session, "there"), /went on/);
  assert.notEqual(folder, there);
  assert.equal(get(folder, ".env").toString(), "mine");
  assert.deepEqual([open(a), b.sessions.size], [[session], 0]);
});

test("news whose answer got lost isn't told twice", async () => {
  const { a, b, session } = await pair();
  a.inbox.push({ type: "synthetic", payload: { text: "checked" } });
  let lost = false;
  b.fail = (call) => { if (call.endsWith("/synthetic") && !lost) { lost = true; b.inbox.push({ type: "synthetic", payload: { text: "checked" } }); return "drop"; } };
  await a.moves.send(session, "there");
  assert.deepEqual(b.news.map((each) => each.text), ["checked"]);
});

test("a copy that couldn't be taken back is taken back by the next try", async () => {
  const { a, b, session } = await pair();
  const child = structuredClone(a.sessions.get(session)!);
  Object.assign(child.info, { id: "ses_sub", parentID: session }); child.messages = [said("child")];
  a.sessions.set("ses_sub", child);
  b.fail = (call) => { if (call.endsWith("session/import") && b.sessions.has(session)) throw new Error("disk full"); if (call.startsWith("DELETE")) throw new Error("busy"); };
  await assert.rejects(a.moves.send(session, "there"), /disk full.*Taking back what had arrived failed too.*busy/s);
  b.fail = () => {};
  await a.moves.send(session, "there");
  assert.equal([...b.sessions.values()].filter((each) => !each.info.parentID).length, 1);
});

test("another session that took the id isn't deleted by a later clean-up either", async () => {
  const { a, b, session, there } = await pair();
  const { store } = (b.moves as any).deps, { set } = store;
  let broken = false;
  store.set = async (key: string, value: unknown) => { if (broken) { broken = false; throw new Error("disk full"); } return set.call(store, key, value); };
  b.fail = (call) => { if (call.endsWith("session/import")) { broken = true; b.sessions.set(session, { info: { ...a.sessions.get(session)!.info, location: { directory: there }, time: { archived: 1 } }, messages: [said("other")] }); } };
  await assert.rejects(a.moves.send(session, "there"), /already exists/);
  assert.deepEqual([open(a), texts(b, session)], [[session], ["other"]]);
});

test("a copy that got messages of its own stays when the move falls through", async () => {
  const { a, b, session } = await pair();
  a.fail = (call) => { if (call.startsWith("PATCH") && b.sessions.get(session)!.messages.length === a.sessions.get(session)!.messages.length) { b.sessions.get(session)!.messages.push(said("said there")); a.sessions.get(session)!.messages.push(said("said here"), said("and here")); } };
  await assert.rejects(a.moves.send(session, "there"), /went on.*changed meanwhile/s);
  assert.deepEqual(open(a), [session]);
  assert.equal(texts(b, session)!.at(-1), "said there");
});

test("two pieces of news that say the same both arrive", async () => {
  const { a, b, session } = await pair();
  const notice = (job: number) => ({ type: "synthetic", payload: { text: "done", metadata: { job } } });
  a.inbox.push(notice(1), notice(2));
  let count = 0;
  b.fail = (call) => { if (call.endsWith("/synthetic") && ++count === 2) { b.inbox.push(notice(1)); return "deaf"; } };
  await a.moves.send(session, "there");
  assert.deepEqual(b.news.map((each) => each.metadata.job), [1, 2]);
});

test("a copy that is gone again doesn't count as open", async () => {
  const { a, b, session } = await pair();
  let count = 0;
  b.fail = (call) => { if (call.endsWith("/move.finish")) { if (count++ === 0) return "drop"; b.sessions.delete(session); } };
  await assert.rejects(a.moves.send(session, "there"), /no longer has the copy/);
  assert.deepEqual(open(a), [session]);
});

test("another session with the same messages that took the id stays", async () => {
  const { a, b, session, there } = await pair();
  b.fail = (call) => { if (call.endsWith("session/import")) { const copy = structuredClone(a.sessions.get(session)!); copy.info.location.directory = there; b.sessions.set(session, copy); } };
  await assert.rejects(a.moves.send(session, "there"), /already exists/);
  assert.deepEqual([open(a), open(b)], [[session], [session]]);
});

for (const change of ["message", "title", "tab"]) test(`a copy that gets a ${change} of its own while it is taken back stays`, async () => {
  const { a, b, session } = await pair();
  let active = false;
  a.fail = (call) => { if (!active && call.startsWith("PATCH")) { active = true; a.sessions.get(session)!.messages.push(said("went on")); } };
  b.fail = (call) => { if (active && call.endsWith(`/${session}/inbox`)) { const copy = b.sessions.get(session)!; if (change === "title") copy.info.title = "mine"; else if (change === "tab") delete copy.info.time.archived; else copy.messages.push(said("said there")); } };
  await assert.rejects(a.moves.send(session, "there"), /changed meanwhile/);
  assert.deepEqual([open(a), b.sessions.has(session)], [[session], true]);
});

test("a copy that stays when its arrival fails keeps its files", async () => {
  const { a, b, session, there } = await pair();
  put(there, "keep.txt", "already changed");
  a.sessions.set("ses_sub", { info: { ...structuredClone(a.sessions.get(session)!.info), id: "ses_sub", parentID: session }, messages: [said("child")] });
  let folder = "";
  b.fail = (call) => { if (call.endsWith("session/import") && b.sessions.has(session)) { folder = b.sessions.get(session)!.info.location.directory; b.sessions.get(session)!.messages.push(said("said there")); throw new Error("no"); } };
  await assert.rejects(a.moves.send(session, "there"), /changed meanwhile/);
  assert.notEqual(folder, there);
  assert.deepEqual([b.sessions.has(session), existsSync(join(folder, "keep.txt"))], [true, true]);
});
