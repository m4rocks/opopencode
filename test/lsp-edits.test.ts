// What an edit's own result says of the errors it made.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { languageTools, PATIENCE, stopLsp } from "../src/lsp-tools.ts";
import { Server } from "../src/lsp/server.ts";
import { pathToFileURL } from "node:url";
type Json = any;
const root = mkdtempSync(join(tmpdir(), "opopencode-edits-"));
after(() => rmSync(root, { recursive: true, force: true }));
// Only a TypeScript in the project has a server.
mkdirSync(join(root, "node_modules"));
symlinkSync(join(import.meta.dirname, "..", "node_modules", "typescript"), join(root, "node_modules", "typescript"), "junction");
Object.assign(PATIENCE, { before: 20_000, after: 20_000 });
const fixture = (t: Json) => {
  const dir = mkdtempSync(join(root, "edits-"));
  t.after(async () => {
    await stopLsp(dir);
    rmSync(dir, { recursive: true, force: true });
  });
  const write = (p: string, txt: string) => writeFileSync(join(dir, p), txt);
  write("tsconfig.json", '{"compilerOptions":{"strict":true,"types":[]}}');
  const hooks = languageTools({ location: { directory: dir } });
  assert.ok(hooks.tools.length);
  const patch = (names: string[]): Json => ({
    tool: "patch",
    id: "1",
    input: { patchText: ["*** Begin Patch", ...names.map((n) => `*** Update File: ${n}\n@@`), "*** End Patch"].join("\n") },
    status: "completed",
    result: { content: "Patched" },
  });
  return { write, hooks, patch, dir };
};
const good = "export const a = 1;\n",
  bad = "export const a: string = 1;\n";

test("one file fixed, same error added to another", async (t) => {
  const { write, hooks, patch } = fixture(t);
  write("a.ts", bad);
  write("b.ts", good);
  let e = patch(["a.ts", "b.ts"]);
  await hooks.before(e);
  write("a.ts", good);
  write("b.ts", bad);
  await hooks.after(e);
  assert.match(e.result.content, /b\.ts:1:/);
});

test("new error in sixth file", async (t) => {
  const { write, hooks, patch } = fixture(t);
  const names = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"];
  for (const n of names) write(n, good);
  const e = patch(names);
  await hooks.before(e);
  for (const n of names) write(n, n === "f.ts" ? bad : good + "\n");
  await hooks.after(e);
  assert.match(e.result.content, /f\.ts:1:/);
});

test("a malformed diagnostic is ignored", async (t) => {
  const { write, hooks, patch } = fixture(t);
  t.mock.method(Server.prototype, "diagnostics", async () => [{ severity: 1, message: "invalid type" }] as Json);
  write("a.ts", bad);
  const e = patch(["a.ts"]);
  await assert.doesNotReject(hooks.after(e));
});

test("newer document does not accept a versioned publish for an older edit", async () => {
  const file = join(process.cwd(), "foo.py"),
    uri = pathToFileURL(file).href;
  const s: Json = Object.assign(Object.create(Server.prototype), { docs: new Map([[process.platform === "win32" ? file.toLowerCase() : file, { version: 2, edits: 2, published: 0 }]]), found: new Map(), edits: 2, published: 0, start: {}, can: {} });
  const publish = (version: number, diagnostics: Json[]) => s.receive({ method: "textDocument/publishDiagnostics", params: { uri, version, diagnostics } });
  publish(1, []);
  const expected = [{ message: "name missing", severity: 1, range: { start: { line: 2, character: 0 } } }];
  setTimeout(() => publish(2, expected), 10);
  assert.deepEqual(await s.diagnostics(uri), expected);
});

test("TS control: new error and clean edit", async (t) => {
  const { write, hooks, patch } = fixture(t);
  write("a.ts", good);
  let e = patch(["a.ts"]);
  await hooks.before(e);
  write("a.ts", bad);
  await hooks.after(e);
  assert.match(e.result.content, /a\.ts:1:/);
  e = patch(["a.ts"]);
  await hooks.before(e);
  write("a.ts", good);
  await hooks.after(e);
  assert.equal(e.result.content, "Patched");
});

test("new project gains a typescript server after setup", async (t) => {
  const dir = mkdtempSync(join(root, "edits-"));
  t.after(async () => {
    await stopLsp(dir);
    rmSync(dir, { recursive: true, force: true });
  });
  const hooks = languageTools({ location: { directory: dir } });
  const write = (p: string, txt: string) => writeFileSync(join(dir, p), txt);
  write("tsconfig.json", '{"compilerOptions":{"strict":true,"types":[]}}');
  const event: Json = { tool: "write", id: "1", input: { path: "new.ts" }, status: "completed", result: { content: "Wrote" } };
  await hooks.before(event);
  write("new.ts", bad);
  await hooks.after(event);
  assert.match(event.result.content, /new\.ts:1:/);
});

test("an edit of the same length within one tick of the clock is seen", async (t) => {
  const { write, hooks, patch, dir } = fixture(t);
  const tick = () => utimesSync(join(dir, "a.ts"), 1000, 1000);
  write("a.ts", "export const a: number = 1;\n");
  tick();
  const e = patch(["a.ts"]);
  await hooks.before(e);
  write("a.ts", "export const a: string = 1;\n");
  tick();
  await hooks.after(e);
  assert.match(e.result.content, /a\.ts:1:14/);
});
