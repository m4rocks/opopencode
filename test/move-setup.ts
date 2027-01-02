// Two computers for the move tests, each with a clone of one project. The tests are in several files, since each starts
// many git processes and files run side by side.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";

import { moveMethods, Moves } from "../src/move.ts";
import { ask } from "../src/computers.ts";

export type Json = any;
export const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "move-test-")));
const closers: (() => void)[] = [];
after(() => { for (const close of closers) close(); rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }); });

export const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
export const put = (root: string, path: string, data: string | Buffer) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), data); };
export const get = (root: string, path: string) => readFileSync(join(root, path));
/** Every file outside .git with its bytes, so "untouched" means all of it. */
export const all = (root: string) => Object.fromEntries((readdirSync(root, { recursive: true, withFileTypes: true }))
  .filter((each) => each.isFile()).map((each) => join(each.parentPath, each.name).slice(root.length + 1).replaceAll("\\", "/")).filter((path) => !/^\.git(\/|$)/.test(path)).sort().map((path) => [path, get(root, path).toString("hex")]));
const inside = (root: string, path: string) => (existsSync(join(root, ".git", path)) ? all(join(root, ".git", path)) : {});
export const state = (root: string) => JSON.stringify([all(root), git(root, "status", "--porcelain", "--untracked-files=all"), get(root, ".git/HEAD").toString(), inside(root, "refs"), readdirSync(join(root, ".git")).includes("worktrees") ? readdirSync(join(root, ".git", "worktrees")) : []]);

let count = 0;
export const id = (kind: string) => `${kind}_${String(++count).padStart(12, "0")}ABCDEFGHIJKLMN`;
export const said = (words: string) => ({ id: id("msg"), type: "user", text: words, time: { created: count } });

/** OpenCode as far as a move goes, with the rules its source has: an id is taken once, parents come first, deleting takes the subagents along. */
export async function computer(name: string, linked: Map<string, Json>) {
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
export type Fake = Awaited<ReturnType<typeof computer>>;

export const binary = Buffer.from(Array.from({ length: 3000 }, (_, at) => (at * 7) % 256));

let template: string | undefined;
/** Made once and copied: git takes far longer to start than the files take to copy. */
function projects(box: string): string {
  const made = join(box, "made");
  const [origin, here, there] = [join(made, "origin.git"), join(made, "a", "app"), join(made, "b", "app")];
  mkdirSync(here, { recursive: true });
  git(box, "init", "-q", "--bare", "-b", "main", origin);
  git(here, "init", "-q", "-b", "main");
  for (const [key, value] of [["core.autocrlf", "false"], ["core.filemode", process.platform === "win32" ? "false" : "true"]]) git(here, "config", key!, value!);
  put(here, "keep.txt", "keep\n"); put(here, "edit.txt", "one\n"); put(here, "gone.txt", "bye\n"); put(here, "sub/deep.txt", "deep\n"); put(here, ".gitignore", ".env\n"); put(here, "logo.bin", binary);
  git(here, "add", "-A"); git(here, "commit", "-qm", "first"); git(here, "remote", "add", "origin", "../../origin.git"); git(here, "push", "-q", "origin", "main");
  git(box, "-c", "core.autocrlf=false", "clone", "-q", origin, there); git(there, "config", "core.autocrlf", "false"); git(there, "remote", "set-url", "origin", "../../origin.git");
  return made;
}

/** Two computers with clones of one project, and a session in the first. */
export async function pair() {
  const box = mkdtempSync(join(scratch, "case-"));
  cpSync(template ??= projects(box), box, { recursive: true, preserveTimestamps: true });
  const [here, there] = [join(box, "a", "app"), join(box, "b", "app")];
  const linked = new Map<string, Json>();
  const [a, b] = [await computer("here", linked), await computer("there", linked)];
  a.projects = [here]; b.projects = [there];
  const session = id("ses");
  a.sessions.set(session, { info: { id: session, title: "Work", agent: "build", model: { providerID: "openai", id: "gpt" }, time: { created: 1, updated: 2 }, location: { directory: here } }, messages: [said("one"), said("two")] });
  return { a, b, here, there, session, box };
}
/** Every kind of change at once. */
export function change(here: string) {
  put(here, "edit.txt", "one\ntwo\n"); put(here, "new dir/añadido.txt", "new\n"); put(here, "raw.bin", Buffer.concat([binary, binary])); put(here, "logo.bin", Buffer.from([0, 1, 2, 255, 0]));
  put(here, "crlf.txt", "a\r\nb\r\n"); rmSync(join(here, "gone.txt")); put(here, ".env", "SECRET=1");
  put(here, "staged.sh", "#!/bin/sh\n"); git(here, "add", "staged.sh"); git(here, "update-index", "--chmod=+x", "staged.sh");
  put(here, "staged.sh", "#!/bin/sh\necho later\n");
}
export const open = (fake: Fake) => [...fake.sessions.values()].filter((each) => each.info.time.archived === undefined).map((each) => each.info.id);
export const texts = (fake: Fake, session: string) => fake.sessions.get(session)?.messages.map((each) => each.text);

/** Nothing happened: the same files, refs and sessions on both sides. */
export async function unmoved(setup: Awaited<ReturnType<typeof pair>>, act: () => Promise<unknown>, why: RegExp) {
  const { a, b, here, there } = setup;
  const look = () => JSON.stringify([state(here), state(there), [...a.sessions], [...b.sessions], readdirSync(join(b.home, "app"), { recursive: true }).length]);
  mkdirSync(join(b.home, "app"), { recursive: true });
  const before = look();
  await assert.rejects(act, why);
  assert.equal(look(), before);
}

/** A parcel as a computer that means harm could make it: trees git itself would never write. */
export function evil(here: string, entries: [mode: string, path: string, data: string][]) {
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
