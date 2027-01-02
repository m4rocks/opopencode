import assert from "node:assert/strict";
import { test } from "node:test";

import { Settings } from "../src/settings.ts";

type Json = any;
const store = () => {
  const data = new Map<string, Json>();
  return { data, get: async (key: string) => data.get(key), set: async (key: string, value: Json) => { data.set(key, value); } };
};

test("OPopencode settings start from the plugin options and keep their defaults", async () => {
  const settings = new Settings(store());
  assert.deepEqual(await settings.read(), { autoHideMissing: true, onLimit: "wait", limitNudge: true, cacheNotice: true, compactAt: 400, noCredits: false });
  assert.deepEqual(await new Settings(store(), { onLimit: "stop" }).read(), { autoHideMissing: true, onLimit: "stop", limitNudge: true, cacheNotice: true, compactAt: 400, noCredits: false });
  assert.deepEqual(await new Settings(store(), { onLimit: "nonsense" }).read(), { autoHideMissing: true, onLimit: "wait", limitNudge: true, cacheNotice: true, compactAt: 400, noCredits: false });
});

test("settings saved from the page override the config and survive a new instance", async () => {
  const saved = store();
  const settings = new Settings(saved, { onLimit: "stop" });
  assert.deepEqual(await settings.set({ autoHideMissing: false }), { autoHideMissing: false, onLimit: "stop", limitNudge: true, cacheNotice: true, compactAt: 400, noCredits: false });
  assert.deepEqual(await settings.set({ onLimit: "wait", limitNudge: false, cacheNotice: false, compactAt: 400 }), { autoHideMissing: false, onLimit: "wait", limitNudge: false, cacheNotice: false, compactAt: 400, noCredits: false });
  assert.deepEqual(await new Settings(saved, { onLimit: "stop" }).read(), { autoHideMissing: false, onLimit: "wait", limitNudge: false, cacheNotice: false, compactAt: 400, noCredits: false });
});

test("the Auto-compact limit is 400k until it is changed or left to OpenCode", async () => {
  const saved = store();
  for (const compactAt of [20, 250, 10_000, null]) {
    assert.equal((await new Settings(saved).set({ compactAt })).compactAt, compactAt);
    assert.equal((await new Settings(saved).read()).compactAt, compactAt);
  }
  // A value that no longer makes sense.
  saved.data.set("settings", { compactAt: "x" });
  assert.equal((await new Settings(saved).read()).compactAt, 400);
});

test("bad settings are refused and change nothing", async () => {
  const saved = store();
  const settings = new Settings(saved);
  await settings.set({ autoHideMissing: false });
  for (const patch of [null, undefined, [], "x", { autoHideMissing: "no" }, { onLimit: "later" }, { limitNudge: 1 }, { cacheNotice: "off" }, { compactAt: 19 }, { compactAt: 10_001 }, { compactAt: 99.5 }, { compactAt: "400" }, { compactAt: undefined }, { noCredits: "yes" }]) {
    assert.throws(() => settings.set(patch as Json), /Settings have to be an object|has to be|autoHideMissing/);
  }
  assert.deepEqual(await settings.read(), { autoHideMissing: false, onLimit: "wait", limitNudge: true, cacheNotice: true, compactAt: 400, noCredits: false });
  await settings.set({});
  assert.deepEqual(saved.data.get("settings"), { autoHideMissing: false });
});
