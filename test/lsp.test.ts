import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { lspTools } from "../src/lsp-tools.ts";
import { frame, reader, serverFor, stopLsp, TIMES } from "../src/lsp/server.ts";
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
  const tools = lspTools({ location: { directory: project }, permission: { assert: async () => {} } });
  const run = (input: object) => tools.find((t) => t.name === "lsp_diagnostics")!.execute(input, {});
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
  const tools = lspTools({ location: { directory: project }, permission: { assert: async () => {} } });
  const run = (input: object) => tools.find((t) => t.name === "lsp_diagnostics")!.execute(input, {});
  await assert.rejects(run({ path: "linked/secret.ts" }), /outside the project/);
});
