import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { core, told } from "../src/core.ts";

test("what goes into the core comes back whole", () => {
  for (const text of ["a😀 b", "ö\u0000\n\"\\", "\u2028\ufeff"]) assert.equal(JSON.parse(core("jsonc.clean", JSON.stringify([text])))[0], text);
  // Half a character, which cutting a text can leave.
  assert.equal(core("names.safe", "a\ud83d"), true);
});

test("the core refuses what it wasn't made for, and goes on after it", () => {
  assert.throws(() => told("no.such", null), /Blood has no no\.such/);
  assert.throws(() => core("risk", 5 as never), /expected/);
  const request = { effect: "allow" as const, action: "edit", resources: ["a"], caller: "", plan: false, askFirst: false, cd: false, automation: false };
  // An effect or a field it doesn't know fails, and a permission that fails isn't given.
  assert.throws(() => core("permissions.decide", { request: { ...request, effect: "maybe" as never }, hold: { lock: false } }));
  assert.throws(() => core("permissions.decide", { request: { ...request, somethingNew: true } as never, hold: { lock: false } }));
  assert.equal(core("risk", "rm -rf x"), "Deletes files or folders for good.");
});

test("a large text leaves the core usable", () => {
  for (let i = 0; i < 3; i++) assert.equal(core("secrets.leaks", "ok ".repeat(8_000_000)), false);
  assert.equal(core("secrets.leaks", "password = \"Ab3dEf9hKl2\""), true);
});

test("the rules answer as they did in 0.1.3, where they were TypeScript", async () => {
  // Made with random input by the code of both versions. Change an answer here only when its rule is meant to change.
  const all: Record<string, [unknown, unknown][]> = JSON.parse(await readFile(new URL("core-answers.json", import.meta.url), "utf8"));
  for (const [name, rows] of Object.entries(all)) for (const [input, answer] of rows) assert.deepEqual(core(name as never, input as never), answer, `${name} ${JSON.stringify(input)}`);
});
