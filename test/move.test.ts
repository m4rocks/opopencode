import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { choose, isSafe, moveMethods, moveTools, Moves, remoteName } from "../src/move.ts";
import { ask } from "../src/computers.ts";

type Json = any;
const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "move-test-")));
const closers: (() => void)[] = [];
after(() => { for (const close of closers) close(); rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }); });

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (root: string, path: string, data: string | Buffer) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), data); };
const get = (root: string, path: string) => readFileSync(join(root, path));
/** Every file outside .git with its bytes, so "untouched" means all of it. */
const all = (root: string) => Object.fromEntries((readdirSync(root, { recursive: true, withFileTypes: true }))
  .filter((each) => each.isFile()).map((each) => join(each.parentPath, each.name).slice(root.length + 1).replaceAll("\\", "/")).filter((path) => !/^\.git(\/|$)/.test(path)).sort().map((path) => [path, get(root, path).toString("hex")]));
const state = (root: string) => JSON.stringify([all(root), git(root, "status", "--porcelain", "--untracked-files=all"), git(root, "rev-parse", "HEAD"), git(root, "worktree", "list"), git(root, "for-each-ref")]);

let count = 0;
const id = (kind: string) => `${kind}_${String(++count).padStart(12, "0")}ABCDEFGHIJKLMN`;
const said = (words: string) => ({ id: id("msg"), type: "user", text: words, time: { created: count } });

