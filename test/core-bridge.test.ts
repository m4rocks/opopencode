import assert from "node:assert/strict";
import test from "node:test";

import { blood, flow } from "../src/core.ts";

test("half a character in a text doesn't cost the rest of it", () => {
  assert.equal(blood("chat.title", ["a\ud83d b"]), "a\ufffd b");
  assert.equal(blood("chat.title", ["a😀 b"]), "a😀 b");
});

test("an error of JavaScript's comes back with its words and code, and the next call works", async () => {
  const get = async () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); };
  await assert.rejects(flow("chat.name", ["x"], { "session.get": get }), { message: "gone", code: "ENOENT" });
  assert.throws(() => blood("no.such" as never, []), /Blood has/);
  assert.equal(blood("chat.title", ["fine"]), "fine");
});

test("many calls wait at once without mixing up their answers", async () => {
  const names = await Promise.all(Array.from({ length: 50 }, async (_, at) => {
    let title = "New session - 2027-01-02T13:43:54.457Z";
    const late = <T>(value: T) => new Promise<T>((done) => setTimeout(() => done(value), (at * 7) % 23));
    await flow("chat.name", [`s${at}`], { "session.get": () => late({ title }), "session.context": () => late([{ type: "user", text: `chat ${at}` }]), "session.update": async (input: { title: string }) => { title = input.title; } });
    return title;
  }));
  assert.deepEqual(names, names.map((_, at) => `chat ${at}`));
});
