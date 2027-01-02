import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { languageTools, PATIENCE } from "../src/lsp-tools.ts";
import { frame, reader, Server, serverFor, stopLsp, TIMES } from "../src/lsp/server.ts";
import { LANGUAGES } from "../src/lsp/servers.ts";

const root = mkdtempSync(join(tmpdir(), "lsp-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

// A scripted server: it starts a child of its own, and misbehaves when asked to.
const fake = join(root, "fake.mjs");
writeFileSync(fake, `
import { spawn } from "node:child_process";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
const send = (m) => { const b = Buffer.from(JSON.stringify(m)); process.stdout.write("Content-Length: " + b.length + "\\r\\n\\r\\n"); process.stdout.write(b); };
let all = Buffer.alloc(0);
process.stdin.on("data", (d) => {
  all = Buffer.concat([all, d]);
  for (;;) {
    const at = all.indexOf("\\r\\n\\r\\n"); if (at < 0) return;
    const n = Number(/Length: (\\d+)/.exec(all.subarray(0, at))[1]); if (all.length < at + 4 + n) return;
    const m = JSON.parse(all.subarray(at + 4, at + 4 + n)); all = all.subarray(at + 4 + n);
    if (m.method === "initialize") send({ id: m.id, result: { capabilities: {} } });
    if (m.method === "child") send({ id: m.id, result: child.pid });
    if (m.method === "echo") send({ id: m.id, result: m.params });
    if (m.method === "crash") process.exit(1);
  }
});
`);
const language = LANGUAGES[0]!;
const start = () => ({ root, command: [process.execPath, fake] });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const gone = async (pid: number) => { for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50)); return !alive(pid); };

test("messages cut anywhere, inside characters too, come out whole", () => {
  const sent = [{ text: "héllo 🌍 日本" }, { text: "second" }];
  const bytes = Buffer.concat(sent.map(frame));
  for (const size of [1, 3, 7, bytes.length]) {
    const got: unknown[] = [];
    const read = reader((m) => got.push(m));
    for (let at = 0; at < bytes.length; at += size) read(bytes.subarray(at, at + size));
    assert.deepEqual(got, sent);
  }
  assert.throws(() => reader(() => {})(Buffer.from("hello\r\n\r\n")));
});

test("one server per root; a crash is reported and the next call starts another", async () => {
  const first = await serverFor("a", language, start());
  assert.equal(await serverFor("b", language, start()), first);
  assert.deepEqual(await first.request("echo", { s: "ü🌍" }), { s: "ü🌍" });
  await assert.rejects(first.request("crash", {}), /stopped/);
  const second = await serverFor("a", language, start());
  assert.notEqual(second, first);
  await stopLsp("a");
});

test("a silent server times out", async () => {
  const server = await serverFor("a", language, start());
  await assert.rejects(server.request("silence", {}, undefined, 200), /too long/);
  await stopLsp("a");
});

test("it stops with its last user, with everything it started", async () => {
  const server = await serverFor("a", language, start());
  await serverFor("b", language, start());
  const child = await server.request("child", {});
  await stopLsp("a");
  assert.ok(alive(server.pid!));
  await stopLsp("b");
  assert.ok(await gone(server.pid!));
  assert.ok(await gone(child));
});

test("an unused server is stopped", async () => {
  const idle = TIMES.idle;
  TIMES.idle = 100;
  try {
    const server = await serverFor("a", language, start());
    await server.request("echo", {}, undefined, 200);
    assert.ok(await gone(server.pid!));
  } finally { TIMES.idle = idle; }
});

test("paths outside the project are refused, and a missing server names what to install", async () => {
  const project = join(root, "project");
  mkdirSync(join(project, "node_modules", "typescript", "lib"), { recursive: true });
  writeFileSync(join(project, "node_modules", "typescript", "package.json"), "{}");
  writeFileSync(join(project, "node_modules", "typescript", "lib", "tsserver.js"), "");
  writeFileSync(join(project, "package.json"), "{}");
  writeFileSync(join(project, "a.go"), "package a");
  writeFileSync(join(root, "secret.ts"), "const secret = 1");
  const tools = languageTools({ location: { directory: project }, permission: { assert: async () => {} } }).tools;
  const run = (input: object) => tools.find((t) => t.name === "lsp_symbols")!.execute(input, {});
  await assert.rejects(run({ path: "../secret.ts" }), /outside the project/);
  await assert.rejects(run({ path: join(root, "secret.ts") }), /outside the project/);
  const path = process.env.PATH;
  const home = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.PATH = "";
  process.env.HOME = process.env.USERPROFILE = root;
  try { await assert.rejects(run({ path: "a.go" }), /gopls was not found.*go install/); } finally { process.env.PATH = path; Object.assign(process.env, home); }
});

