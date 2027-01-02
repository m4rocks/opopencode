import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";

import { entriesFromTree, isSafeRelPath, locateSkillFiles, MAX_BYTES_PER_FILE, MAX_BYTES_PER_SKILL, MAX_FILES_PER_SKILL, parseFrontmatter, parseGitHubInput, Skills, type TreeEntry, validSource, validSkillName, skillTool } from "../src/skills.ts";
import { ToolServer } from "../src/mcp.ts";
import { parseJsonc, Sync } from "../src/sync.ts";

type Json = any;
const root = await mkdtemp(join(tmpdir(), "opopencode-skills-"));
after(() => rm(root, { recursive: true, force: true }));
let made = 0;
const REPO = "owner/repo";
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

/** A local copy of skills.sh, GitHub's ref advertisement, the tree API and raw.githubusercontent.com. */
const blobSha = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
class Fixture {
  readonly server = createServer((req, res) => void this.handle(req, res).catch((error) => { res.writeHead(500); res.end(String(error)); }));
  base = "";
  treeCalls = 0;
  head = "1".repeat(40);
  refs: Record<string, string> = {};
  catalog: Json[] = [];
  tree: TreeEntry[] = [];
  files = new Map<string, Buffer>();
  searchStatus = 200;
  refsStatus = 200;
  treeStatus = 200;
  truncated = false;
  limited = false;
  /** What `gh api` answers once the user is signed in. */
  signedIn: ((path: string) => Json) | null = null;

  static async start() {
    const fixture = new Fixture();
    await new Promise<void>((resolve) => fixture.server.listen(0, "127.0.0.1", resolve));
    const address = fixture.server.address() as Json;
    fixture.base = `http://127.0.0.1:${address.port}`;
    return fixture;
  }

  get roots() { return { skillsSh: this.base, github: this.base, api: this.base, raw: this.base }; }

  close() { this.server.closeAllConnections(); return new Promise<void>((resolve) => this.server.close(() => resolve())); }

  /** One skill package under `skills/<name>`, at `commit` (defaults to the current head). */
  publish(name: string, files: Record<string, string | Buffer> = {}, options: { commit?: string; description?: string } = {}) {
    if (options.commit) this.head = options.commit;
    this.tree = [];
    this.files.clear();
    const skillMd = `---\nname: ${name}\ndescription: ${options.description ?? `${name} helper`}\n---\n\n# ${name}\n`;
    for (const [rel, content] of Object.entries(Object.assign({ "SKILL.md": skillMd }, files))) {
      this.tree.push({ path: `skills/${name}/${rel}`, mode: "100644", type: "blob", sha: blobSha(Buffer.from(content as string)) });
      this.files.set(`skills/${name}/${rel}`, Buffer.isBuffer(content) ? content : Buffer.from(content));
    }
  }

  /** Several one-file skill packages under `skills/<name>`. */
  publishAll(names: string[]) {
    this.tree = [];
    this.files.clear();
    for (const name of names) {
      const skillMd = `---\nname: ${name}\ndescription: ${name} helper\n---\n\n# ${name}\n`;
      this.tree.push({ path: `skills/${name}/SKILL.md`, mode: "100644", type: "blob" });
      this.files.set(`skills/${name}/SKILL.md`, Buffer.from(skillMd));
    }
  }

  async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    if (this.limited && path.startsWith("/repos/")) { res.writeHead(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 600) }); res.end(); return; }
    if (path === "/api/skills/all-time/0" || path === "/api/search") {
      if (this.searchStatus !== 200) { res.writeHead(this.searchStatus); res.end("no"); return; }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ skills: this.catalog }));
      return;
    }
    if (path === `/${REPO}/info/refs`) {
      if (this.refsStatus !== 200) { res.writeHead(this.refsStatus); res.end("no"); return; }
      const pkt = (text: string) => `${(Buffer.byteLength(text) + 4).toString(16).padStart(4, "0")}${text}`;
      res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
      const refs = Object.assign({ "refs/heads/main": this.head }, this.refs);
      const records = Object.entries(refs).map(([name, oid]) => pkt(`${oid} ${name}\n`)).join("");
      res.end(`${pkt("# service=git-upload-pack\n")}0000${pkt(`${this.head} HEAD\0multi_ack\n`)}${records}0000`);
      return;
    }
    if (path.startsWith(`/repos/${REPO}/git/trees/`)) {
      this.treeCalls++;
      if (this.treeStatus !== 200) { res.writeHead(this.treeStatus); res.end("no"); return; }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ sha: path.slice(path.lastIndexOf("/") + 1), tree: this.tree, truncated: this.truncated }));
      return;
    }
    if (path.startsWith(`/${REPO}/`)) {
      const parts = path.slice(1).split("/").map(decodeURIComponent);
      if (parts.length < 4) { res.writeHead(404); res.end(); return; }
      const repoPath = parts.slice(3).join("/");
      const bytes = this.files.get(repoPath);
      if (bytes === undefined) { res.writeHead(404); res.end("missing"); return; }
      res.writeHead(200, { "content-length": String(bytes.length) });
      res.end(bytes);
      return;
    }
    res.writeHead(404);
    res.end();
  }
}

async function setup() {
  const fixture = await Fixture.start();
  const folder = join(root, String(++made));
  const config = join(folder, "config");
  const project = join(folder, "project");
  await mkdir(config, { recursive: true });
  await mkdir(project, { recursive: true });
  // A repository of its own: the search for skills above a project stops there, short of this computer's real ones.
  await mkdir(join(project, ".git"));
  const home = join(folder, "home");
  const skills = new Skills({ config, project, home, roots: fixture.roots, gh: async (path) => { if (!fixture.signedIn) throw new Error("not signed in"); return fixture.signedIn(path); } });
  const entry = (name: string) => ({ source: REPO, skillId: name, name, installs: 1234, isOfficial: false });
  return { fixture, folder, config, project, home, skills, entry };
}

const json = (value: unknown) => JSON.stringify(value, null, 2);

