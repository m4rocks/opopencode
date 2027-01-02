import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";

import { Skills } from "../src/skills.ts";
import { editJsonc, parseJsonc, share, Sync, validKey } from "../src/sync.ts";

const root = await mkdtemp(join(tmpdir(), "opopencode-sync-"));
after(() => rm(root, { recursive: true, force: true }));
let made = 0;

/** A computer with its own folders. `link` makes what it asks reach the other one through JSON, as on the wire. */
class Box {
  readonly folder = join(root, String(++made));
  readonly config = join(this.folder, "config");
  readonly data = join(this.folder, "data");
  other!: Box;
  readonly calls: string[] = [];
  readonly sync = new Sync(this.config, this.data, async (_, method, input) => {
    this.calls.push(method);
    const to = this.other.sync;
    const { keys, hashes, state, contents, more } = JSON.parse(JSON.stringify(input ?? {}));
    return JSON.parse(JSON.stringify(await (method === "sync.state" ? to.state() : method === "sync.content" ? to.content(keys, hashes) : to.apply(state, contents, more))));
  });
  async put(path: string, text: string, ageMinutes?: number) {
    const at = join(this.config, path);
    await mkdir(dirname(at), { recursive: true });
    await writeFile(at, text);
    if (ageMinutes === undefined) return;
    const time = new Date(Date.now() - ageMinutes * 60_000);
    await utimes(at, time, time);
    if (path.startsWith("skills/")) await utimes(dirname(at), time, time);
  }
  text(path: string) { return readFile(join(this.config, path), "utf8"); }
  has(path: string) { return existsSync(join(this.config, path)); }
  async settings(file = "opencode.jsonc") { return parseJsonc(await this.text(file)); }
  async drop(path: string) { await rm(join(this.config, path), { recursive: true }); }
  run() { return this.sync.run({ name: "other", url: `http://${this.folder}`, token: "" }); }
  async saved() { return JSON.parse(await readFile(join(this.data, "sync.json"), "utf8")); }
  async backups() { return (await readdir(join(this.data, "backups"), { recursive: true }).catch(() => [])).map((each) => each.replaceAll("\\", "/")); }
}
async function pair() {
  const [a, b] = [new Box(), new Box()];
  a.other = b; b.other = a;
  for (const box of [a, b]) await mkdir(box.config, { recursive: true });
  return [a, b] as const;
}
const json = (value: unknown) => JSON.stringify(value, null, 2);

test("a first link joins both computers, the newer file wins and nothing is deleted", async () => {
  const [a, b] = await pair();
  await a.put("AGENTS.md", "old rules", 60);
  await b.put("AGENTS.md", "new rules", 5);
  await a.put("skills/one/SKILL.md", "one", 5);
  await b.put("skills/two/SKILL.md", "two", 5);
  await b.put("skills/two/scripts/run.sh", "echo", 5);
  await a.put("agents/deep/helper.md", "helper", 5);
  await b.put("commands/go.md", "go", 5);
  await a.put("opencode.jsonc", json({ model: "x/old", mcp: { servers: { a: { type: "remote", url: "https://a.test" } } }, plugins: ["a-plugin"] }), 60);
  await b.put("opencode.json", json({ model: "x/new", mcp: { servers: { b: { type: "remote", url: "https://b.test" } } }, plugins: ["b-plugin"] }), 5);
  const report = await a.run();
  assert.deepEqual([report.received.deleted, report.sent.deleted, report.received.skipped, report.sent.skipped], [[], [], [], []]);
  for (const box of [a, b]) {
    assert.equal(await box.text("AGENTS.md"), "new rules");
    assert.equal(await box.text("skills/one/SKILL.md") + await box.text("skills/two/SKILL.md") + await box.text("skills/two/scripts/run.sh"), "onetwoecho");
    assert.equal(await box.text("agents/deep/helper.md") + await box.text("commands/go.md"), "helpergo");
  }
  for (const settings of [await a.settings(), await b.settings("opencode.json")]) {
    assert.equal(settings.model, "x/new");
    assert.deepEqual(Object.keys(settings.mcp.servers).sort(), ["a", "b"]);
    assert.deepEqual([...settings.plugins].sort(), ["a-plugin", "b-plugin"]);
  }
  assert.ok((await a.backups()).some((each) => each.endsWith("/AGENTS.md")), "the losing copy is kept");
});

test("a skill's record goes along, and with its skill", async () => {
  const [a, b] = await pair();
  const record = "skills/one/.opopencode-skill.json";
  await a.put("skills/one/SKILL.md", "one", 5);
  await a.put(record, json({ source: "o/r", commit: "a".repeat(40), files: { "SKILL.md": createHash("sha256").update("one").digest("hex") } }), 5);
  // One that came before records did gets its own.
  await b.put("skills/one/SKILL.md", "one", 5);
  await a.run();
  assert.equal(await b.text(record), await a.text(record));
  const again = await b.run();
  assert.deepEqual([again.received.changed, again.sent.changed, again.skipped], [[], [], []]);
  // An older OPopencode refuses a skill with such a file in it, so it is never part of one.
  assert.deepEqual(Object.keys((await a.sync.content(["skill/one"]))["skill/one"]), ["SKILL.md"]);
  await b.drop("skills/one");
  await a.run();
  // A folder left behind would keep the name taken.
  assert.equal(a.has("skills/one"), false);
  for (const key of ["file/skills/../.opopencode-skill.json", "file/.opopencode-skill.json", "file/skills/one/.opopencode-other", "file/skills/.git/.opopencode-skill.json", "file/skills/.hidden/.opopencode-skill.json", "file/skills/node_modules/.opopencode-skill.json"]) assert.equal(validKey(key), false, key);
});

