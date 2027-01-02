import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { choose, isSafe, moveTools, remoteName } from "../src/move.ts";
import { evil, all, get, git, open, pair, put, unmoved, type Json } from "./move-setup.ts";

test("a folder that isn't a git project moves the conversation and says so", async () => {
  const { a, b, session, box } = await pair();
  const [mine, yours] = [join(box, "a", "notes"), join(box, "b", "notes")];
  put(mine, "x.txt", "x"); mkdirSync(yours);
  a.sessions.get(session)!.info.location.directory = mine; b.projects.push(yours);
  const moved = await a.moves.send(session, "there");
  assert.equal(moved.directory, yours);
  assert.match(moved.note, /Only the conversation moved/);
  assert.deepEqual([readdirSync(yours), open(b)], [[], [session]]);
});

test("another project there is refused", async () => {
  const setup = await pair();
  const other = join(setup.box, "b", "other");
  mkdirSync(other); git(other, "init", "-q"); put(other, "a", "a"); git(other, "add", "-A"); git(other, "commit", "-qm", "x");
  await unmoved(setup, () => setup.a.moves.send(setup.session, "there", other), /another project/);
  setup.b.projects = [other];
  await unmoved(setup, () => setup.a.moves.send(setup.session, "there"), /doesn't have the project app.*other/);
  await unmoved(setup, () => setup.a.moves.send(setup.session, "there", join(setup.box, "nowhere")), /no folder/);
});

test("a model and an agent that aren't there are named", async () => {
  const { a, session } = await pair();
  Object.assign(a.sessions.get(session)!.info, { model: { providerID: "acme", id: "big" }, agent: "pirate" });
  assert.match((await a.moves.send(session, "there")).note, /acme\/big.*pirate/);
});



for (const [what, entries] of Object.entries<[string, string, string][]>({
  "up and out": [["100644", "../escaped.txt", "x"]],
  "deep up and out": [["100644", "sub/../../escaped.txt", "x"]],
  "into .git": [["100644", ".git/hooks/post-checkout", "x"]],
  "into .GIT": [["100644", ".GIT/config", "x"]],
  "through a link it brings": [["120000", "link", ".."], ["100644", "link/escaped.txt", "x"]],
})) test(`a path that leads ${what} is refused and nothing is written`, async () => {
  const setup = await pair();
  const { a, b, here, there, session } = setup;
  const parcel = { ...evil(here, entries), sessions: [a.sessions.get(session)!], directory: there, prefix: "", notes: [] };
  await unmoved(setup, () => b.moves.receive(parcel), /Refused the path|git (fetch|read-tree|diff-tree)/);
  assert.ok(!existsSync(join(setup.box, "b", "escaped.txt")));
});

test("the other fields of a parcel are checked too", async () => {
  const setup = await pair();
  const { a, b, there, session } = setup;
  const good = { id: "a".repeat(36), sessions: [a.sessions.get(session)!], directory: there, prefix: "", notes: [], work: null };
  for (const bad of [{ id: "../../x" }, { sessions: [] }, { sessions: [{ info: { id: "../x" }, messages: [] }] }, { prefix: "../.." }, { work: { head: "--upload-pack=x", snapshot: "x", branch: null, bundle: "" } }, { work: { ...evil(setup.here, []).work, branch: "--force" } }])
    await unmoved(setup, () => b.moves.receive({ ...good, ...bad } as Json), /isn't a moved session|Refused/);
});

test("a linked folder there isn't written through", async (context) => {
  const { a, here, there, session, box } = await pair();
  const outside = join(box, "outside");
  mkdirSync(outside);
  try { symlinkSync(outside, join(there, "cache"), "junction"); } catch { return context.skip("no links here"); }
  put(there, ".git/info/exclude", "cache\n"); put(here, "cache/x.txt", "x");
  const moved = await a.moves.send(session, "there");
  assert.notEqual(moved.directory, there);
  assert.deepEqual([readdirSync(outside), get(moved.directory, "cache/x.txt").toString()], [[], "x"]);
});

test("links and exec bits arrive as they are", { skip: process.platform === "win32" }, async () => {
  const { a, here, there, session } = await pair();
  symlinkSync("../elsewhere", join(here, "link")); writeFileSync(join(here, "run.sh"), "x", { mode: 0o755 });
  await a.moves.send(session, "there");
  git(there, "add", "-A");
  assert.match(git(there, "ls-files", "-s", "link"), /^120000/);
  assert.match(git(there, "ls-files", "-s", "run.sh"), /^100755/);
});

test("too much is refused by name, and large-file pointers too", async () => {
  const setup = await pair();
  put(setup.here, "huge.iso", Buffer.alloc(101 * 1024 * 1024));
  await unmoved(setup, () => setup.a.moves.send(setup.session, "there"), /101 MB.*huge\.iso/);
  rmSync(join(setup.here, "huge.iso"));
  put(setup.here, ".gitattributes", "*.psd filter=lfs\n"); put(setup.here, "art.psd", "x");
  await unmoved(setup, () => setup.a.moves.send(setup.session, "there"), /LFS.*art\.psd/);
});

test("an agent's own session moves when its turn ends, and a failure is told", async () => {
  const { a, b, session } = await pair();
  const asked: Json[] = [];
  const told: string[] = [];
  const ctx = { permission: { assert: async (request: Json) => void asked.push(request) }, session: { synthetic: async ({ text }: Json) => void told.push(text) } };
  const [tool] = moveTools(ctx, a.moves);
  const call = { sessionID: session, agent: "build", messageID: "m", id: "c" };
  const until = async (done: () => boolean) => { for (let tries = 0; !done(); tries++) { assert.ok(tries < 200); await new Promise((next) => setTimeout(next, 50)); } };
  a.active.add(session);
  assert.match((await tool!.execute({ computer: "there", prompt: "go on" }, call)).content, /when your turn ends/);
  assert.deepEqual([asked[0].action, asked[0].resources], ["opopencode_computer", ["there"]]);
  await assert.rejects(tool!.execute({ computer: "there" }, call), /already moves/);
  await new Promise((done) => setTimeout(done, 700));
  assert.deepEqual([open(a), b.sessions.size], [[session], 0]);
  a.active.clear();
  await until(() => b.prompts.length > 0);
  assert.deepEqual([open(a), open(b), b.prompts], [[], [session], [{ sessionID: session, text: "go on", archived: undefined }]]);

  const back = moveTools(ctx, b.moves)[0]!;
  await back.execute({ computer: "here" }, call);
  b.inbox.push({});
  await until(() => told.length > 0);
  assert.match(told[0]!, /could not be moved to here.*message waiting/);
  assert.deepEqual(open(b), [session]);
});

test("one address has one name, without its sign-in", () => {
  for (const url of ["git@github.com:M4rocks/App.git", "https://me:secret@github.com/m4rocks/app", "ssh://git@github.com:22/m4rocks/app.git/", "https://github.com/m4rocks/app.git"]) assert.equal(remoteName(url), "github.com/m4rocks/app");
  for (const path of ["C:\\repos\\app", "C:/repos/app", "/srv/app.git", "../app", ""]) assert.equal(remoteName(path), null);
});

test("the project is found by its remote, then by its folder's name", () => {
  const place = (directory: string, remote: string | null) => ({ directory, name: directory.split("/").at(-1)!, remote });
  const all = [place("/x/app", "h/me/app"), place("/y/app", "h/you/app"), place("/z/renamed", "h/me/tool"), place("/z/notes", null)];
  const find = (name: string, remote: string | null, places = all) => choose(places, { name, remote }, "Studio").directory;
  assert.deepEqual([find("app", "h/me/app"), find("tool", "h/me/tool"), find("notes", null), find("notes", "h/new/notes")], ["/x/app", "/z/renamed", "/z/notes", "/z/notes"]);
  assert.throws(() => find("app", null), /several folders.*\/x\/app, \/y\/app/);
  assert.throws(() => find("app", "h/them/app"), /doesn't have the project app/);
  assert.equal(find("app", "h/me/app", [...all, place("/w/app-two", "h/me/app")]), "/x/app");
});

test("only paths inside the project are safe", () => {
  for (const path of ["a", "a/b.txt", ".gitignore", ".github/x", "a/..b", "...x"]) assert.ok(isSafe(path), path);
  for (const path of ["", "/a", "a//b", "../a", "a/..", "./a", ".git/x", "a/.GIT/x", ".git./x", "git~1/x", ".git::$INDEX_ALLOCATION/x", "a\\b", "C:/a", "c:x", "a/"]) assert.ok(!isSafe(path), path);
});
