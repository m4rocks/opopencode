import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";

import { ownScheme, publishScheme, syncScheme } from "../src/appearance.ts";
import { plugin } from "../src/computers.ts";

type Json = any;
const page: any = {};
new Function("module", "task", readFileSync(new URL("../gui/appearance.js", import.meta.url), "utf8"))(page, { spawn() {} });

/** A computer: its server's storage and a window over it, linked to the others by name. */
function world() {
  const all = new Map<string, ReturnType<typeof computer>>();
  const down = new Set<string>();
  function computer(name: string, links: string[], saved?: Json) {
    const data = new Map<string, Json>();
    const store = { get: async (key: string) => structuredClone(data.get(key)), set: async (key: string, value: Json) => void data.set(key, structuredClone(value)) };
    let scheme = "system", theme = "OpenCode", version = 0, value: Json = saved, changed: () => void = () => {};
    if (saved) { scheme = saved.scheme; data.set("appearance", saved); }
    const set = (next: string) => { scheme = next; changed(); };
    const ask = async (peer: { name: string }, method: string, input?: Json) => {
      if (down.has(peer.name) || down.has(name)) throw new Error(`${peer.name} can't be reached`);
      const there = all.get(peer.name)!;
      return method === "scheme.get" ? ownScheme(there.store) : publishScheme(there.store, input);
    };
    const window = () => page.exports({
      home: () => ({}), changed: { Fire() {} },
      Theme: { Scheme: () => scheme, SetScheme: set, Current: () => ({ name: theme }), Font: () => "Inter", Changed: { Connect(fn: () => void) { changed = fn; } } },
      Store: { Value(_: string, initial: Json) { value ??= initial; return { Version: () => version, Get: () => value, Set(next: Json) { value = next; version++; } }; } },
      call: async (_: string, input: Json) => syncScheme(store, links.map((each) => ({ name: each, url: "", token: "" })), structuredClone(input), ask),
    });
    const box = { store, set, get: () => scheme, theme: (next: string) => { theme = next; }, ...window(), reopen: () => Object.assign(box, window()) };
    all.set(name, box as any);
    return box;
  }
  return { computer, down };
}

test("a change on either side wins over an old clock stamp, and reaches the other both ways", async () => {
  for (const other of [0, 1]) {
    const { computer } = world();
    const pc = computer("pc", ["mac"], { scheme: "system", time: 1798840670402 });
    const mac = computer("mac", ["pc"], { scheme: "system", time: other });
    mac.set("dark");
    await mac.syncAppearance();
    await pc.syncAppearance();
    assert.equal(pc.get(), "dark");
    pc.set("light");
    await pc.syncAppearance();
    await mac.syncAppearance();
    assert.deepEqual([pc.get(), mac.get()], ["light", "light"]);
  }
});

test("a change still wins when the other side's clock was far ahead, before or after it was seen", async () => {
  const { computer } = world();
  const ahead = Date.now() + 86_400_000;
  const pc = computer("pc", ["mac"], { scheme: "system", time: ahead });
  const mac = computer("mac", ["pc"], { scheme: "system", time: 0 });
  await mac.syncAppearance();
  mac.set("dark");
  await mac.syncAppearance();
  await pc.syncAppearance();
  assert.deepEqual([pc.get(), mac.get()], ["dark", "dark"]);
  // Its own server holds a newer number the window never saw.
  await publishScheme(mac.store, { scheme: "system", time: ahead + 86_400_000 });
  mac.set("light");
  await mac.syncAppearance();
  await pc.syncAppearance();
  assert.deepEqual([pc.get(), mac.get()], ["light", "light"]);
});

test("a computer that was off catches up, and a change made while it was off reaches the others", async () => {
  const { computer, down } = world();
  const pc = computer("pc", ["mac"]);
  const mac = computer("mac", ["pc"]);
  down.add("mac");
  pc.set("dark");
  await pc.syncAppearance();
  assert.match(pc.status.peers[0].problem, /mac can't be reached/);
  down.delete("mac");
  await mac.syncAppearance();
  assert.equal(mac.get(), "dark");
  // Closed window: the other computer hands it over to the server, and the window applies it on opening.
  pc.set("light");
  await pc.syncAppearance();
  mac.reopen();
  await mac.syncAppearance();
  assert.equal(mac.get(), "light");
});

test("one link is enough in both directions, and a computer kept out stays out", async () => {
  const { computer } = world();
  const pc = computer("pc", ["mac"]);
  const mac = computer("mac", []);
  pc.set("dark");
  await pc.syncAppearance();
  await mac.syncAppearance();
  assert.equal(mac.get(), "dark");
  mac.set("light");
  await mac.syncAppearance();
  await pc.syncAppearance();
  assert.equal(pc.get(), "light");
  mac.remember("off");
  await mac.syncAppearance();
  pc.set("system");
  await pc.syncAppearance();
  await mac.syncAppearance();
  assert.deepEqual([mac.get(), mac.appearance.Get().scheme, (await mac.store.get("appearance")).scheme], ["light", "off", "off"]);
  assert.match(mac.describe(true), /^Off\./);
});

test("a choice made while the server was asked is kept", async () => {
  const { computer } = world();
  const pc = computer("pc", ["mac"]);
  const mac = computer("mac", ["pc"]);
  mac.set("dark");
  await mac.syncAppearance();
  const round = pc.syncAppearance();
  pc.set("light");
  await round;
  assert.equal(pc.get(), "light");
  await pc.syncAppearance();
  await mac.syncAppearance();
  assert.deepEqual([pc.get(), mac.get()], ["light", "light"]);
});

test("the row names the other computer's theme, which only the user can pick", async () => {
  const { computer } = world();
  const pc = computer("pc", ["mac"]);
  const mac = computer("mac", ["pc"]);
  mac.theme("Nord");
  await mac.syncAppearance();
  await pc.syncAppearance();
  assert.match(pc.describe(true), /mac uses theme Nord\./);
});

test("late publishes cannot replace a newer scheme on the server", async () => {
  let saved: any;
  const store = { get: async () => saved, set: async (_: string, value: any) => { saved = value; } };
  const latest = { scheme: "dark", time: 3 };
  assert.deepEqual(await Promise.all([publishScheme(store, latest), publishScheme(store, { scheme: "light", time: 2 })]), [latest, latest]);
  await assert.rejects(publishScheme(store, { scheme: "unknown", time: 4 }));
  assert.deepEqual(saved, latest);
});

test("a computer on an older OPopencode is named, whatever was asked of it", async () => {
  const server = createServer((request, response) => {
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ type: request.url!.endsWith("/gone") ? "rpc.unavailable" : "rpc.method_not_found", message: "Unknown RPC method" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const old = { name: "buzzard", url: `http://127.0.0.1:${(server.address() as Json).port}`, token: "" };
  await assert.rejects(plugin(old, "scheme.get"), { message: "buzzard runs an older OPopencode. Run opencode plugin update there." });
  await assert.rejects(plugin(old, "gone", {}, 1000, 0), /buzzard doesn't have OPopencode/);
  server.close();
});