test("the record of a skill that can't be shared stays with it", async () => {
  const [a, b] = await pair();
  const record = "skills/one/.opopencode-skill.json";
  await a.put("skills/one/SKILL.md", "one", 5);
  await a.put("skills/one/big.bin", "x".repeat(1024 * 1024 + 1), 5);
  await a.put(record, json({ source: "o/r" }), 5);
  const report = await a.run();
  assert.equal(b.has("skills/one"), false);
  assert.deepEqual(report.skipped.map((each) => each.key), ["skill/one"]);
  // Nor is it replaced by the record of other files.
  await b.put("skills/one/SKILL.md", "two", 9);
  await b.put(record, json({ source: "o/other" }), 9);
  await a.run();
  assert.match((await a.text(record))!, /o\/r/);
});

test("syncing again changes nothing, from either side", async () => {
  const [a, b] = await pair();
  await a.put("skills/one/SKILL.md", "one", 5);
  await a.put("opencode.jsonc", json({ model: "x/y", mcp: { servers: { s: { type: "remote", url: "https://s.test", headers: { A: "b" } } } }, plugins: ["p", "C:/here"] }));
  await b.put("opencode.jsonc", json({ share: "manual", mcp: { servers: { s: { type: "local", command: ["x", "--token", "abc"] } } } }), 9);
  await a.run();
  const before = [await a.text("opencode.jsonc"), await b.text("opencode.jsonc"), (await a.saved()).items, (await b.saved()).items];
  a.calls.length = 0;
  for (const box of [a, b, a]) {
    const { received, sent } = await box.run();
    assert.deepEqual([received.changed, received.deleted, sent.changed, sent.deleted], [[], [], [], []]);
    if (box === a) assert.deepEqual(sent.missing, ["mcp.servers.s.headers"]);
  }
  assert.deepEqual([await a.text("opencode.jsonc"), await b.text("opencode.jsonc"), (await a.saved()).items, (await b.saved()).items], before);
  assert.deepEqual(a.calls, ["sync.state", "sync.receive", "sync.state", "sync.receive"]);
});

test("later edits and deletions go both ways, with a backup", async () => {
  const [a, b] = await pair();
  await a.put("skills/one/SKILL.md", "one");
  await a.put("skills/one/extra.md", "extra");
  await a.put("agents/x.md", "x");
  await a.put("opencode.jsonc", json({ model: "x/y", share: "manual" }));
  await a.run();
  await b.put("skills/one/SKILL.md", "one, edited");
  await b.drop("skills/one/extra.md");
  await b.drop("agents/x.md");
  await b.put("opencode.jsonc", json({ share: "disabled" }));
  const { received } = await a.run();
  assert.deepEqual([await a.text("skills/one/SKILL.md"), a.has("skills/one/extra.md"), a.has("agents/x.md"), await a.settings()], ["one, edited", false, false, { share: "disabled" }]);
  assert.deepEqual(received.deleted.sort(), ["config/model", "file/agents/x.md"]);
  const kept = await a.backups();
  for (const path of ["skills/one/extra.md", "agents/x.md", "opencode.jsonc"]) assert.ok(kept.some((each) => each.endsWith(path)), path);
  await a.drop("skills/one");
  await a.run();
  assert.equal(b.has("skills/one"), false);
  // Making it again brings it back everywhere, even with an old date on the file.
  await b.put("skills/one/SKILL.md", "again", 600);
  await a.run();
  assert.equal(await a.text("skills/one/SKILL.md"), "again");
});

test("a deletion from before the first link never reaches the other computer's copy", async () => {
  const [a, b] = await pair();
  await a.put("skills/one/SKILL.md", "mine");
  await a.put("opencode.jsonc", json({ model: "x/y", share: "manual" }));
  await a.sync.state();
  await a.drop("skills/one");
  await a.put("opencode.jsonc", json({ share: "manual" }));
  await b.put("skills/one/SKILL.md", "theirs", 600);
  await b.put("opencode.jsonc", json({ model: "x/z" }), 600);
  const { sent } = await a.run();
  assert.deepEqual(sent.kept.sort(), ["config/model", "skill/one"]);
  await a.run();
  for (const box of [a, b]) assert.deepEqual([await box.text("skills/one/SKILL.md"), (await box.settings()).model], ["theirs", "x/z"]);
});

test("a wrong clock doesn't win for good", async () => {
  const [a, b] = await pair();
  await a.put("AGENTS.md", "first");
  await a.put("skills/one/SKILL.md", "one");
  await a.run();
  // As if this computer's clock were a day ahead when it made its last changes.
  const saved = await a.saved();
  for (const key of ["file/AGENTS.md", "skill/one"]) saved.items[key].time = Date.now() + 86_400_000;
  await writeFile(join(a.data, "sync.json"), JSON.stringify(saved));
  await a.run();
  await b.put("AGENTS.md", "second");
  await b.drop("skills/one");
  await a.run();
  await a.run();
  assert.deepEqual([await a.text("AGENTS.md"), await b.text("AGENTS.md"), a.has("skills/one"), b.has("skills/one")], ["second", "second", false, false]);
});

