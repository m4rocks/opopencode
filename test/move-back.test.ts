import assert from "node:assert/strict";
import { test } from "node:test";

import { change, get, id, open, pair, put, said, state, texts, type Fake } from "./move-setup.ts";

test("there and back keeps the whole conversation and both folders' work", async () => {
  const { a, b, here, there, session } = await pair();
  const child = id("ses");
  a.sessions.set(child, { info: { id: child, parentID: session, time: { created: 1, updated: 2 }, location: { directory: here } }, messages: [said("helper")] });
  change(here);
  await a.moves.send(session, "there");
  assert.deepEqual(texts(b, child), ["helper"]);
  b.sessions.get(session)!.messages.push(said("three")); put(there, "edit.txt", "from there\n");
  const mine = state(here);
  const back = await b.moves.send(session, "here");
  assert.equal(back.sessionID, session);
  assert.deepEqual([open(a), open(b), texts(a, session), texts(a, child)], [[session, child], [], ["one", "two", "three"], ["helper"]]);
  assert.equal(get(back.directory, "edit.txt").toString(), "from there\n");
  assert.deepEqual(JSON.parse(state(here)).slice(0, 3), JSON.parse(mine).slice(0, 3));
  // And once more.
  a.sessions.get(session)!.messages.push(said("four"));
  await a.moves.send(session, "there");
  assert.deepEqual([open(a).includes(session), texts(b, session)], [false, ["one", "two", "three", "four"]]);
});

test("back with the same files goes to the same folder", async () => {
  const { a, b, here, session } = await pair();
  change(here);
  await a.moves.send(session, "there");
  assert.equal((await b.moves.send(session, "here")).directory, here);
});

for (const [what, alter] of Object.entries<(a: Fake, session: string) => void>({
  "went on by itself": (a, session) => void a.sessions.get(session)!.messages.push(said("only here")),
  "has a side thread": (a) => void a.sides.push({ id: "ses_side" }),
  "has a subagent the other side lacks": (a, session) => { const child = id("ses"); a.sessions.set(child, { info: { id: child, parentID: session, time: {}, location: {} }, messages: [said("lost?")] }); },
  "wasn't moved away from here": (a) => void a.saved.clear(),
})) test(`an archived copy that ${what} is kept, and the session comes back under a new id`, async () => {
  const { a, b, session } = await pair();
  // Left in the archive, as after an older version or a delete that failed.
  a.fail = (call) => { if (call.startsWith("DELETE")) throw new Error("no"); };
  await a.moves.send(session, "there");
  a.fail = () => {};
  alter(a, session);
  const kept = JSON.stringify([...a.sessions]);
  b.sessions.get(session)!.messages.push({ ...said("three"), text: `see ${session}` });
  const back = await b.moves.send(session, "here");
  assert.notEqual(back.sessionID, session);
  assert.match(back.sessionID, /^ses_[A-Za-z0-9]{26}$/);
  assert.equal(JSON.stringify([...a.sessions].filter(([each]) => each !== back.sessionID)), kept);
  assert.deepEqual(texts(a, back.sessionID), ["one", "two", `see ${back.sessionID}`]);
  assert.match(back.note, /new session/);
});