test("frontmatter and safe paths", () => {
  assert.deepEqual(parseFrontmatter("---\nname: x\ndescription: >-\n  one\n  two\n---\nbody"), ["x", "one two"]);
  assert.deepEqual(parseFrontmatter("\ufeff---\nname: 'a'\ndescription: \"b: c\"\n---"), ["a", "b: c"]);
  assert.deepEqual(parseFrontmatter("no frontmatter"), [null, null]);
  for (const path of ["/abs", "../evil", "a/../../evil", "C:/evil", "a\\b", "a//b", "", ".", "..", "a/./b", "CON", "a.", "a/b:c", "a?b"]) assert.equal(isSafeRelPath(path), false, path);
  for (const path of ["SKILL.md", "scripts/run.sh", "references/FORMAT.md", ".hidden"]) assert.equal(isSafeRelPath(path), true, path);
  for (const name of ["demo", "my-skill", "a.b_c-1"]) assert.equal(validSkillName(name), true, name);
  for (const name of ["", "..", "../x", "a/b", "a\\b", "CON", "a.", "-x", ".x"]) assert.equal(validSkillName(name), false, name);
  for (const source of [`${REPO}`, "a-b/c_d.e"]) assert.equal(validSource(source), true, source);
  for (const source of ["a", "a/b/c", "../x", "a/..", "https://x/y", "a /b", "a/b?"]) assert.equal(validSource(source), false, source);
});

test("search skills.sh with install counts and plain network errors", async (t) => {
  const { fixture, skills } = await setup();
  t.after(() => fixture.close());
  fixture.catalog = [
    { source: REPO, skillId: "demo", name: "demo", installs: 12345, isOfficial: true },
    { source: "../../evil", skillId: "bad", name: "bad", installs: 1 },
    { source: REPO, skillId: "../bad", name: "bad2", installs: 1 },
  ];
  const popular = await skills.catalog({});
  assert.deepEqual(popular.entries, [{ source: REPO, skillId: "demo", name: "demo", installs: 12345, isOfficial: true }]);
  const found = await skills.catalog({ query: "demo skill" });
  assert.equal(found.entries.length, 1);
  assert.equal(found.entries[0]!.installs, 12345);
  // A search never throws: it says why there is nothing.
  assert.match((await skills.catalog({ query: "d" })).empty!.title, /at least 2 characters/);
  assert.match((await skills.catalog({ query: "https://gitlab.com/a/b" })).empty!.title, /Only GitHub links/);
  fixture.catalog = [];
  assert.equal((await skills.catalog({ query: "nothing here" })).empty!.title, "Nothing on skills.sh for “nothing here”");
  fixture.searchStatus = 500;
  assert.equal((await skills.catalog({ query: "demo" })).empty!.title, "skills.sh answered HTTP 500");
  fixture.searchStatus = 200;
  await fixture.close();
  assert.deepEqual((await skills.catalog({})).empty, { title: "Couldn't reach skills.sh", hint: "Check your network connection and try again.", retry: true });
});