test("secrets and local plugins never leave, and each computer keeps its own", async () => {
  const [a, b] = await pair();
  const secret = "s3cr3t-of-a";
  await a.put("opencode.jsonc", json({
    plugins: ["shared", "C:/Users/a/plugin", "./near", "~/home", "file:///x", "-/abs", { package: "tuned", options: { apiKey: secret, mode: "fast" } }],
    mcp: { servers: {
      gh: { type: "local", command: ["gh-mcp"], environment: { GH: secret } },
      web: { type: "remote", url: "https://w.test", headers: { "X-Any": secret }, oauth: { client_id: "id", client_secret: secret } },
      flag: { type: "local", command: ["srv", "--api-key", secret] },
      query: { type: "remote", url: `https://q.test/?token=${secret}` },
    } },
    providers: { p: { env: ["P_API_KEY"], settings: { apiKey: secret, baseURL: "https://p.test" }, headers: { H: secret }, models: { m: { limit: { output: 5 } } } } },
    agents: { helper: { description: "Explains the basic key: value format" } },
    identities: { i: { client_secret: secret } },
  }));
  await b.put("opencode.jsonc", json({ plugins: ["D:/b/plugin"], mcp: { servers: { gh: { type: "local", command: ["old"], environment: { GH: "own-of-b" } }, flag: { type: "local", command: ["mine"] } } } }), 60);
  const wire: string[] = [];
  for (const box of [a, b]) for (const name of ["state", "content", "apply"] as const) { const real = (box.sync[name] as any).bind(box.sync); (box.sync as any)[name] = async (...input: any[]) => { const out = await real(...input); wire.push(JSON.stringify([input, out])); return out; }; }
  const { sent } = await a.run();
  assert.ok(!wire.join().includes(secret) && !wire.join().includes("own-of-b") && !wire.join().includes("a/plugin") && !wire.join().includes("b/plugin"), "nothing private is on the wire");
  const there = await b.settings();
  assert.deepEqual([...there.plugins].sort((x, y) => JSON.stringify(x) < JSON.stringify(y) ? -1 : 1), ["D:/b/plugin", "shared", { package: "tuned", options: { mode: "fast" } }]);
  assert.deepEqual(there.mcp.servers.gh, { type: "local", command: ["gh-mcp"], environment: { GH: "own-of-b" } });
  assert.deepEqual(there.mcp.servers.web, { type: "remote", url: "https://w.test", oauth: { client_id: "id" } });
  assert.deepEqual(there.mcp.servers.flag, { type: "local", command: ["mine"] });
  assert.equal(there.mcp.servers.query, undefined);
  assert.deepEqual(there.providers.p, { env: ["P_API_KEY"], settings: { baseURL: "https://p.test" }, models: { m: { limit: { output: 5 } } } });
  assert.equal(there.agents.helper.description, "Explains the basic key: value format");
  assert.deepEqual(sent.missing.sort(), ["identities.i.client_secret", "mcp.servers.query", "mcp.servers.web.headers", "mcp.servers.web.oauth.client_secret", "plugins.tuned.options.apiKey", "providers.p.headers", "providers.p.settings.apiKey"]);
  // A change on the other side leaves this computer's own secrets and paths as they were.
  there.mcp.servers.extra = { type: "remote", url: "https://e.test" };
  there.plugins = there.plugins.filter((each: unknown) => each !== "shared");
  await b.put("opencode.jsonc", json(there));
  await a.run();
  const here = await a.settings();
  assert.equal(JSON.stringify(here).split(secret).length - 1, 9);
  assert.equal(here.mcp.servers.extra.url, "https://e.test");
  assert.deepEqual(here.mcp.servers.flag.command, ["srv", "--api-key", secret]);
  assert.deepEqual(here.plugins.filter((each: unknown) => typeof each === "string"), ["C:/Users/a/plugin", "./near", "~/home", "file:///x", "-/abs"]);
  assert.deepEqual((await b.settings()).mcp.servers.flag.command, ["mine"]);
});

test("removing the last shared plugin syncs, and local ones stay", async () => {
  const [a, b] = await pair();
  await a.put("opencode.jsonc", json({ plugins: ["shared", "C:/a"] }));
  await b.put("opencode.jsonc", json({ plugins: ["D:/b"] }));
  await a.run();
  assert.deepEqual((await b.settings()).plugins, ["D:/b", "shared"]);
  await a.put("opencode.jsonc", json({ plugins: ["C:/a"] }));
  await a.run();
  assert.deepEqual((await b.settings()).plugins, ["D:/b"]);
  await a.put("opencode.jsonc", json({}));
  await a.run();
  await a.run();
  assert.deepEqual([(await b.settings()).plugins, (await a.settings()).plugins], [["D:/b"], undefined]);
});

test("with two config files, a removed list leaves each its own local plugins", async () => {
  const [a, b] = await pair();
  await a.put("opencode.jsonc", json({ plugins: ["shared", "C:/a"] }));
  await b.put("opencode.json", json({ plugins: ["D:/one"] }));
  await b.put("opencode.jsonc", json({ plugins: ["shared"] }));
  await a.run();
  await a.put("opencode.jsonc", json({}));
  await a.run();
  const plugins = async (name: string) => (await b.settings(name)).plugins;
  assert.deepEqual([await plugins("opencode.json"), await plugins("opencode.jsonc")], [["D:/one"], undefined]);
});

test("a plugin kept back for its password isn't named to the other computer", async () => {
  const [a] = await pair();
  await a.put("opencode.jsonc", json({ plugins: ["shared", "git+https://me:hunter2pass@example.com/plugin.git"] }));
  assert.doesNotMatch(JSON.stringify(await a.sync.state()), /hunter2pass/);
});

test("what may not arrive doesn't, and a config folder that went comes back", async () => {
  const [a, b] = await pair();
  await b.put("opencode.jsonc", json({ shell: "powershell" }));
  await b.put("agents/mine.md", "me");
  await a.put("agents/one.md", "one");
  await a.run();
  const item = { hash: "", size: 0, deleted: true, origin: "x", time: Date.now() + 1000 };
  const secret = "https://me:hunter2pass@example.com";
  const report = await b.sync.apply({ id: (await a.saved()).id, items: { "config/shell": item, "config/share": { ...item, deleted: false, hash: "y" } }, met: [], skipped: [] } as any, { "config/share": secret } as any);
  assert.deepEqual(await b.settings(), { shell: "powershell" });
  assert.deepEqual(report.skipped.map((each) => each.key).sort(), ["config/share", "config/shell"]);
  await rm(b.config, { recursive: true });
  await b.run();
  await a.run();
  assert.deepEqual([await a.text("agents/mine.md"), await b.text("agents/mine.md"), await b.text("agents/one.md")], ["me", "me", "one"]);
});