/** OpenCode as far as a move goes, with the rules its source has: an id is taken once, parents come first, deleting takes the subagents along. */
async function computer(name: string, linked: Map<string, Json>) {
  const sessions = new Map<string, { info: Json; messages: Json[] }>();
  const saved = new Map<string, Json>();
  const fake = { name, sessions, saved, projects: [] as string[], active: new Set<string>(), inbox: [] as Json[], shells: [] as Json[], jobs: [] as Json[], news: [] as Json[], choice: { auto: null as boolean | null, lock: false }, chosen: [] as Json[], unlockable: false, sides: [] as Json[], prompts: [] as Json[], calls: [] as string[], fail: (_call: string): void | "drop" | "deaf" | Promise<void> => {}, moves: null as unknown as Moves, home: mkdtempSync(join(scratch, `${name}-worktrees-`)), url: "" };
  const remove = (sessionID: string) => { sessions.delete(sessionID); for (const [child, { info }] of sessions) if (info.parentID === sessionID) remove(child); };
  const answer = async (method: string, url: URL, body: Json): Promise<[number, Json]> => {
    const path = url.pathname;
    const rpc = /^\/api\/rpc\/opopencode\/(.+)$/.exec(path)?.[1];
    if (rpc !== undefined) return moveMethods(fake.moves)[rpc]!(body.input).then((value) => [200, { output: { value } }], (error) => [200, { output: { error: error.message } }]);
    if (path === "/api/project") return [200, fake.projects.map((canonical) => ({ id: canonical, canonical }))];
    if (path === "/api/model") return [200, { data: [{ providerID: "openai", id: "gpt" }] }];
    if (path === "/api/agent") return [200, { data: [{ id: "build" }] }];
    if (path === "/api/worktree/refresh") return [204, null];
    if (path === "/api/session/active") return [200, { data: Object.fromEntries([...fake.active].map((each) => [each, {}])) }];
    if (path === "/api/shell") return [200, { data: fake.shells }];
    if (path === "/api/experimental/job") return [200, { data: fake.jobs }];
    if (path === "/api/session") return [200, { data: [...sessions.values()].map((each) => each.info).filter((info) => info.parentID === url.searchParams.get("parentID")) }];
    if (path === "/api/experimental/session/import") {
      if (typeof body.info.location?.directory !== "string") return [400, { message: "Missing key" }];
      if (sessions.has(body.info.id)) return [409, { message: `Session already exists: ${body.info.id}` }];
      const taken = new Set([...sessions.values()].flatMap((each) => each.messages.map((message) => message.id)));
      if (body.messages.some((message: Json) => taken.has(message.id))) return [409, { message: "Session messages already exist" }];
      if (body.info.parentID && !sessions.has(body.info.parentID)) return [404, { message: "no parent" }];
      sessions.set(body.info.id, structuredClone({ info: { ...body.info, projectID: "p", location: body.location }, messages: body.messages }));
      return [200, { data: body.info }];
    }
    const [, sessionID, what] = /^\/api\/(?:experimental\/)?session\/(\w+)(?:\/(\w+))?$/.exec(path)!;
    const session = sessions.get(sessionID!);
    if (session === undefined) return [404, { _tag: "SessionNotFoundError" }];
    if (what === "export") return [200, { data: session }];
    if (what === "inbox") return [200, { data: fake.inbox.filter((each) => (each.sessionID === undefined ? !session.info.parentID : each.sessionID === sessionID)) }];
    if (what === "synthetic") { fake.news.push({ sessionID, ...body }); return [200, { data: {} }]; }
    if (what === "side") return [200, { data: fake.sides }];
    if (what === "prompt") { fake.prompts.push({ sessionID, text: body.text, archived: session.info.time.archived }); return [200, {}]; }
    if (method === "DELETE") { remove(sessionID!); return [204, null]; }
    if (method === "PATCH") { if (body.archived) session.info.time.archived ??= 1; else delete session.info.time.archived; return [204, null]; }
    return [200, { data: session.info }];
  };
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const part of request) text += part;
    const url = new URL(request.url!, "http://x");
    const call = `${request.method} ${url.pathname}`;
    fake.calls.push(call);
    try {
      const broken = await fake.fail(call);
      if (broken === "deaf") return void request.socket.destroy();
      const [status, value] = await answer(request.method!, url, text === "" ? null : JSON.parse(text));
      if (broken === "drop") return void request.socket.destroy();
      response.writeHead(status, { "content-type": "application/json" });
      response.end(value === null ? "" : JSON.stringify(value));
    } catch (error) { response.writeHead(500); response.end(String(error)); }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  closers.push(() => { server.closeAllConnections(); server.close(); });
  fake.url = `http://127.0.0.1:${(server.address() as Json).port}`;
  linked.set(name, { name, url: fake.url, token: "t" });
  fake.moves = new Moves({
    computers: { named: async (wanted) => { const found = linked.get(wanted); if (!found) throw new Error(`No linked computer is called ${wanted}`); return found; } },
    store: { get: async (key) => structuredClone(saved.get(key)), set: async (key, value) => void saved.set(key, structuredClone(value)) },
    own: (method, path, body) => ask({ name: "OpenCode", url: fake.url, token: "t" }, method, path, body),
    worktrees: fake.home, patience: 0,
    choice: async () => fake.choice, choose: async (sessionID, choice) => { if (choice.lock && fake.unlockable) throw new Error("it is not supported there"); fake.chosen.push([sessionID, choice]); },
  });
  return fake;
}
type Fake = Awaited<ReturnType<typeof computer>>;

const binary = Buffer.from(Array.from({ length: 3000 }, (_, at) => (at * 7) % 256));