test("preview shows SKILL.md and the file list without writing files", async (t) => {
  const { fixture, config, project, skills, entry } = await setup();
  t.after(() => fixture.close());
  fixture.publish("demo", { "scripts/run.sh": "echo hi", "references/guide.md": "# guide" }, { description: "A demo skill" });
  const preview = await skills.preview({ entry: entry("demo") });
  assert.equal(preview.name, "demo");
  assert.equal(preview.commit, fixture.head);
  assert.equal(preview.description, "A demo skill");
  assert.match(preview.skillMd, /# demo/);
  assert.deepEqual(preview.files, ["SKILL.md", "references/guide.md", "scripts/run.sh"]);
  assert.deepEqual(await readdir(config), []);
  assert.deepEqual(await readdir(project), [".git"]);
  fixture.refsStatus = 500;
  await assert.rejects(skills.preview({ entry: entry("demo") }), /GitHub answered HTTP 500 for owner\/repo/);
  fixture.refsStatus = 200;
  await fixture.close();
  await assert.rejects(skills.preview({ entry: entry("demo") }), /Couldn't reach GitHub\. Check your network connection and try again\./);
});

test("install for everyone and for one project, record source and commit, and never run a script", async (t) => {
  const { fixture, folder, config, project, skills, entry } = await setup();
  t.after(() => fixture.close());
  const marker = join(folder, "ran");
  fixture.publish("demo", { "scripts/install.sh": `touch "${marker}"\necho hi`, "references/guide.md": "guide" }, { description: "A demo skill" });
  const installed = await skills.install({ entry: entry("demo"), scope: "global" });
  assert.equal(installed.name, "demo");
  assert.equal(installed.scope, "global");
  assert.equal(installed.source, REPO);
  assert.equal(installed.commit, fixture.head);
  assert.equal(installed.managed, true);
  assert.equal(existsSync(marker), false, "nothing in the package was run");
  const dir = join(config, "skills", "demo");
  const text = await readFile(join(dir, "SKILL.md"), "utf8");
  assert.match(text, /# demo/);
  assert.equal(await readFile(join(dir, "scripts", "install.sh"), "utf8"), `touch "${marker}"\necho hi`);
  const meta = JSON.parse(await readFile(join(dir, ".opopencode-skill.json"), "utf8"));
  assert.equal(meta.source, REPO);
  assert.equal(meta.commit, fixture.head);
  assert.equal(meta.files["SKILL.md"], sha(text));
  assert.equal(meta.files["scripts/install.sh"], sha(`touch "${marker}"\necho hi`));
  assert.deepEqual((await readdir(join(config, "skills"))).filter((name) => name.startsWith(".opopencode-")), []);

  assert.deepEqual(await skills.list({ project: null }), [{ name: "demo", description: "A demo skill", scope: "global", source: REPO, commit: fixture.head, managed: true, off: false, own: true, from: "" }]);

  await skills.install({ entry: entry("demo"), scope: "project", project });
  assert.match(await readFile(join(project, ".opencode", "skills", "demo", "SKILL.md"), "utf8"), /# demo/);
  // One per name, as OpenCode has it: the project's copy is the one used there.
  const all = await skills.list({ project });
  assert.deepEqual(all.map((each) => [each.name, each.scope]), [["demo", "project"]]);

  await assert.rejects(skills.install({ entry: entry("demo"), scope: "global" }), /already installed/);
  await assert.rejects(skills.install({ entry: entry("demo") }), /for everyone or for this project/);
});

test("updates move to the new commit and never overwrite local edits without force", async (t) => {
  const { fixture, config, skills, entry } = await setup();
  t.after(() => fixture.close());
  const first = "a".repeat(40), second = "b".repeat(40), third = "c".repeat(40);
  fixture.publish("demo", { "old.md": "old" }, { commit: first, description: "v1" });
  await skills.install({ entry: entry("demo"), scope: "global" });
  fixture.publish("demo", { "new.md": "new" }, { commit: second, description: "v2" });
  const checked = await skills.updates({ project: null });
  assert.deepEqual(checked.updates, [{ name: "demo", scope: "global", source: REPO, from: first, to: second }]);
  assert.deepEqual(checked.errors, []);
  const updated = await skills.update({ names: ["demo"], scope: "global" });
  assert.deepEqual([updated.updated, updated.unchanged, updated.conflicts, updated.failures], [["demo"], [], [], []]);
  const dir = join(config, "skills", "demo");
  assert.equal(await readFile(join(dir, "SKILL.md"), "utf8").then((text) => text.includes("# demo")), true);
  assert.equal(await readFile(join(dir, "new.md"), "utf8"), "new");
  assert.equal(existsSync(join(dir, "old.md")), false);
  assert.equal(JSON.parse(await readFile(join(dir, ".opopencode-skill.json"), "utf8")).commit, second);
  assert.deepEqual((await skills.update({ names: ["demo"], scope: "global" })).unchanged, ["demo"]);

  // A local edit is kept and reported until the caller asks again with force.
  const edited = "---\nname: demo\ndescription: mine\n---\n\n# edited\n";
  await writeFile(join(dir, "SKILL.md"), edited);
  fixture.publish("demo", { "newer.md": "newer" }, { commit: third, description: "v3" });
  const conflict = await skills.update({ names: ["demo"], scope: "global" });
  assert.deepEqual(conflict.conflicts, ["demo"]);
  assert.deepEqual(conflict.updated, []);
  assert.equal(await readFile(join(dir, "SKILL.md"), "utf8"), edited);
  assert.equal(JSON.parse(await readFile(join(dir, ".opopencode-skill.json"), "utf8")).commit, second);
  const forced = await skills.update({ names: ["demo"], scope: "global", force: true });
  assert.deepEqual(forced.updated, ["demo"]);
  assert.equal(await readFile(join(dir, "newer.md"), "utf8"), "newer");
  assert.equal(JSON.parse(await readFile(join(dir, ".opopencode-skill.json"), "utf8")).commit, third);
  // A file the user added is a local edit too.
  await writeFile(join(dir, "notes.md"), "mine");
  fixture.publish("demo", { "newer.md": "again" }, { commit: "d".repeat(40) });
  assert.deepEqual((await skills.update({ names: ["demo"], scope: "global" })).conflicts, ["demo"]);
});

test("a skill copied here without a record can be replaced, and then updates", async (t) => {
  const { fixture, config, skills, entry } = await setup();
  t.after(() => fixture.close());
  const dir = join(config, "skills", "demo");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), "mine");
  fixture.publish("demo", { "more.md": "more" }, { commit: "a".repeat(40) });
  assert.deepEqual((await skills.updates({ project: null })).updates, []);
  await assert.rejects(skills.install({ entry: entry("demo"), scope: "global" }), /already installed/);
  assert.equal(await readFile(join(dir, "SKILL.md"), "utf8"), "mine");
  assert.equal((await skills.install({ entry: entry("demo"), scope: "global", replace: true })).source, REPO);
  assert.equal(await readFile(join(dir, "more.md"), "utf8"), "more");
  // One with a source of its own is not replaced this way.
  await assert.rejects(skills.install({ entry: entry("demo"), scope: "global", replace: true }), /already installed/);
  fixture.publish("demo", { "more.md": "most" }, { commit: "b".repeat(40) });
  assert.equal((await skills.updates({ project: null })).updates.length, 1);
  assert.deepEqual((await skills.update({ names: ["demo"], scope: "global" })).updated, ["demo"]);
});

test("a source npx skills wrote down counts: the same files get a record, others an update that asks first", async (t) => {
  const { fixture, config, home, skills } = await setup();
  t.after(() => fixture.close());
  const [same, old] = [join(config, "skills", "same"), join(config, "skills", "old")];
  for (const dir of [same, old]) await mkdir(dir, { recursive: true });
  const lock = (names: string[], more: Json = {}) => writeFile(join(home, ".agents", ".skill-lock.json"), json({ version: 3, skills: Object.fromEntries(names.map((name) => [name, { source: REPO, sourceType: "github", skillPath: `skills/${name}/SKILL.md`, ...more }])) }));
  await mkdir(join(home, ".agents"), { recursive: true });
  const first = "a".repeat(40);
  fixture.publishAll(["same", "old"]);
  for (const each of fixture.tree) each.sha = blobSha(fixture.files.get(each.path)!);
  fixture.head = first;
  await writeFile(join(same, "SKILL.md"), fixture.files.get("skills/same/SKILL.md")!);
  await writeFile(join(old, "SKILL.md"), "older, or edited");

  // Nothing usable in it is no reason to fail.
  for (const text of ["", "{", "[]", json({ skills: { same: { source: "../x", sourceType: "github", skillPath: "SKILL.md" }, old: null } })]) {
    await writeFile(join(home, ".agents", ".skill-lock.json"), text);
    assert.deepEqual(await skills.updates({ project: null }), { updates: [], errors: [] }, text);
  }
  await lock(["same", "old"]);
  const before = fixture.treeCalls;
  assert.deepEqual(await skills.updates({ project: null }), { updates: [{ name: "old", scope: "global", source: REPO, from: "", to: first }], errors: [] });
  assert.equal(fixture.treeCalls - before, 1, "one list of files serves both skills");
  const record = JSON.parse(await readFile(join(same, ".opopencode-skill.json"), "utf8"));
  assert.deepEqual([record.source, record.commit, record.files], [REPO, first, { "SKILL.md": sha(await readFile(join(same, "SKILL.md"), "utf8")) }]);
  assert.equal(existsSync(join(old, ".opopencode-skill.json")), false);
  assert.deepEqual((await skills.update({ names: ["old"], scope: "global" })).conflicts, ["old"]);
  assert.equal(await readFile(join(old, "SKILL.md"), "utf8"), "older, or edited");
  assert.deepEqual((await skills.update({ names: ["old"], scope: "global", force: true })).updated, ["old"]);
  assert.match(await readFile(join(old, "SKILL.md"), "utf8"), /# old/);

  // The same but for a file of the user's own is not the same.
  await rm(join(same, ".opopencode-skill.json"));
  await writeFile(join(same, "notes.md"), "mine");
  assert.deepEqual((await skills.updates({ project: null })).updates.map((each) => each.name), ["same"]);
});

test("remove deletes an installed skill and refuses links", async (t) => {
  const { fixture, folder, config, skills, entry } = await setup();
  t.after(() => fixture.close());
  fixture.publish("demo", { "extra.md": "x" });
  await skills.install({ entry: entry("demo"), scope: "global" });
  const removed = await skills.remove({ name: "demo", scope: "global" });
  assert.deepEqual(removed, { name: "demo", scope: "global" });
  assert.equal(existsSync(join(config, "skills", "demo")), false);
  assert.deepEqual(await skills.list({ project: null }), []);
  await assert.rejects(skills.remove({ name: "demo", scope: "global" }), /No skill named/);
  const outside = join(folder, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "SKILL.md"), "outside");
  await symlink(outside, join(config, "skills", "linked"), "junction");
  await assert.rejects(skills.remove({ name: "linked", scope: "global" }), /is a link/);
  assert.equal(await readFile(join(outside, "SKILL.md"), "utf8"), "outside");
  // OpenCode follows the link, so the skill is listed, but not as one that can be removed.
  assert.deepEqual((await skills.list({ project: null })).map((each) => [each.name, each.own]), [["linked", false]]);
});

test("hostile paths, symlinks, missing files and size or count caps are refused cleanly", async (t) => {
  const { fixture, config, skills, entry } = await setup();
  t.after(() => fixture.close());
  const skillsRoot = join(config, "skills");
  const clean = async () => {
    assert.deepEqual((await readdir(skillsRoot).catch(() => [])).filter((name) => name.startsWith(".opopencode-")), []);
    assert.equal(existsSync(join(skillsRoot, "demo")), false);
  };
  const hostile = async (path: string, mode = "100644") => {
    fixture.publish("demo", { "ok.md": "ok" });
    fixture.tree.push({ path, mode, type: "blob" });
    fixture.files.set(path, Buffer.from("bad"));
  };
  for (const path of ["skills/demo/../evil.md", "skills/demo//etc/passwd", "skills/demo/C:/evil", "skills/demo/a\\b", "skills/demo/a?b"]) {
    await hostile(path);
    await assert.rejects(skills.install({ entry: entry("demo"), scope: "global" }), /Refusing unsafe file path/);
    await clean();
  }
  await hostile("skills/demo/link", "120000");
  await assert.rejects(skills.install({ entry: entry("demo"), scope: "global" }), /symbolic link/);
  await clean();

  fixture.publish("demo", { "extra.md": "x" });
  fixture.tree.push({ path: "skills/demo/ghost.md", mode: "100644", type: "blob" });
  await assert.rejects(skills.install({ entry: entry("demo"), scope: "global" }), /Downloading ghost\.md from GitHub answered HTTP 404/);
  await clean();

  fixture.publish("demo", Object.fromEntries(Array.from({ length: MAX_FILES_PER_SKILL }, (_, at) => [`file${at}.txt`, "x"])));
  await assert.rejects(skills.install({ entry: entry("demo"), scope: "global" }), new RegExp(`more than ${MAX_FILES_PER_SKILL} files`));
  await clean();

  fixture.publish("demo", { "big.bin": Buffer.alloc(MAX_BYTES_PER_FILE + 1) });
  await assert.rejects(skills.install({ entry: entry("demo"), scope: "global" }), /more than 1048576 bytes/);
  await clean();

  fixture.publish("demo", Object.fromEntries(Array.from({ length: Math.ceil(MAX_BYTES_PER_SKILL / MAX_BYTES_PER_FILE) + 1 }, (_, at) => [`big${at}.bin`, Buffer.alloc(MAX_BYTES_PER_FILE)])));
  await assert.rejects(skills.install({ entry: entry("demo"), scope: "global" }), /larger than 4 MiB/);
  await clean();

  fixture.publish("demo");
  fixture.truncated = true;
  await assert.rejects(skills.install({ entry: entry("demo"), scope: "global" }), /too large to list/);
  fixture.truncated = false;
  await clean();
});

test("per-project on/off writes OpenCode skill.use policies and preserves the project config", async (t) => {
  const { fixture, folder, project, skills, entry } = await setup();
  t.after(() => fixture.close());
  fixture.publish("demo", {}, { description: "A demo skill" });
  await skills.install({ entry: entry("demo"), scope: "global" });
  const configPath = join(project, "opencode.jsonc");
  const original = '{\n\t// keep this comment\n\t"model": "x/y",\n\t"policies": [{ "action": "tool.use", "resource": "shell:rm *", "effect": "deny" }]\n}\n';
  await writeFile(configPath, original);
  const off = await skills.toggle({ name: "demo", scope: "project", project, on: false });
  assert.deepEqual(off, { name: "demo", off: true });
  const afterOff = await readFile(configPath, "utf8");
  assert.ok(afterOff.includes("// keep this comment") && afterOff.includes('"model": "x/y"'));
  const document = parseJsonc(afterOff);
  assert.deepEqual(document.policies, [
    { action: "tool.use", resource: "shell:rm *", effect: "deny" },
    { action: "skill.use", resource: "demo", effect: "deny" },
  ]);
  assert.deepEqual((await skills.list({ project })).map((each) => each.off), [true]);
  const on = await skills.toggle({ name: "demo", scope: "project", project, on: true });
  assert.deepEqual(on, { name: "demo", off: false });
  assert.equal((await skills.list({ project })).map((each) => each.off)[0], false);
  assert.deepEqual(parseJsonc(await readFile(configPath, "utf8")).policies, [{ action: "tool.use", resource: "shell:rm *", effect: "deny" }]);

  // A project without a config gets one, and turning the last rule off drops the policies key.
  const fresh = join(folder, "fresh");
  await mkdir(fresh);
  await skills.toggle({ name: "demo", scope: "project", project: fresh, on: false });
  assert.deepEqual(parseJsonc(await readFile(join(fresh, "opencode.json"), "utf8")).policies, [{ action: "skill.use", resource: "demo", effect: "deny" }]);
  await skills.toggle({ name: "demo", scope: "project", project: fresh, on: true });
  assert.equal(parseJsonc(await readFile(join(fresh, "opencode.json"), "utf8")).policies, undefined);

  // A wildcard deny is overridden by an explicit allow for one skill.
  const wild = join(folder, "wild");
  await mkdir(wild);
  await writeFile(join(wild, "opencode.json"), json({ policies: [{ action: "skill.use", resource: "*", effect: "deny" }] }));
  await skills.toggle({ name: "demo", scope: "project", project: wild, on: true });
  assert.deepEqual(parseJsonc(await readFile(join(wild, "opencode.json"), "utf8")).policies, [
    { action: "skill.use", resource: "*", effect: "deny" },
    { action: "skill.use", resource: "demo", effect: "allow" },
  ]);

  // A broken project config is left alone.
  const broken = join(folder, "broken");
  await mkdir(broken);
  await writeFile(join(broken, "opencode.json"), '{ "policies": ');
  await assert.rejects(skills.toggle({ name: "demo", scope: "project", project: broken, on: false }), /isn't valid JSON/);
  assert.equal(await readFile(join(broken, "opencode.json"), "utf8"), '{ "policies": ');
});

test("reads GitHub URLs and owner/repo, keeping the folder from tree and blob links", () => {
  assert.deepEqual(parseGitHubInput("owner/repo"), { source: "owner/repo", path: "", fromUrl: false });
  assert.deepEqual(parseGitHubInput("owner/repo.git"), { source: "owner/repo", path: "", fromUrl: false });
  assert.deepEqual(parseGitHubInput("https://github.com/owner/repo"), { source: "owner/repo", path: "", fromUrl: true });
  assert.deepEqual(parseGitHubInput("https://www.github.com/owner/repo.git/"), { source: "owner/repo", path: "", fromUrl: true });
  assert.deepEqual(parseGitHubInput("github.com/owner/repo"), { source: "owner/repo", path: "", fromUrl: true });
  assert.deepEqual(parseGitHubInput("git@github.com:owner/repo.git"), { source: "owner/repo", path: "", fromUrl: true });
  assert.deepEqual(parseGitHubInput("https://github.com/owner/repo/tree/main/skills/demo"), { source: "owner/repo", ref: "main", path: "skills/demo", fromUrl: true });
  assert.deepEqual(parseGitHubInput("https://github.com/owner/repo/blob/main/skills/demo/SKILL.md"), { source: "owner/repo", ref: "main", path: "skills/demo/SKILL.md", fromUrl: true });
  assert.deepEqual(parseGitHubInput("https://raw.githubusercontent.com/owner/repo/main/skills/demo/SKILL.md"), { source: "owner/repo", ref: "main", path: "skills/demo/SKILL.md", fromUrl: true });
  for (const input of ["", "search words", "a/b/c", "https://gitlab.com/owner/repo", "https://github.com.evil.com/owner/repo", "https://github.com/owner", "https://github.com/owner/repo/tree/main/%2e%2e/evil", "https://github.com/owner/repo/tree/main/a%5Cb"]) assert.equal(parseGitHubInput(input), null, input);
});

test("catalog lists a repository's skills from owner/repo and URLs and keeps skills.sh search", async (t) => {
  const { fixture, skills } = await setup();
  t.after(() => fixture.close());
  fixture.publishAll(["other", "demo"]);
  const entries = [
    { source: REPO, skillId: "demo", name: "demo", installs: 0, isOfficial: false },
    { source: REPO, skillId: "other", name: "other", installs: 0, isOfficial: false },
  ];
  assert.deepEqual(await skills.catalog({ query: REPO }), { repo: REPO, entries });
  assert.deepEqual((await skills.catalog({ query: "https://github.com/owner/repo" })).entries, entries);
  assert.deepEqual((await skills.catalog({ query: "https://github.com/owner/repo/tree/main/skills/demo" })).entries, [{ ...entries[0], ref: "main" }]);
  assert.deepEqual((await skills.catalog({ query: "https://github.com/owner/repo/blob/main/skills/other/SKILL.md" })).entries, [{ ...entries[1], ref: "main" }]);
  assert.equal((await skills.catalog({ query: "https://github.com/owner/repo/tree/main/skills/nope" })).empty!.title, "No skills at skills/nope in owner/repo");
  assert.equal(entriesFromTree(REPO, fixture.tree).length, 2);

  // A repository with a root skill and a nested skill keeps a folder URL pointed at just the nested one.
  fixture.tree.push({ path: "SKILL.md", mode: "100644", type: "blob" });
  fixture.files.set("SKILL.md", Buffer.from("---\nname: repo\ndescription: root\n---\n\n# root\n"));
  assert.deepEqual((await skills.catalog({ query: "https://github.com/owner/repo/tree/main/skills/demo" })).entries.map((entry) => entry.name), ["demo"]);
  assert.deepEqual((await skills.catalog({ query: "https://github.com/owner/repo/blob/main/SKILL.md" })).entries.map((entry) => entry.name), ["repo"]);
  assert.deepEqual(entriesFromTree(REPO, fixture.tree).map((entry) => entry.name), ["demo", "other", "repo"]);
  fixture.publishAll(["other", "demo"]);

  // A repository without skills says so, typed either way, even when a search would find something.
  fixture.tree = [];
  fixture.files.clear();
  fixture.catalog = [{ source: "someone/else", skillId: "found", name: "found", installs: 7 }];
  for (const query of ["https://github.com/owner/repo", REPO]) {
    assert.deepEqual((await skills.catalog({ query })).empty, { title: "owner/repo has no skills", hint: "A skill is a folder with a SKILL.md file. Try another repository, or search for what you need.", retry: false }, query);
  }
  // A missing or private one: a link says so; a bare "word/word" may have been a search.
  const missing = await skills.catalog({ query: "https://github.com/nobody/nothing" });
  assert.equal(missing.empty!.title, "Can't open nobody/nothing");
  assert.match(missing.empty!.hint, /gh auth login/);
  assert.deepEqual((await skills.catalog({ query: "ci/cd" })).entries.map((each) => each.name), ["found"]);
  fixture.catalog = [];
  assert.equal((await skills.catalog({ query: "ci/cd" })).empty!.title, "Can't open ci/cd");
  fixture.limited = true;
  const limited = (await skills.catalog({ query: "https://github.com/owner/repo" })).empty!;
  assert.equal(limited.title, "GitHub is limiting requests from this computer");
  assert.match(limited.hint, /^Try again in (10|11) minutes\.$/);
});

test("install repository installs all skills once, skips installed ones, and fails without leftovers", async (t) => {
  const { fixture, config, project, skills } = await setup();
  t.after(() => fixture.close());
  fixture.publishAll(["alpha", "beta"]);
  const added = await skills.installRepo({ source: "https://github.com/owner/repo", scope: "global" });
  assert.deepEqual(added.map((each) => each.name), ["alpha", "beta"]);
  assert.equal(added.every((each) => each.scope === "global" && each.source === REPO && each.commit === fixture.head && each.managed), true);
  assert.match(await readFile(join(config, "skills", "beta", "SKILL.md"), "utf8"), /# beta/);
  await assert.rejects(skills.installRepo({ source: REPO, scope: "global" }), /All skills from owner\/repo are already installed/);
  await assert.rejects(skills.installRepo({ source: REPO }), /for everyone or for this project/);
  await assert.rejects(skills.installRepo({ source: "https://gitlab.com/a/b", scope: "global" }), /Invalid GitHub repository/);
  await assert.rejects(skills.installRepo({ scope: "global" }), /Give a GitHub repository URL or owner\/repo/);

  const one = await skills.installRepo({ source: "https://github.com/owner/repo/tree/main/skills/alpha", scope: "project", project });
  assert.deepEqual(one.map((each) => each.name), ["alpha"]);
  const meta = JSON.parse(await readFile(join(project, ".opencode", "skills", "alpha", ".opopencode-skill.json"), "utf8"));
  assert.equal(meta.ref, "main");

  fixture.publishAll(["alpha", "beta", "gamma"]);
  assert.deepEqual((await skills.installRepo({ source: REPO, scope: "global" })).map((each) => each.name), ["gamma"]);

  // A name owned by something else stops the whole install before any skill is written.
  await mkdir(join(config, "skills", "conflict"));
  await writeFile(join(config, "skills", "conflict", "SKILL.md"), "mine");
  fixture.publishAll(["zeta", "conflict"]);
  await assert.rejects(skills.installRepo({ source: REPO, scope: "global" }), /already installed/);
  assert.equal(existsSync(join(config, "skills", "zeta")), false);

  // A failed download removes the skills already staged for this install.
  fixture.publishAll(["good", "bad"]);
  fixture.tree.push({ path: "skills/bad/ghost.md", mode: "100644", type: "blob" });
  await assert.rejects(skills.installRepo({ source: REPO, scope: "global" }), /Downloading ghost\.md from GitHub answered HTTP 404/);
  assert.equal(existsSync(join(config, "skills", "good")), false);
  assert.equal(existsSync(join(config, "skills", "bad")), false);
  assert.deepEqual((await readdir(join(config, "skills"))).filter((name) => name.startsWith(".opopencode-")), []);
});

test("URL branch refs carry through preview, install and updates", async (t) => {
  const { fixture, config, skills } = await setup();
  t.after(() => fixture.close());
  const feature = "e".repeat(40), next = "f".repeat(40);
  fixture.refs["refs/heads/feature"] = feature;
  fixture.publish("demo", { "a.md": "a" }, { description: "feature" });
  const found = await skills.catalog({ query: "https://github.com/owner/repo/tree/feature/skills/demo" });
  const [first] = found.entries;
  assert.equal(found.entries.length, 1);
  assert.equal(first!.ref, "feature");
  const preview = await skills.preview({ entry: first });
  assert.equal(preview.commit, feature);
  const installed = await skills.install({ entry: first, scope: "global" });
  assert.equal(installed.commit, feature);
  const metaPath = join(config, "skills", "demo", ".opopencode-skill.json");
  assert.equal(JSON.parse(await readFile(metaPath, "utf8")).ref, "feature");

  fixture.refs["refs/heads/feature"] = next;
  fixture.publish("demo", { "b.md": "b" }, { description: "feature 2" });
  const checked = await skills.updates({ project: null });
  assert.deepEqual(checked.updates, [{ name: "demo", scope: "global", source: REPO, from: feature, to: next }]);
  assert.deepEqual((await skills.update({ names: ["demo"], scope: "global" })).updated, ["demo"]);
  assert.equal(await readFile(join(config, "skills", "demo", "b.md"), "utf8"), "b");
  assert.equal(JSON.parse(await readFile(metaPath, "utf8")).commit, next);
  assert.equal(JSON.parse(await readFile(metaPath, "utf8")).ref, "feature");

  await assert.rejects(skills.preview({ entry: { ...first, ref: "missing" } }), /GitHub's owner\/repo has no missing\./);
});

test("a synced skill takes its record along, so that it can be updated on the other computer too", async (t) => {
  const { fixture, folder, config, skills, entry } = await setup();
  t.after(() => fixture.close());
  fixture.publish("demo", { "scripts/run.sh": "echo hi" }, { description: "A demo skill" });
  await skills.install({ entry: entry("demo"), scope: "global" });
  const other = join(folder, "other-config");
  const aData = join(folder, "a-data");
  const bData = join(folder, "b-data");
  const boxes: Record<string, { config: string; data: string; sync: Sync }> = {};
  const bridge = (from: string, to: string) => new Sync(boxes[from]!.config, boxes[from]!.data, async (_, method, input) => {
    const target = boxes[to]!.sync as Json;
    const body = JSON.parse(JSON.stringify(input ?? {}));
    const out = method === "sync.state" ? await target.state() : method === "sync.content" ? await target.content(body.keys) : await target.apply(body.state, body.contents);
    return JSON.parse(JSON.stringify(out));
  });
  boxes.a = { config, data: aData, sync: undefined as Json };
  boxes.b = { config: other, data: bData, sync: undefined as Json };
  await mkdir(other, { recursive: true });
  boxes.a.sync = bridge("a", "b");
  boxes.b.sync = bridge("b", "a");
  const report = await boxes.a.sync.run({ name: "other", url: "http://other", token: "" });
  assert.deepEqual(report.skipped.map((each) => each.key), []);
  assert.equal(await readFile(join(other, "skills", "demo", "SKILL.md"), "utf8").then((text) => text.includes("# demo")), true);
  assert.equal(await readFile(join(other, "skills", "demo", "scripts", "run.sh"), "utf8"), "echo hi");
  const there = new Skills({ config: other, home: join(folder, "other-home"), roots: fixture.roots });
  assert.deepEqual((await there.list({ project: null })).map((each) => [each.name, each.source, each.managed]), [["demo", REPO, true]]);
  fixture.publish("demo", { "scripts/run.sh": "echo more" }, { commit: "e".repeat(40) });
  assert.deepEqual((await there.update({ names: ["demo"], scope: "global" })).updated, ["demo"]);
  assert.equal(locateSkillFiles(REPO, fixture.tree, "demo")?.files.includes("SKILL.md"), true);
  // Updated there, it is up to date here as well.
  await boxes.b.sync.run({ name: "a", url: "http://a", token: "" });
  assert.equal(await readFile(join(config, "skills", "demo", "scripts", "run.sh"), "utf8"), "echo more");
  assert.deepEqual((await skills.update({ names: ["demo"], scope: "global" })).unchanged, ["demo"]);
});

const skillFile = async (folder: string, name: string, description: string, extra = "") => {
  await mkdir(join(folder, name), { recursive: true });
  await writeFile(join(folder, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n${extra}\n# ${name}\n`);
};

test("skills found elsewhere are listed once, named by folder, switched off globally and never deleted", async (t) => {
  const { fixture, config, project, home, skills, entry } = await setup();
  t.after(() => fixture.close());
  await skillFile(join(home, ".claude", "skills"), "shared", "from claude");
  await skillFile(join(home, ".agents", "skills"), "shared", "from agents");
  await skillFile(join(home, ".claude", "skills"), "only-claude", "claude only");
  await skillFile(join(project, ".agents", "skills"), "in-repo", "repo agents");
  await skillFile(join(config, "skill"), "only-claude", "mine wins");
  const listed = await skills.list({ project });
  assert.deepEqual(listed.map((each) => [each.name, each.description, each.scope, each.own, each.from]), [
    ["in-repo", "repo agents", "project", false, `${project.replaceAll("\\", "/")}/.agents/skills`],
    ["only-claude", "mine wins", "global", true, ""],
    ["shared", "from agents", "global", false, "~/.agents/skills"],
  ]);
  await assert.rejects(skills.remove({ name: "shared", scope: "global" }), /No skill named/);
  assert.equal(existsSync(join(home, ".agents", "skills", "shared", "SKILL.md")), true);

  await skills.toggle({ name: "shared", scope: "global", project, on: false });
  assert.deepEqual(parseJsonc(await readFile(join(config, "opencode.json"), "utf8")).policies, [{ action: "skill.use", resource: "shared", effect: "deny" }]);
  assert.equal(existsSync(join(project, "opencode.json")), false, "a global skill's switch stays out of the project");
  assert.equal((await skills.list({ project: null })).find((each) => each.name === "shared")!.off, true);
  await skills.toggle({ name: "shared", scope: "global", on: true });
  assert.equal((await skills.list({ project: null })).find((each) => each.name === "shared")!.off, false);
  // An old per-project "off" is undone by the same switch.
  await writeFile(join(project, "opencode.json"), json({ policies: [{ action: "skill.use", resource: "shared", effect: "deny" }] }));
  await skills.toggle({ name: "shared", scope: "global", project, on: true });
  assert.equal((await skills.list({ project })).find((each) => each.name === "shared")!.off, false);
  await assert.rejects(skills.toggle({ name: "*", on: false }), /Invalid skill name/);

  // Installing never goes through a linked folder.
  await rm(join(config, "skill"), { recursive: true });
  await symlink(join(home, ".agents"), join(config, "skills"), "junction");
  fixture.publish("demo");
  await skills.install({ entry: entry("demo"), scope: "global" });
  assert.equal(existsSync(join(config, "skill", "demo", "SKILL.md")), true);
  assert.equal(existsSync(join(home, ".agents", "demo")), false);
});

test("with OpenCode's list: what it has is shown, and a skill it dropped because it is off stays switchable", async () => {
  const folder = join(root, String(++made));
  const config = join(folder, "config"), home = join(folder, "home");
  await skillFile(join(config, "skills"), "mine", "my own");
  await skillFile(join(home, ".claude", "skills"), "unseen", "OpenCode doesn't read this one");
  const discover = async () => [
    { id: "mine", description: "my own", path: join(config, "skills", "mine", "SKILL.md"), content: "# mine" },
    { id: "opencode", description: "built in", path: "skill://opencode/SKILL.md", content: "# built in" },
    { id: "gone", description: "removed a moment ago", path: join(config, "skills", "gone", "SKILL.md"), content: "" },
  ];
  await writeFile(join(config, "opencode.jsonc"), json({ policies: [{ action: "skill.use", resource: "report", effect: "deny" }] }));
  const skills = new Skills({ config, home, discover });
  assert.deepEqual((await skills.list({})).map((each) => [each.name, each.own, each.from, each.off]), [
    ["mine", true, "", false], ["opencode", false, "OpenCode", false], ["report", false, "", true],
  ]);
  assert.equal((await skills.read({ name: "opencode" })).markdown, "# built in");
});

test("the skill tool lent to ACP agents lists OpenCode's skills on one line each and loads one with its files", async (t) => {
  const folder = join(root, String(++made));
  await skillFile(join(folder, "skills"), "demo", "Does demos");
  await writeFile(join(folder, "skills", "demo", "notes.md"), "n");
  const at = (id: string, more: Json = {}) => ({ id, description: `${id} things`, path: join(folder, "skills", "demo", "SKILL.md"), content: `# ${id}`, ...more });
  const listed = [at("demo", { description: "Does\n   demos " + "x".repeat(400) }), at("quiet", { autoinvoke: false }), at("denied")];
  const asked: Json[] = [];
  const tool = skillTool({
    skill: { list: async () => ({ data: listed }) },
    agent: { list: async () => ({ data: [{ id: "build", permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "skill", resource: "den*", effect: "deny" }] }] }) },
    permission: { assert: async (input: Json) => { if (input.resources[0] === "denied") throw new Error("Denied by rule"); asked.push(input); } },
  });
  const server = await ToolServer.start({ tools: () => [tool], context: async () => ({ sessionID: "s", agent: "build", messageID: "m", id: "c" }), agent: () => undefined, patience: 5000 });
  t.after(() => server.close());
  const rpc = async (method: string, params: Json) => (await (await fetch(server.entry.url, { method: "POST", headers: { authorization: server.entry.headers[0].value, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json() as Json).result;
  const description: string = (await rpc("tools/list", {})).tools.find((each: Json) => each.name === "skill").description;
  const lines = description.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(lines.length, 1, description);
  assert.match(lines[0]!, /^- demo: Does demos x+…$/);
  assert.ok(lines[0]!.length <= 215);
  const loaded = (await rpc("tools/call", { name: "skill", arguments: { id: "demo" } })).content[0].text;
  assert.match(loaded, /^<skill_content name="demo">/);
  assert.ok(loaded.includes("# demo") && loaded.includes(`Base directory for this skill: ${join(folder, "skills", "demo")}`) && loaded.includes(`<file>${join(folder, "skills", "demo", "notes.md")}</file>`), loaded);
  assert.equal(asked[0].action, "skill");
  // Not listed, but loadable when the user names it.
  assert.match((await rpc("tools/call", { name: "skill", arguments: { id: "quiet" } })).content[0].text, /# quiet/);
  const refused = await rpc("tools/call", { name: "skill", arguments: { id: "denied" } });
  assert.equal(refused.isError, true);
  assert.match((await rpc("tools/call", { name: "skill", arguments: { id: "off-one" } })).content[0].text, /turned off/);
});

test("a private repository opens with the user's own gh sign-in, byte for byte", async (t) => {
  const { fixture, config, skills } = await setup();
  t.after(() => fixture.close());
  const image = Buffer.from([0, 255, 128, 10]);
  fixture.publish("demo", { "a b.png": image });
  // GitHub's own answers to someone who isn't signed in.
  fixture.refsStatus = 401;
  fixture.treeStatus = 404;
  const files = new Map(fixture.files);
  fixture.files.clear();
  assert.equal((await skills.catalog({ query: "https://github.com/owner/repo" })).empty!.title, "Can't open owner/repo");
  fixture.signedIn = (path) => {
    if (path === "repos/owner/repo") return { default_branch: "main" };
    if (path === "repos/owner/repo/commits/main") return { sha: fixture.head };
    if (path === `repos/owner/repo/git/trees/${fixture.head}?recursive=1`) return { tree: fixture.tree };
    const file = /^repos\/owner\/repo\/contents\/(.+)\?ref=(.+)$/.exec(path);
    const bytes = file?.[2] === fixture.head ? files.get(decodeURIComponent(file[1]!)) : undefined;
    if (!bytes) throw new Error(`Not Found ${path}`);
    return { encoding: "base64", size: bytes.length, content: bytes.toString("base64") };
  };
  const found = await skills.catalog({ query: "https://github.com/owner/repo" });
  assert.deepEqual(found.entries.map((each) => each.name), ["demo"]);
  await skills.install({ entry: found.entries[0]!, scope: "global" });
  const [folder] = (await readdir(config)).filter((name) => name.startsWith("skill"));
  assert.deepEqual(await readFile(join(config, folder!, "demo", "a b.png")), image);
});

test("a skill that is a git project of its own is never replaced", async (t) => {
  const { fixture, config, skills, entry } = await setup();
  t.after(() => fixture.close());
  fixture.publish("demo", {}, { commit: "a".repeat(40) });
  await skills.install({ entry: entry("demo"), scope: "global" });
  const head = join(config, "skills", "demo", ".git", "HEAD");
  await mkdir(dirname(head));
  await writeFile(head, "mine");
  fixture.publish("demo", { "new.md": "new" }, { commit: "b".repeat(40) });
  for (const force of [false, true]) {
    const result = await skills.update({ names: ["demo"], scope: "global", force });
    assert.deepEqual([result.updated, result.failures.length], [[], 1]);
    assert.match(result.failures[0]!.error, /git project of its own/);
  }
  assert.equal(await readFile(head, "utf8"), "mine");
});

test("of two skills by one name, the one that is listed is removed", async (t) => {
  const { fixture, config, skills } = await setup();
  t.after(() => fixture.close());
  for (const folder of ["skills", "skill"]) { await mkdir(join(config, folder, "notes"), { recursive: true }); await writeFile(join(config, folder, "notes", "SKILL.md"), folder); }
  const shown = (await skills.read({ name: "notes" })).markdown.trim();
  await skills.remove({ name: "notes", scope: "global" });
  const left = (await skills.read({ name: "notes" })).markdown.trim();
  assert.deepEqual([shown, left].sort(), ["skill", "skills"]);
  await skills.remove({ name: "notes", scope: "global" });
  await assert.rejects(skills.remove({ name: "notes", scope: "global" }), /No skill named/);
});

test("switches from two project windows at once are both kept", async (t) => {
  const { fixture, config, home } = await setup();
  t.after(() => fixture.close());
  const names = ["a", "b", "c", "d"];
  await Promise.all(names.map((name) => new Skills({ config, home }).toggle({ name, scope: "global", on: false })));
  assert.deepEqual(JSON.parse(await readFile(join(config, "opencode.json"), "utf8")).policies.map((each: { resource: string }) => each.resource).sort(), names);
});