test("a config folder that went comes back whole when it takes several calls", async () => {
  const [a, b] = await pair();
  await a.put("opencode.jsonc", json({ model: "x/one" }));
  const names = Array.from({ length: 12 }, (_, at) => `agents/big${at}.md`);
  for (const name of names) await a.put(name, `${name} ${"words ".repeat(160_000)}`);
  await a.run();
  await rm(b.config, { recursive: true });
  await a.run();
  await a.run();
  assert.deepEqual(await b.settings(), { model: "x/one" });
  for (const name of names) assert.deepEqual([(await a.text(name))?.length, await b.text(name)], [(await a.text(name))!.length, await a.text(name)], name);
});

test("a server only this computer can have doesn't clear the other's", async () => {
  const [a, b] = await pair();
  await a.run();
  const own = { servers: { own: { command: ["run", "--header=X-Key: hunter2pass"] } } };
  await b.put("opencode.jsonc", json({ mcp: { servers: { b: { command: ["b"] } } } }));
  await new Promise((done) => setTimeout(done, 20));
  await a.put("opencode.jsonc", json({ mcp: own }));
  await a.run();
  await a.run();
  assert.ok((await b.settings()).mcp.servers.b);
  assert.ok((await a.settings()).mcp.servers.own);
});

test("a key in a skill keeps the skill here, and key files stay out of it", async () => {
  const [a, b] = await pair();
  await a.put("skills/leaky/SKILL.md", `use ghp_${"a1".repeat(15)}`);
  await a.put("skills/fine/SKILL.md", "fine");
  await a.put("skills/fine/.env", "A=1");
  await b.put("skills/fine/SKILL.md", "older", 60);
  await b.put("skills/fine/.env", "B=2", 60);
  const report = await a.run();
  assert.deepEqual(report.skipped.map((each) => each.key), ["skill/leaky"]);
  assert.deepEqual([b.has("skills/leaky"), await b.text("skills/fine/SKILL.md"), await b.text("skills/fine/.env")], [false, "fine", "B=2"]);
  await a.drop("skills/fine");
  await a.run();
  assert.deepEqual([b.has("skills/fine/SKILL.md"), await b.text("skills/fine/.env")], [false, "B=2"]);
});