/** Two computers with clones of one project, and a session in the first. */
async function pair() {
  const box = mkdtempSync(join(scratch, "case-"));
  const [origin, here, there] = [join(box, "origin.git"), join(box, "a", "app"), join(box, "b", "app")];
  git(box, "init", "-q", "--bare", "-b", "main", origin);
  mkdirSync(here, { recursive: true });
  git(here, "init", "-q", "-b", "main");
  for (const [key, value] of [["core.autocrlf", "false"], ["core.filemode", process.platform === "win32" ? "false" : "true"]]) git(here, "config", key!, value!);
  put(here, "keep.txt", "keep\n"); put(here, "edit.txt", "one\n"); put(here, "gone.txt", "bye\n"); put(here, "sub/deep.txt", "deep\n"); put(here, ".gitignore", ".env\n"); put(here, "logo.bin", binary);
  git(here, "add", "-A"); git(here, "commit", "-qm", "first"); git(here, "remote", "add", "origin", origin); git(here, "push", "-q", "origin", "main");
  git(box, "-c", "core.autocrlf=false", "clone", "-q", origin, there); git(there, "config", "core.autocrlf", "false");
  const linked = new Map<string, Json>();
  const [a, b] = [await computer("here", linked), await computer("there", linked)];
  a.projects = [here]; b.projects = [there];
  const session = id("ses");
  a.sessions.set(session, { info: { id: session, title: "Work", agent: "build", model: { providerID: "openai", id: "gpt" }, time: { created: 1, updated: 2 }, location: { directory: here } }, messages: [said("one"), said("two")] });
  return { a, b, here, there, session, box };
}
/** Every kind of change at once. */
function change(here: string) {
  put(here, "edit.txt", "one\ntwo\n"); put(here, "new dir/añadido.txt", "new\n"); put(here, "raw.bin", Buffer.concat([binary, binary])); put(here, "logo.bin", Buffer.from([0, 1, 2, 255, 0]));
  put(here, "crlf.txt", "a\r\nb\r\n"); rmSync(join(here, "gone.txt")); put(here, ".env", "SECRET=1");
  put(here, "staged.sh", "#!/bin/sh\n"); git(here, "add", "staged.sh"); git(here, "update-index", "--chmod=+x", "staged.sh");
  put(here, "staged.sh", "#!/bin/sh\necho later\n");
}
const open = (fake: Fake) => [...fake.sessions.values()].filter((each) => each.info.time.archived === undefined).map((each) => each.info.id);
const texts = (fake: Fake, session: string) => fake.sessions.get(session)?.messages.map((each) => each.text);

test("a clean clone at the same commit gets every uncommitted change, staged ones staged", async () => {
  const { a, b, here, there, session } = await pair();
  change(here);
  const before = state(here);
  const moved = await a.moves.send(session, "there");
  assert.deepEqual([moved.computer, moved.directory, moved.sessionID, moved.note], ["there", there, session, ""]);
  const { ".env": _, ...sent } = all(here);
  assert.deepEqual(all(there), sent);
  assert.equal(git(there, "status", "--porcelain", "--untracked-files=all"), git(here, "status", "--porcelain", "--untracked-files=all"));
  assert.match(git(there, "ls-files", "-s", "staged.sh"), /^100755/);
  assert.equal(git(there, "show", ":staged.sh"), "#!/bin/sh");
  assert.deepEqual([open(a), open(b), texts(b, session), a.sessions.has(session)], [[], [session], ["one", "two"], false]);
  // The files here stay as they were, and no helper refs are left on either side.
  assert.equal(state(here), before);
  assert.equal(git(there, "for-each-ref", "refs/opopencode"), "");
});

test("unpushed commits go along, and a folder inside the project stays that folder", async () => {
  const { a, b, here, there, session } = await pair();
  put(here, "extra.txt", "committed\n"); git(here, "add", "-A"); git(here, "commit", "-qm", "unpushed"); put(here, "edit.txt", "dirty\n");
  a.sessions.get(session)!.info.location.directory = join(here, "sub");
  const before = state(there);
  const moved = await a.moves.send(session, "there");
  const root = git(moved.directory, "rev-parse", "--show-toplevel");
  assert.equal(realpathSync(moved.directory), realpathSync(join(root, "sub")));
  assert.notEqual(realpathSync(root), realpathSync(there));
  assert.equal(git(root, "log", "-1", "--format=%s"), "unpushed");
  assert.equal(get(root, "edit.txt").toString(), "dirty\n");
  // `main` there is at another commit, so it keeps its place and the work is on a branch of its own.
  assert.match(git(root, "branch", "--show-current"), /^main-\w{6}$/);
  assert.match(moved.note, /worktree of its own/);
  assert.equal(JSON.stringify(all(there)), JSON.stringify(JSON.parse(before)[0]));
  assert.equal(git(there, "rev-parse", "main"), JSON.parse(before)[2]);
  assert.deepEqual(open(b), [session]);
});

test("a commit that was pushed is fetched there, on its own branch", async () => {
  const { a, here, session } = await pair();
  git(here, "checkout", "-qb", "feature"); put(here, "f.txt", "f\n"); git(here, "add", "-A"); git(here, "commit", "-qm", "f"); git(here, "push", "-q", "origin", "feature");
  const moved = await a.moves.send(session, "there");
  assert.equal(git(moved.directory, "branch", "--show-current"), "feature");
  assert.equal(git(moved.directory, "rev-parse", "HEAD"), git(here, "rev-parse", "HEAD"));
});

