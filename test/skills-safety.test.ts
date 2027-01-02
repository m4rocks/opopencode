// What an update, a replace or a sync of skills must never destroy or mix up.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile, rm, readFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { Skills } from "../src/skills.ts";
import { Sync, META } from "../src/sync.ts";

const put = async (path: string, value: string) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, value);
};
const text = (path: string) => readFile(path, "utf8");
const repo = "owner/repo";
const oid = "a".repeat(40);
const entry = { name: "demo", skillId: "demo", source: repo };
const ref = (source: string) => ({ ...entry, source });
const data = async (t: any) => {
  const root = await mkdtemp(join(tmpdir(), "opopencode-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "config"),
    home = join(root, "home"),
    dir = join(config, "skills", "demo");
  const skills = new Skills({ config, home });
  const stub: any = skills;
  const files: Record<string, string> = { "skills/demo/SKILL.md": "right" };
  stub.resolveRevision = async () => oid;
  stub.tree = async () => Object.entries(files).map(([path, body]) => ({ path, type: "blob", mode: "100644", sha: createHash("sha1").update(`blob ${body.length}\0${body}`).digest("hex") }));
  stub.file = async (source: string, commit: string, path: string) => ({ status: 200, body: Buffer.from(files[path]!) });
  const lock = async (skillPath = "skills/demo/SKILL.md") => put(join(home, ".agents", ".skill-lock.json"), JSON.stringify({ version: 3, skills: { demo: { source: repo, sourceType: "github", skillPath } } }));
  return { root, config, dir, skills, stub, files, lock };
};

test("updating a loose skill leaves unrelated folders alone", async (t) => {
  const { config, skills, lock } = await data(t);
  const original = join(config, "skills", "demo.md"),
    unrelated = join(config, "demo", "keep.txt");
  await put(original, "old");
  await put(unrelated, "unrelated");
  await lock();
  const input = { names: ["demo"], scope: "global" };
  const before = await skills.updates();
  const result = await skills.update(input);
  const accepted = result.conflicts.length ? await skills.update({ ...input, force: true }) : null;
  assert.ok(existsSync(unrelated));
});

test("replace a loose skill", async (t) => {
  const { config, skills } = await data(t);
  const original = join(config, "skills", "demo.md");
  await put(original, "old");
  const result = await skills.install({ entry, scope: "global", replace: true });
  assert.equal(existsSync(original), false);
});

test("npx skill uses the full skillPath", async (t) => {
  const { dir, skills, files, lock } = await data(t);
  await put(join(dir, "SKILL.md"), "right");
  files["packages/v2/skills/demo/SKILL.md"] = "right";
  files["skills/demo/SKILL.md"] = "wrong";
  await lock("packages/v2/skills/demo/SKILL.md");
  const before = await skills.updates();
  const result = await skills.update({ names: ["demo"], force: true });
  assert.equal(await text(join(dir, "SKILL.md")), "right");
});

test("one replace cannot clobber another finished install", async (t) => {
  const { dir, skills, stub } = await data(t);
  await put(join(dir, "SKILL.md"), "original");
  const pause = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  stub.file = async (source: string) => {
    if (source === repo) {
      entered.resolve();
      await pause.promise;
    }
    return { status: 200, body: Buffer.from(source) };
  };
  const slow = skills.install({ entry, scope: "global", replace: true });
  await entered.promise;
  await skills.install({ entry: ref("other/repo"), scope: "global", replace: true });
  await put(join(dir, "local.md"), "new notes");
  pause.resolve();
  const result = await slow.catch((err) => err.message);
  assert.ok(existsSync(join(dir, "local.md")));
});

test("same-scope duplicate name replaces the skill shown", async (t) => {
  const { config, dir, skills } = await data(t);
  await put(join(dir, "SKILL.md"), "first");
  await put(join(config, "skill", "demo", "SKILL.md"), "visible");
  assert.equal((await skills.read({ name: "demo" })).markdown, "visible");
  await skills.install({ entry, scope: "global", replace: true });
  assert.equal((await skills.read({ name: "demo" })).markdown, "right");
});
const record = (body: string) => JSON.stringify({ ...entry, commit: oid, files: { "SKILL.md": createHash("sha256").update(body).digest("hex") }, installedAt: 0 });

test("sync doesn't attach the losing copy's record to a different skill", async (t) => {
  const { config, root, dir, skills } = await data(t);
  const old = join(root, "other"),
    from = new Sync(old, join(root, "from")),
    to = new Sync(config, join(root, "to"));
  const oldDir = join(old, "skills", "demo");
  await put(join(oldDir, "SKILL.md"), "old sourced skill");
  await put(join(oldDir, META), record("old sourced skill"));
  for (const path of ["SKILL.md", META, ""]) await utimes(join(oldDir, path), 1000, 1000);
  await put(join(dir, "SKILL.md"), "different newer local skill");
  const state = await from.state();
  const result = await to.apply(state, await from.content(Object.keys(state.items)));
  assert.equal(existsSync(join(dir, META)), false);
});

test("sync won't reserve a skill name for a lone record", async (t) => {
  const { config, root, dir } = await data(t);
  const old = join(root, "other"),
    from = new Sync(old, join(root, "from")),
    to = new Sync(config, join(root, "to"));
  await put(join(old, "skills", "demo", META), record("missing"));
  const state = await from.state();
  assert.deepEqual(Object.keys(state.items), []);
  assert.equal(existsSync(dir), false);
});