test("a symlink out of the project is refused too", async () => {
  const project = join(root, "linked-project");
  const outside = join(root, "elsewhere");
  mkdirSync(join(project, "node_modules", "typescript", "lib"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(project, "node_modules", "typescript", "package.json"), "{}");
  writeFileSync(join(project, "node_modules", "typescript", "lib", "tsserver.js"), "");
  writeFileSync(join(project, "package.json"), "{}");
  writeFileSync(join(outside, "secret.ts"), "const secret = 1");
  symlinkSync(outside, join(project, "linked"), "junction");
  const tools = languageTools({ location: { directory: project }, permission: { assert: async () => {} } }).tools;
  const run = (input: object) => tools.find((t) => t.name === "lsp_symbols")!.execute(input, {});
  await assert.rejects(run({ path: "linked/secret.ts" }), /outside the project/);
});

test("an edit says at once which errors are its own, and never waits long or fails for it", async (t) => {
  const project = join(root, "edits");
  mkdirSync(join(project, "node_modules"), { recursive: true });
  symlinkSync(join(import.meta.dirname, "..", "node_modules", "typescript"), join(project, "node_modules", "typescript"), "junction");
  writeFileSync(join(project, "package.json"), "{}");
  writeFileSync(join(project, "tsconfig.json"), '{"compilerOptions":{"strict":true,"types":[]}}');
  const file = join(project, "a.ts");
  const servers = languageTools({ location: { directory: project }, permission: { assert: async () => {} } });
  if (servers.tools.length === 0) return t.skip("no TypeScript language server here");
  t.after(() => stopLsp(project));
  const patience = { ...PATIENCE };
  t.after(() => Object.assign(PATIENCE, patience));
  Object.assign(PATIENCE, { before: 20_000, after: 20_000 });
  let id = 0;
  const edit = async (text: string, more: object = {}) => {
    const event: any = { id: String(++id), tool: "edit", input: { path: "a.ts" }, status: "completed", result: { content: "Edited" }, ...more };
    await servers.before(event);
    writeFileSync(file, text);
    await servers.after(event);
    return event.result?.content;
  };
  writeFileSync(file, "export const a: number = 'old';\n");
  assert.equal(await edit("export const a: number = 'old';\nexport const b: string = 1;\n"), "Edited\n\nNew errors after this edit:\n- a.ts:2:14 Type 'number' is not assignable to type 'string'.");
  // The old one moved, and the other was told already.
  assert.equal(await edit("\n\nexport const a: number = 'old';\nexport const b: string = 1;\n"), "Edited");
  assert.equal(await edit("export const a = 1;\n"), "Edited");
  const patch = { tool: "patch", input: { patchText: "*** Begin Patch\n*** Update File: a.ts\n@@\n*** End Patch" }, result: { content: [{ type: "text", text: "Patched" }] } };
  assert.match((await edit("export const a: string = 1;\n", patch)).at(-1).text, /a\.ts:1:14 Type 'number'/);
  // A failed edit, another tool, and a file outside or of another kind are left alone.
  writeFileSync(join(root, "out.ts"), "const a: string = 1;");
  for (const more of [{ status: "error", result: undefined }, { tool: "read" }, { input: { path: "../out.ts" } }, { input: { path: "package.json" } }, { input: {} }]) await edit("const c: string = 2;\n", more);
  // Somebody else's error isn't the edit's, and a moved file brings its own along.
  await edit("export const a = 1;\n");
  writeFileSync(file, "export const a: string = 1;\n");
  assert.equal(await edit("export const a: string = 1;\n\n"), "Edited");
  const move: any = { id: "move", tool: "patch", status: "completed", input: { patchText: "*** Begin Patch\n*** Update File: a.ts\n*** Move to: b.ts\n*** End Patch" }, result: { content: "Moved" } };
  await servers.before(move);
  renameSync(file, join(project, "b.ts"));
  await servers.after(move);
  assert.equal(move.result.content, "Moved");
  // What came too late is told with the next edit, which can't say whose it is.
  writeFileSync(file, "export const a = 1;\n");
  PATIENCE.before = PATIENCE.after = 20;
  const silent = t.mock.method(Server.prototype, "diagnostics", () => new Promise<null>(() => {}));
  assert.equal(await edit("export const a: number = '';\n"), "Edited");
  silent.mock.restore();
  PATIENCE.before = PATIENCE.after = 20_000;
  assert.match(await edit("export const a: number = '';\n\n"), /some maybe older than this edit:\n- a\.ts:1:14/);
  assert.equal(await edit("export const a: number = '';\n"), "Edited");
});

test("files opened together are each looked at once, and an edit is still seen", async () => {
  const server = await serverFor("a", language, start());
  const files = Array.from({ length: 20 }, (_, at) => join(root, `many${at}.ts`));
  for (const file of files) writeFileSync(file, "1");
  const update = (server as any).update.bind(server);
  let looks = 0;
  (server as any).update = (...given: unknown[]) => { looks++; return update(...given); };
  await Promise.all(files.map((file) => server.open(file)));
  looks = 0;
  await Promise.all(files.map((file) => server.open(file)));
  assert.ok(looks <= 3 * files.length, String(looks));
  writeFileSync(files[3]!, "22");
  await server.open(files[0]!);
  assert.equal([...(server as any).docs.values()].find((doc: any) => doc.file === files[3]).text, "22");
  await stopLsp("a");
});