for (const [what, dirty] of Object.entries<(there: string) => void>({
  "a changed file": (there) => put(there, "keep.txt", "mine\n"),
  "an untracked file": (there) => put(there, "raw.bin", "mine"),
  "a staged change": (there) => { put(there, "keep.txt", "mine\n"); git(there, "add", "-A"); },
  "an ignored file where a new one goes": (there) => { put(there, ".git/info/exclude", "raw.bin\n"); put(there, "raw.bin", "mine"); },
  "another branch": (there) => void git(there, "checkout", "-qb", "other"),
  "a merge that isn't finished": (there) => put(there, ".git/MERGE_HEAD", `${git(there, "rev-parse", "HEAD")}\n`),
})) test(`a folder there with ${what} isn't touched`, async () => {
  const { a, here, there, session } = await pair();
  change(here); dirty(there);
  const [files, status, head] = JSON.parse(state(there));
  const moved = await a.moves.send(session, "there");
  assert.notEqual(moved.directory, there);
  assert.deepEqual(JSON.parse(state(there)).slice(0, 3), [files, status, head]);
  const { ".env": _, ...sent } = all(here);
  assert.deepEqual(all(moved.directory), sent);
});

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

/** Nothing happened: the same files, refs and sessions on both sides. */
async function unmoved(setup: Awaited<ReturnType<typeof pair>>, act: () => Promise<unknown>, why: RegExp) {
  const { a, b, here, there } = setup;
  const look = () => JSON.stringify([state(here), state(there), [...a.sessions], [...b.sessions], readdirSync(join(b.home, "app"), { recursive: true }).length]);
  mkdirSync(join(b.home, "app"), { recursive: true });
  const before = look();
  await assert.rejects(act, why);
  assert.equal(look(), before);
}

for (const where of ["the project's folder", "a worktree"]) test(`a move that fails halfway leaves ${where} and both sides as they were, and works the next time`, async () => {
  const setup = await pair();
  const { a, b, here, there, session } = setup;
  change(here);
  if (where === "a worktree") put(there, "mine.txt", "mine");
  b.fail = (call) => { if (call.endsWith("/session/import")) throw new Error("disk full"); };
  await unmoved(setup, () => a.moves.send(session, "there"), /disk full/);
  b.fail = () => {};
  const moved = await a.moves.send(session, "there");
  assert.deepEqual([open(a), open(b), get(moved.directory, "edit.txt").toString()], [[], [session], "one\ntwo\n"]);
});

test("a session that can't be archived here is taken back there", async () => {
  const setup = await pair();
  change(setup.here);
  setup.a.fail = (call) => { if (call.startsWith("PATCH")) throw new Error("no"); };
  await unmoved(setup, () => setup.a.moves.send(setup.session, "there"), /answered 500/);
});