test("another computer can't write outside the synced folders or send secrets and wrong content", async () => {
  for (const key of ["skill/..", "skill/a/b", "skill/a\\b", "skill/CON", "skill/x.", "file/../x.md", "file/agents/../../x.md", "file/agents/a:b.md", "file/agents/x.js", "file/opencode.json", "file//AGENTS.md", "config/__proto__", "other/x"]) assert.equal(validKey(key), false, key);
  const [a] = await pair();
  const item = { hash: "h", time: Date.now(), origin: "z", deleted: false, size: 1 };
  const send = (key: string, content: unknown) => a.sync.apply({ id: "z", met: [], items: { [key]: item } }, { [key]: content });
  for (const path of ["../../evil.md", "/evil", "C:/evil", "..\\evil", "a/../../evil", ".env"]) assert.match((await send("skill/x", { [path]: "AAAA" })).skipped[0]!.why, /isn't a path/, path);
  assert.match((await send("skill/x", { "SKILL.md": "AAAA" })).skipped[0]!.why, /changed on the way/);
  assert.match((await send("file/AGENTS.md", Buffer.alloc(1024 * 1024 + 1).toString("base64"))).skipped[0]!.why, /too large/);
  assert.match((await send("config/mcp", { servers: { x: { type: "remote", url: "https://x", headers: { A: "b" } } } })).skipped[0]!.why, /secret/);
  assert.match((await send("config/plugins", ["C:/evil"])).skipped[0]!.why, /local path/);
  assert.deepEqual(await readdir(a.config), []);
  await assert.rejects(a.sync.apply({ id: "z" }), /doesn't understand/);
});

test("links are neither followed nor taken for deletions", async () => {
  const [a, b] = await pair();
  await a.put("skills/one/SKILL.md", "one");
  await a.put("agents/x.md", "x");
  await a.run();
  const outside = join(a.folder, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "SKILL.md"), "outside");
  await a.drop("skills/one");
  await a.drop("agents");
  await symlink(outside, join(a.config, "skills", "one"), "junction");
  await symlink(outside, join(a.config, "agents"), "junction");
  await b.put("skills/one/SKILL.md", "changed");
  await b.put("agents/x.md", "changed");
  await symlink(outside, join(a.config, "skills", "linked"), "junction");
  const report = await a.run();
  assert.equal(b.has("skills/linked"), false);
  assert.deepEqual(report.received.skipped.map((each) => each.key).sort(), ["file/agents/x.md", "skill/one"]);
  await b.put("agents/new.md", "new");
  assert.match((await a.run()).received.skipped.find((each) => each.key === "file/agents/new.md")!.why, /link/);
  assert.deepEqual([await readdir(outside), await readFile(join(outside, "SKILL.md"), "utf8"), await b.text("skills/one/SKILL.md"), await b.text("agents/x.md")], [["SKILL.md"], "outside", "changed", "changed"]);
});

test("a broken or missing config deletes nothing and is left alone", async () => {
  const [a, b] = await pair();
  await a.put("opencode.jsonc", json({ model: "x/y" }));
  await a.put("agents/x.md", "x");
  await a.run();
  await a.put("opencode.jsonc", '{ "model": ');
  await b.put("opencode.jsonc", json({ model: "x/z" }));
  const { received, skipped } = await a.run();
  assert.deepEqual([received.skipped.map((each) => each.key), skipped[0]!.why], [["config/model"], "the config file has a syntax error"]);
  await a.drop("opencode.jsonc");
  await a.run();
  await rm(a.config, { recursive: true });
  await a.run();
  assert.deepEqual([await b.settings(), await b.text("agents/x.md")], [{ model: "x/z" }, "x"]);
});

test("a config saved by someone else during the sync isn't overwritten", async () => {
  const [a, b] = await pair();
  await a.put("opencode.jsonc", json({ model: "x/y", share: "manual" }));
  await a.run();
  await b.put("opencode.jsonc", json({ model: "x/z", share: "manual" }));
  const real = (a.sync as any).editConfig.bind(a.sync);
  (a.sync as any).editConfig = (...input: unknown[]) => { writeFileSync(join(a.config, "opencode.jsonc"), json({ model: "x/y", share: "disabled" })); return real(...input); };
  const { received } = await a.run();
  assert.deepEqual([received.changed, received.skipped.map((each) => each.key)], [[], ["config"]]);
  await a.run();
  for (const box of [a, b]) assert.deepEqual(await box.settings(), { model: "x/z", share: "disabled" });
});

test("a write cut short isn't passed on as the user's edit", async () => {
  const [a, b] = await pair();
  await a.put("skills/one/SKILL.md", "whole");
  await a.put("skills/one/more.md", "more");
  await a.run();
  await a.put("skills/one/SKILL.md", "whole, v2");
  await a.sync.state();
  // As if the app closed after writing one of the files.
  const saved = await b.saved();
  await writeFile(join(b.data, "sync.json"), JSON.stringify({ ...saved, pending: ["skill/one"] }));
  await b.drop("skills/one/more.md");
  await b.run();
  for (const box of [a, b]) assert.equal(await box.text("skills/one/SKILL.md") + await box.text("skills/one/more.md"), "whole, v2more");
  assert.deepEqual((await b.saved()).pending, []);
});

test("both computers syncing at once settle on the same thing", async () => {
  const [a, b] = await pair();
  for (const box of [a, b]) for (let at = 0; at < 8; at++) await box.put(`agents/${at}.md`, `${box === a}${at}`, box === a ? at : 7 - at);
  await Promise.all([a.run(), b.run(), a.run()]);
  await a.run();
  for (let at = 0; at < 8; at++) assert.equal(await a.text(`agents/${at}.md`), await b.text(`agents/${at}.md`));
});

test("comments and layout outside a changed setting stay", () => {
  const text = '{\r\n\t// my model\r\n\t"model": "a/b", // inline\r\n\t"url": "http://x//y", /* block , } */\r\n\t"list": [1, 2,], // end\r\n}\r\n';
  assert.equal(editJsonc(text, "model", "c/d"), text.replace("a/b", "c/d"));
  assert.equal(editJsonc(text, "url", undefined), '{\r\n\t// my model\r\n\t"model": "a/b", // inline\r\n\t /* block , } */\r\n\t"list": [1, 2,], // end\r\n}\r\n');
  const added = editJsonc(text, "new", { a: 1 });
  assert.ok(added.includes("// end") && added.includes("// my model"));
  assert.deepEqual(parseJsonc(added).new, { a: 1 });
  for (const before of ["{}", '{"a":1}', '{"a":1,}', '{ "a": 1 // note\n}', "\uFEFF{\n  \"a\": {\"b\": \"}\"}\n}\n"]) {
    assert.equal(parseJsonc(editJsonc(before, "z", [1])).z[0], 1, before);
    assert.equal("a" in parseJsonc(editJsonc(before, "a", undefined)), false, before);
  }
  assert.throws(() => parseJsonc("[1]"));
});

test("what counts as a secret", () => {
  const kept = (value: unknown) => share("x", value).held.length > 0 || typeof share("x", value).value === "symbol";
  for (const value of [{ apiKey: "a" }, { api_key: "a" }, { "access-token": "a" }, { password: 5 }, { url: "https://u:p@h" }, { a: `sk-${"abc1".repeat(6)}` }, { args: ["--token", "x"] }, { args: ["-e", "A=b"] }, { a: "0123456789abcdef0123456789abcdef" }, { Authorization: "Bearer x" }]) assert.ok(kept(value), JSON.stringify(value));
  for (const value of [{ model: "anthropic/claude-sonnet-4-5-20250929" }, { maxTokens: 5, preserve_recent_tokens: 1 }, { keys: true }, { plugin: "git+ssh://git@github.com/a/b.git" }, { template: "Explain the token: what it is" }, { env: ["OPENAI_API_KEY"] }]) assert.ok(!kept(value), JSON.stringify(value));
});

/** As if the app on a computer exited at its `at`th step: nothing after it happens there until it starts again. */
function mortal(boxes: readonly Box[], at: number) {
  let step = 0, dead = false;
  const undo: (() => void)[] = [];
  const wrap = (box: Box, name: string) => {
    const target = box.sync as any, real = target[name];
    target[name] = async (...input: unknown[]) => {
      if (dead || ++step === at) { dead = true; throw new Error("the app exited"); }
      return real.apply(target, input);
    };
    undo.push(() => { target[name] = real; });
  };
  for (const box of boxes) for (const name of ["ask", "save", "keep", "writeFiles", "writeConfig"]) wrap(box, name);
  return { restart: () => undo.forEach((each) => each()), died: () => dead };
}

test("a first link cut off half way, then started from the other side, loses neither computer's entries", async () => {
  const [a, b] = await pair();
  await a.put("opencode.jsonc", json({ mcp: { servers: { a: { type: "remote", url: "https://a.test" } } } }), 60);
  await b.put("opencode.jsonc", json({ mcp: { servers: { b: { type: "remote", url: "https://b.test" } } } }), 60);
  // A's user saves during the round, so A's merge waits; then the connection drops before A's settings reach B.
  const edit = (a.sync as any).editConfig.bind(a.sync);
  (a.sync as any).editConfig = (...input: unknown[]) => { writeFileSync(join(a.config, "opencode.jsonc"), json({ mcp: { servers: { a: { type: "remote", url: "https://a2.test" } } } })); return edit(...input); };
  const ask = (a.sync as any).ask;
  let received = 0;
  (a.sync as any).ask = async (...input: any[]) => { if (input[1] === "sync.receive" && ++received === 2) throw new Error("dropped"); return ask(...input); };
  await assert.rejects(a.run(), /dropped/);
  (a.sync as any).editConfig = edit; (a.sync as any).ask = ask;
  await b.run();
  await a.run();
  for (const box of [a, b]) assert.deepEqual(Object.keys((await box.settings()).mcp.servers).sort(), ["a", "b"]);
});

test("a computer whose config can't be read on the first link keeps its entries once it can", async () => {
  const [a, b] = await pair();
  await a.put("opencode.jsonc", json({ mcp: { servers: { a: { type: "remote", url: "https://a.test" } } } }), 5);
  await b.put("opencode.jsonc", "{ broken");
  await a.run();
  await b.put("opencode.jsonc", json({ mcp: { servers: { b: { type: "remote", url: "https://b.test" } } } }), 60);
  await a.run();
  await a.run();
  for (const box of [a, b]) assert.deepEqual(Object.keys((await box.settings()).mcp.servers).sort(), ["a", "b"]);
});

test("a deletion cut short is recovered, and the same name can be made again", async () => {
  const [a, b] = await pair();
  await a.put("skills/one/SKILL.md", "one");
  await a.put("agents/x.md", "x");
  await a.run();
  await b.drop("skills/one");
  await b.drop("agents/x.md");
  const real = (a.sync as any).writeFiles.bind(a.sync);
  let dead = false;
  const save = (a.sync as any).save.bind(a.sync);
  (a.sync as any).writeFiles = async (...input: unknown[]) => { await real(...input); dead = true; throw new Error("exit"); };
  (a.sync as any).save = async (saved: unknown) => { if (dead) throw new Error("exit"); return save(saved); };
  await a.run().catch(() => {});
  (a.sync as any).writeFiles = real; (a.sync as any).save = save;
  await a.run();
  assert.deepEqual([(await a.saved()).pending, a.has("agents/x.md"), a.has("skills/one")], [[], false, false]);
  await a.put("skills/one/SKILL.md", "back");
  await a.put("agents/x.md", "back");
  await a.run();
  assert.deepEqual([await b.text("skills/one/SKILL.md"), await b.text("agents/x.md")], ["back", "back"]);
});

test("a skill or file edited while a round runs isn't overwritten", async () => {
  const [a, b] = await pair();
  await a.put("skills/one/SKILL.md", "one");
  await a.put("agents/x.md", "x");
  await a.run();
  await b.put("skills/one/SKILL.md", "theirs");
  await b.put("agents/x.md", "theirs");
  const keep = (a.sync as any).keep.bind(a.sync);
  (a.sync as any).keep = async (backup: string, key: string) => { await keep(backup, key); await a.put(key === "skill/one" ? "skills/one/SKILL.md" : "agents/x.md", "mine, just now"); };
  const { received } = await a.run();
  (a.sync as any).keep = keep;
  assert.deepEqual([await a.text("skills/one/SKILL.md"), await a.text("agents/x.md"), received.changed], ["mine, just now", "mine, just now", []]);
  assert.deepEqual((await a.saved()).pending, []);
  await a.run();
  assert.deepEqual([await b.text("skills/one/SKILL.md"), await b.text("agents/x.md")], ["mine, just now", "mine, just now"]);
});

test("passwords written into a skill or agent keep it here and are reported; ordinary instructions travel", async () => {
  const [a, b] = await pair();
  const leaks = ["API_KEY=q7Rm2kPz9xWb4nTa", "password: Hunter2024x", "psql postgres://me:s3cretpw1@db/x", "curl -H 'Authorization: Bearer abc123def456ghi789'", "tool --token 9f8e7d6c5b4a39281706"];
  const fine = ["export GH_TOKEN=$TOKEN", "api_key: <your-api-key-1>", "token = await getToken(session)", "max_tokens: 200000", "secret: process.env.SECRET_V2", "Use --token \"$GITHUB_TOKEN\"", "password=xxxxxxxx1", "qpdf --password=secret123 --decrypt in.pdf", "commit 0123456789abcdef0123456789abcdef01234567", "key: params.sha256", "https://user:password@host is how a URL holds one"];
  for (const [at, text] of leaks.entries()) await a.put(`agents/leak${at}.md`, text);
  for (const [at, text] of fine.entries()) await a.put(`skills/fine${at}/SKILL.md`, text);
  const { skipped } = await a.run();
  assert.deepEqual(skipped.map((each) => each.key).sort(), leaks.map((_, at) => `file/agents/leak${at}.md`));
  assert.deepEqual([fine.filter((_, at) => !b.has(`skills/fine${at}/SKILL.md`)), b.has("agents")], [[], false]);
});

test("one report names what stayed back on either computer", async () => {
  const [a, b] = await pair();
  await a.put("skills/mine/SKILL.md", `ghp_${"a1".repeat(15)}`);
  await b.put("skills/theirs/SKILL.md", `ghp_${"b2".repeat(15)}`);
  const { skipped } = await a.run();
  assert.deepEqual(skipped, [{ key: "skill/mine", why: "SKILL.md holds what looks like a key" }, { key: "skill/theirs", why: "SKILL.md holds what looks like a key (on other)" }]);
});

test("the app exiting at any step of a round loses nothing", async () => {
  const server = (name: string) => ({ type: "remote", url: `https://${name}.test` });
  for (const first of [true, false]) {
    // Each step has computers of its own, so several run side by side.
    const exitAt = async (at: number) => {
      const [a, b] = await pair();
      await a.put("opencode.jsonc", json({ model: "x/y", mcp: { servers: { a: server("a") } } }), 60);
      await b.put("opencode.jsonc", json({ mcp: { servers: { b: server("b") } } }), 30);
      await a.put("skills/one/SKILL.md", "one", 60);
      await a.put("skills/gone/SKILL.md", "gone", 60);
      await b.put("skills/two/SKILL.md", "two", 60);
      await b.put("agents/x.md", "x", 60);
      if (!first) {
        await a.run();
        await b.drop("skills/gone");
        await b.put("skills/one/SKILL.md", "one, edited");
        await b.put("agents/new.md", "new");
        await a.put("agents/x.md", "x, edited");
      }
      const life = mortal([a, b], at);
      await a.run().catch(() => {});
      life.restart();
      for (const box of [b, a, b]) await box.run();
      const where = `first=${first}, step ${at}`;
      for (const box of [a, b]) {
        assert.equal(await box.text("skills/one/SKILL.md"), first ? "one" : "one, edited", where);
        assert.equal(await box.text("skills/two/SKILL.md"), "two", where);
        assert.equal(await box.text("agents/x.md"), first ? "x" : "x, edited", where);
        assert.equal(box.has("skills/gone/SKILL.md"), first, where);
        assert.deepEqual(Object.keys((await box.settings()).mcp.servers).sort(), ["a", "b"], where);
        assert.equal((await box.settings()).model, "x/y", where);
      }
      return life.died();
    };
    for (let at = 1; (await Promise.all(Array.from({ length: 8 }, (_, each) => exitAt(at + each)))).every(Boolean); at += 8);
  }
});

test("two links syncing at once lose nothing", async () => {
  const boxes = [new Box(), new Box(), new Box()];
  const [hub, b, c] = boxes as [Box, Box, Box];
  for (const [at, box] of boxes.entries()) {
    await mkdir(box.config, { recursive: true });
    await box.put(`agents/${at}.md`, String(at), 60);
    await box.put("opencode.jsonc", json({ mcp: { servers: { [`s${at}`]: { type: "remote", url: `https://${at}.test` } } } }), 60 - at);
  }
  b.other = hub; c.other = hub;
  const ask = (hub.sync as any).ask;
  (hub.sync as any).ask = async (computer: { name: string }, ...input: unknown[]) => { hub.other = computer.name === "b" ? b : c; return ask(computer, ...input); };
  const to = (name: "b" | "c") => hub.sync.run({ name, url: `http://${hub.folder}/${name}`, token: "" });
  await Promise.all([to("b"), to("c")]);
  for (const name of ["b", "c", "b"] as const) await to(name);
  for (const box of boxes) {
    assert.deepEqual(Object.keys((await box.settings()).mcp.servers).sort(), ["s0", "s1", "s2"]);
    assert.equal(await box.text("agents/0.md") + await box.text("agents/1.md") + await box.text("agents/2.md"), "012");
  }
});

test("the shell stays each computer's own, also where it isn't set", async () => {
  const [a, b] = await pair();
  await a.put("opencode.jsonc", json({ shell: "powershell", theme: "x" }));
  await a.run();
  assert.deepEqual(await b.settings(), { theme: "x" });
  await b.put("opencode.jsonc", json({ shell: "zsh", theme: "y" }));
  await b.run();
  assert.deepEqual(await a.settings(), { shell: "powershell", theme: "y" });
  assert.deepEqual(await b.settings(), { shell: "zsh", theme: "y" });
  // One with an older version of this plugin still sends it.
  await b.put("opencode.jsonc", "{}");
  const item = { hash: "h", time: Date.now() + 60_000, origin: "z", deleted: false, size: 1 };
  assert.match((await b.sync.apply({ id: "z", met: [], items: { "config/shell": item } }, { "config/shell": "powershell" })).skipped[0]!.why, /its own/);
  assert.deepEqual(await b.settings(), {});
});

test("a setting that changes while it is fetched isn't taken for the one the state named", async () => {
  const [a, b] = await pair();
  await b.put("opencode.json", json({ model: "p/original" }));
  const content = b.sync.content.bind(b.sync);
  b.sync.content = async (keys, hashes) => {
    b.sync.content = content;
    await b.put("opencode.json", json({ model: "p/passing" }));
    const found = await content(keys, hashes);
    await b.put("opencode.json", json({ model: "p/original" }));
    return found;
  };
  for (let round = 0; round < 3; round++) await a.run();
  assert.equal((await a.settings()).model, "p/original");
  assert.equal((await b.settings("opencode.json")).model, "p/original");
});

test("a backup that fails leaves later edits visible, and a file made meanwhile stays", async () => {
  const [a, b] = await pair();
  await a.put("AGENTS.md", "first");
  await a.run();
  await b.put("AGENTS.md", "second");
  await writeFile(join(a.data, "backups"), "in the way");
  assert.equal((await a.run()).received.skipped.length, 1);
  assert.deepEqual((await a.saved()).pending, []);
  await rm(join(a.data, "backups"));
  await a.put("AGENTS.md", "edited since");
  await a.run();
  assert.deepEqual([await a.text("AGENTS.md"), await b.text("AGENTS.md")], ["edited since", "edited since"]);

  const [c, d] = await pair();
  await d.put("AGENTS.md", "theirs");
  const write = (c.sync as any).writeFiles.bind(c.sync);
  (c.sync as any).writeFiles = async (...given: unknown[]) => { (c.sync as any).writeFiles = write; await c.put("AGENTS.md", "made just now"); return write(...given); };
  assert.deepEqual((await c.run()).received.changed, []);
  assert.equal(await c.text("AGENTS.md"), "made just now");
  assert.deepEqual((await c.saved()).pending, []);
});

test("a round with nothing new writes nothing, and two OpenCodes that start at once agree on one id", async () => {
  const [a, b] = await pair();
  await a.put("skills/one/SKILL.md", "one");
  await a.run(); await a.run();
  const file = join(a.data, "sync.json"), before = await stat(file);
  await a.run();
  assert.equal((await stat(file)).ino, before.ino);
  // The queue is shared in one process, so this goes past it, as another process would.
  const data = join(root, "twins");
  const ids = await Promise.all([1, 2, 3].map(() => (new Sync(b.config, data) as any).load().then((saved: { id: string }) => saved.id)));
  assert.equal(new Set(ids).size, 1);
});

test("a skill the user makes while one by its name arrives stays theirs, whichever file they wrote", async () => {
  const [a, b] = await pair();
  await b.put("skills/demo/a/first.md", "theirs");
  await b.put("skills/demo/SKILL.md", "theirs");
  const write = (a.sync as any).writeFiles.bind(a.sync);
  (a.sync as any).writeFiles = async (...given: unknown[]) => { (a.sync as any).writeFiles = write; await a.put("skills/demo/SKILL.md", "mine"); return write(given[0], Object.fromEntries(Object.entries(given[1] as object).sort(([x]) => (x === "SKILL.md" ? 1 : -1))), ...given.slice(2)); };
  assert.deepEqual((await a.run()).received.changed, []);
  assert.equal(await a.text("skills/demo/SKILL.md"), "mine");
  assert.deepEqual(await readdir(join(a.config, "skills", "demo")), ["SKILL.md"]);
  assert.deepEqual((await a.saved()).pending, []);
  for (let round = 0; round < 2; round++) await a.run();
  assert.equal(await a.text("skills/demo/SKILL.md"), "mine");
});

test("a value that another look noted in between isn't sent for the one that was asked for", async () => {
  const [a, b] = await pair();
  await b.put("opencode.json", json({ model: "p/original" }));
  const content = b.sync.content.bind(b.sync);
  b.sync.content = async (keys, hashes) => {
    b.sync.content = content;
    await b.put("opencode.json", json({ model: "p/passing" }));
    await b.sync.state();
    const found = await content(keys, hashes);
    await b.put("opencode.json", json({ model: "p/original" }));
    return found;
  };
  for (let round = 0; round < 3; round++) await a.run();
  assert.deepEqual([(await a.settings()).model, (await b.settings("opencode.json")).model], ["p/original", "p/original"]);
});

test("files made under a place that something arrives at stay", async () => {
  const [a, b] = await pair();
  await b.put("skills/demo/SKILL.md", "theirs");
  await b.put("commands/go.md", "theirs");
  await a.put("commands/go.md/mine.md", "mine");
  const look = (a.sync as any).look.bind(a.sync);
  (a.sync as any).look = async (saved: unknown, key: string) => { const found = await look(saved, key); if (key === "skill/demo") await a.put("skills/demo/mine.txt", "mine"); return found; };
  await a.run();
  assert.deepEqual([await a.text("commands/go.md/mine.md"), await a.text("skills/demo/mine.txt")], ["mine", "mine"]);

  // The same for a skill that is replaced: what came after its backup isn't in it.
  const [c, d] = await pair();
  await c.put("skills/demo/SKILL.md", "old", 5);
  await c.run();
  await d.put("skills/demo/SKILL.md", "new");
  const again = (c.sync as any).look.bind(c.sync);
  (c.sync as any).look = async (saved: unknown, key: string) => { const found = await again(saved, key); await c.put("skills/demo/late.txt", "mine"); return found; };
  await c.run();
  assert.deepEqual([await c.text("skills/demo/SKILL.md"), await c.text("skills/demo/late.txt")], ["new", "mine"]);
});

test("a file that is back by the time changes are sent isn't deleted over there", async () => {
  const [a, b] = await pair();
  await a.put("AGENTS.md", "rules", 5);
  await a.run();
  await a.drop("AGENTS.md");
  const apply = a.sync.apply.bind(a.sync);
  a.sync.apply = async (...given) => { await a.put("AGENTS.md", "rules"); return apply(...given); };
  await a.run();
  assert.equal(await b.text("AGENTS.md"), "rules");
});

test("a skill switched off during a sync stays off", async () => {
  const [a, b] = await pair();
  await a.put("opencode.json", json({ model: "p/old" }), 5);
  await a.run();
  await b.put("opencode.jsonc", json({ model: "p/new" }));
  const write = (a.sync as any).writeConfig.bind(a.sync);
  let toggled: Promise<unknown> | undefined;
  (a.sync as any).writeConfig = async (...given: unknown[]) => { toggled = new Skills({ config: a.config, home: a.folder }).toggle({ name: "math", scope: "global", on: false }); await new Promise((resolve) => setTimeout(resolve, 50)); return write(...given); };
  await a.run();
  await toggled;
  const now = await a.settings("opencode.json");
  assert.deepEqual([now.model, now.policies?.[0]?.resource], ["p/new", "math"]);
});

test("a file made in a skill just as an update brings one by that name stays, and so does the rest", async () => {
  const [a, b] = await pair();
  await a.put("skills/demo/SKILL.md", "old", 5);
  await a.put("skills/demo/notes/gone.md", "old", 5);
  await a.run();
  await b.put("skills/demo/SKILL.md", "new");
  await b.put("skills/demo/z.txt", "theirs");
  await b.drop("skills/demo/notes/gone.md");
  const late = (method: string, when: (...given: any[]) => boolean) => {
    const was = (a.sync as any)[method].bind(a.sync);
    (a.sync as any)[method] = async (...given: unknown[]) => { const found = await was(...given); if (when(...given)) { delete (a.sync as any)[method]; await a.put("skills/demo/z.txt", "mine"); } return found; };
  };
  const all = () => Promise.all(["SKILL.md", "notes/gone.md", "z.txt"].map((name) => a.text(`skills/demo/${name}`).catch(() => null)));
  // Before anything is written, and after the last look at what is there.
  for (const at of ["look", "files"]) {
    let looked = false;
    if (at === "look") late("look", () => true);
    else {
      const { writeFiles } = a.sync as any;
      (a.sync as any).writeFiles = (...given: unknown[]) => { looked = true; return writeFiles.apply(a.sync, given); };
      late("files", (place) => looked && place === "skills/demo");
    }
    await a.sync.apply(await b.sync.state(), await b.sync.content(["skill/demo"]));
    assert.deepEqual(await all(), ["old", "old", "mine"], at);
    await a.drop("skills/demo/z.txt");
  }
});