test("a receipt that gets lost doesn't make two copies", async () => {
  const setup = await pair();
  change(setup.here);
  setup.b.fail = (call) => (call.endsWith("move.receive") ? "drop" : undefined);
  await unmoved(setup, () => setup.a.moves.send(setup.session, "there"), /can't be reached/);
});

test("the other computer going away at the last step never leaves two open copies, and moving again finishes", async () => {
  const { a, b, session } = await pair();
  for (const how of ["deaf", "drop"] as const) {
    b.fail = (call) => (call.endsWith("move.finish") ? how : undefined);
    await assert.rejects(a.moves.send(session, "there"), /Move it again to finish/);
    assert.ok(open(a).length + open(b).length <= 1);
  }
  b.fail = () => {};
  assert.equal((await a.moves.send(session, "there")).sessionID, session);
  assert.deepEqual([open(a), open(b), texts(b, session)], [[], [session], ["one", "two"]]);
  await assert.rejects(a.moves.send(session, "there"), /already moved to there/);
});

test("a move cut off by a crash is cleared away by the next one", async () => {
  const { a, b, here, there, session } = await pair();
  change(here); put(there, "mine.txt", "mine");
  // Nothing after the arrival reaches the other side, as if this computer went off.
  a.fail = (call) => { if (call.startsWith("PATCH")) throw new Error("off"); };
  b.fail = (call) => (call.endsWith("move.discard") ? "deaf" : undefined);
  await assert.rejects(a.moves.send(session, "there"));
  assert.deepEqual([open(a), open(b), b.sessions.size], [[session], [], 1]);
  a.fail = () => {}; b.fail = () => {};
  const moved = await a.moves.send(session, "there");
  assert.deepEqual([open(a), open(b), b.sessions.size, readdirSync(join(b.home, "app")).length], [[], [session], 1, 1]);
  assert.equal(get(moved.directory, "edit.txt").toString(), "one\ntwo\n");
});

test("work done in a leftover folder isn't cleared away", async () => {
  const { a, b, here, there, session } = await pair();
  change(here);
  a.fail = (call) => { if (call.startsWith("PATCH")) throw new Error("off"); };
  b.fail = (call) => (call.endsWith("move.discard") ? "deaf" : undefined);
  await assert.rejects(a.moves.send(session, "there"));
  put(there, "edit.txt", "worked on\n");
  a.fail = () => {}; b.fail = () => {};
  const moved = await a.moves.send(session, "there");
  assert.notEqual(moved.directory, there);
  assert.equal(get(there, "edit.txt").toString(), "worked on\n");
});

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

test("the result of a command the user ran goes along for the agent's next turn", async () => {
  const { a, b, session } = await pair();
  a.inbox.push({ id: "msg_1", type: "synthetic", payload: { text: "ran it", metadata: { source: "shell" } }, delivery: "steer" });
  await a.moves.send(session, "there");
  assert.deepEqual([open(b), b.news], [[session], [{ sessionID: session, text: "ran it", metadata: { source: "shell" }, resume: false }]]);
});

test("what waits for a subagent goes along, also under a new id", async () => {
  const { a, b, session } = await pair();
  const child = id("ses");
  a.sessions.set(child, { info: { id: child, parentID: session, time: {}, location: { directory: a.projects[0] } }, messages: [] });
  a.inbox.push({ sessionID: child, type: "synthetic", payload: { text: "for it" } });
  b.sessions.set(session, { info: { id: session, time: { archived: 1 }, location: {} }, messages: [said("another")] });
  const moved = await a.moves.send(session, "there");
  assert.notEqual(moved.sessionID, session);
  const arrived = [...b.sessions.values()].find((each) => each.info.parentID === moved.sessionID)!.info.id;
  assert.deepEqual(b.news, [{ sessionID: arrived, text: "for it", resume: false }]);
  assert.equal(a.sessions.size, 0);
});

test("a move that broke off is not finished with a conversation that went on since", async () => {
  const { a, b, session } = await pair();
  b.fail = (call) => (call.endsWith("move.finish") ? "drop" : undefined);
  await assert.rejects(a.moves.send(session, "there"), /Move it again to finish/);
  a.sessions.get(session)!.messages.push(said("later"));
  b.fail = () => {};
  await assert.rejects(a.moves.send(session, "there"), /already moved/);
  assert.deepEqual(texts(a, session), ["one", "two", "later"]);
});

test("the project lock goes along, and where it can't be had nothing moves", async () => {
  const setup = await pair();
  const { a, b, session } = setup;
  a.choice = { auto: true, lock: true };
  b.unlockable = true;
  await unmoved(setup, () => a.moves.send(session, "there"), /not supported there.*Turn it off/);
  b.unlockable = false;
  await a.moves.send(session, "there");
  assert.deepEqual([open(b), b.chosen], [[session], [[session, { auto: true, lock: true }]]]);
});

test("a session kept to its project doesn't go to a computer that wouldn't keep it there", async () => {
  const setup = await pair();
  setup.a.choice = { auto: null, lock: true };
  const { receive } = setup.b.moves;
  setup.b.moves.receive = async (parcel: Json) => { const { locked: _, ...old } = await receive.call(setup.b.moves, parcel); return old as Json; };
  await unmoved(setup, () => setup.a.moves.send(setup.session, "there"), /too old to keep/);
});

test("a forked session's messages get new ids too", async () => {
  const { a, b, session } = await pair();
  const message = { ...said("one"), id: "msg_000000000001ABC_3" };
  a.sessions.get(session)!.messages = [message];
  b.sessions.set(session, { info: { id: session, time: { archived: 1 }, location: {} }, messages: [message, said("another")] });
  const moved = await a.moves.send(session, "there");
  assert.notEqual(moved.sessionID, session);
  assert.deepEqual([texts(b, moved.sessionID), a.sessions.size], [["one"], 0]);
});

test("a git project inside the project doesn't stop a failed move from being undone", async () => {
  const setup = await pair();
  change(setup.here);
  const inner = join(setup.here, "inner");
  mkdirSync(inner); git(inner, "init", "-q"); put(inner, "a", "a"); git(inner, "add", "-A"); git(inner, "commit", "-qm", "x");
  setup.b.fail = (call) => { if (call.endsWith("/session/import")) throw new Error("disk full"); };
  await unmoved(setup, () => setup.a.moves.send(setup.session, "there"), /disk full/);
});

test("a busy session, a subagent's and one with a message waiting stay", async () => {
  const setup = await pair();
  const { a, session } = setup;
  const child = id("ses");
  a.sessions.set(child, { info: { id: child, parentID: session, time: {}, location: {} }, messages: [] });
  const go = (which = session) => () => a.moves.send(which, "there");
  await unmoved(setup, go(child), /subagent/);
  a.active.add(child); await unmoved(setup, go(), /busy/); a.active.clear();
  a.inbox.push({}); await unmoved(setup, go(), /message waiting/); a.inbox.length = 0;
  a.inbox.push({ sessionID: child, type: "user" }); await unmoved(setup, go(), /message waiting/); a.inbox.length = 0;
  a.shells.push({ command: "npm run dev", metadata: { sessionID: child } }); await unmoved(setup, go(), /still runs.*npm run dev/); a.shells.length = 0;
  a.jobs.push({ kind: "subagent", title: "look" }); await unmoved(setup, go(), /still runs.*look/); a.jobs.length = 0;
  a.sessions.get(session)!.info.revert = { messageID: "x" }; await unmoved(setup, go(), /undo/); delete a.sessions.get(session)!.info.revert;
  put(setup.here, ".git/MERGE_HEAD", git(setup.here, "rev-parse", "HEAD")); await unmoved(setup, go(), /middle of a merge/);
});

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

/** A parcel as a computer that means harm could make it: trees git itself would never write. */
function evil(here: string, entries: [mode: string, path: string, data: string][]) {
  const head = git(here, "rev-parse", "HEAD");
  const write = (input: Buffer | string, ...args: string[]) => execFileSync("git", args, { cwd: here, input, encoding: "utf8" }).trim();
  const raw = (each: [string, string, string]): Buffer => {
    const [first, ...rest] = each[1].split("/");
    const blob = rest.length === 0 ? write(each[2], "hash-object", "-w", "--stdin") : write(raw([each[0], rest.join("/"), each[2]]), "hash-object", "-w", "--literally", "-t", "tree", "--stdin");
    return Buffer.concat([Buffer.from(`${rest.length === 0 ? each[0] : "40000"} ${first}\0`), Buffer.from(blob, "hex")]);
  };
  const files = write(Buffer.concat(entries.map(raw)), "hash-object", "-w", "--literally", "-t", "tree", "--stdin");
  const commit = (tree: string, ...parents: string[]) => git(here, "commit-tree", tree, "-m", "x", ...parents.flatMap((each) => ["-p", each]));
  const snapshot = commit(files, head, commit(git(here, "rev-parse", "HEAD^{tree}"), head));
  const key = "0".repeat(8) + `-evil-${String(++count).padStart(22, "0")}`;
  git(here, "update-ref", `refs/opopencode/${key}`, snapshot);
  git(here, "bundle", "create", "-q", join(here, ".git", "evil"), `refs/opopencode/${key}`, `^${head}`);
  return { id: key, work: { head, branch: "main", snapshot, bundle: get(here, ".git/evil").toString("base64") } };
}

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
