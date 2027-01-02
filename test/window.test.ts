import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { installWindow } from "../src/window.ts";

const box = mkdtempSync(join(tmpdir(), "opopencode-window-"));
after(() => rmSync(box, { recursive: true, force: true }));
const from = join(box, "gui"), data = join(box, "app"), own = join(data, "plugin-data", "opopencode"), to = join(data, "plugins", "opopencode");

test("the app's own copy of the window half follows the package", async () => {
  mkdirSync(join(from, "icons"), { recursive: true });
  for (const [name, text] of [["plugin.toml", "a"], ["init.js", "one"], ["icons/x.svg", "x"]]) writeFileSync(join(from, name!), text!);
  mkdirSync(own, { recursive: true });
  // Not the app's folder: nothing is written.
  assert.equal(await installWindow(own, from), null);
  writeFileSync(join(data, "opencode.sqlite"), "");
  assert.deepEqual([await installWindow(own, from), await installWindow(own, from)], ["new", "same"]);
  assert.equal(readFileSync(join(to, "icons", "x.svg"), "utf8"), "x");
  writeFileSync(join(from, "init.js"), "two");
  rmSync(join(from, "icons", "x.svg"));
  assert.equal(await installWindow(own, from), "changed");
  assert.deepEqual([readFileSync(join(to, "init.js"), "utf8"), existsSync(join(to, "icons", "x.svg"))], ["two", false]);
});

test("a linked computer's window half, or any other folder, installs nothing", async () => {
  for (const dir of [join(data, "plugin-data", "srv_0123_opopencode"), join(data, "other", "opopencode"), data]) assert.equal(await installWindow(dir, from), null);
});

const load = (name: string, require?: (path: string) => unknown) => {
  const module: any = {};
  new Function("module", "require", readFileSync(new URL(`../gui/${name}`, import.meta.url), "utf8"))(module, require);
  return module.exports;
};

test("the sidebar also shows the plans of the computer the session on screen runs on", () => {
  let slot: any, here = "opopencode:viglen";
  const node = (kind: string) => (...parts: any[]) => ({ kind, parts });
  const ui = new Proxy({}, { get: (_, kind: string) => node(kind) });
  const plan = (id: string, used: number) => ({ id, name: id, windows: [{ label: "Week", used, ahead: null, resetsAt: null }] });
  const state = { limits: [plan("go", 7), plan("antigravity", 1)], away: { server: "opopencode:viglen", plans: [plan("claude", 90), plan("go", 9), { id: "vibe", name: "vibe", windows: [] }] } };
  load("limits.js").setup({ AddSlot: (each: any) => { slot = each; } }, {
    ui, state, attempt: (work: any) => work, shown: { Get: () => ({}) }, loadLimits: async () => {}, left: () => "", weak: node("weak"), title: node("title"), changed: { Fire() {} }, task: { spawn() {} },
    here: () => ({ server: here }), home: () => ({ server: "local" }), computerOf: () => "viglen", Tabs: { Changed: { Connect() {} } },
  });
  const rows = () => slot.render({ Handler: (work: any) => work }).parts[1].map((row: any) => `${row.parts[0].key} ${JSON.stringify(row).match(/"label":"\w+: (\d+)%/)![1]}`);
  assert.deepEqual(rows(), ["claude 90", "go 9", "antigravity 1"]);
  here = "local";
  assert.deepEqual(rows(), ["go 7", "antigravity 1"]);
});

test("a window half borrowed from another computer does nothing but say so", () => {
  const toasts: string[] = [], memory: any = {};
  let start: any;
  load("init.js", (path) => (path === "@opencode/plugin" ? { defineWindow: (work: any) => { start = work; } } : {}));
  const ctx = {
    services: { Toast: { Show: (toast: any) => toasts.push(toast.title) } },
    GetService: (name: string) => (name === "App" ? { PluginDataDir: () => "/app/plugin-data/srv_0123_opopencode" } : { Memory: () => ({ Get: () => memory, Set: (value: any) => Object.assign(memory, value) }) }),
  };
  start(ctx); start(ctx);
  assert.deepEqual(toasts, ["OPopencode is off in this session"]);
});

test("the GitHub panel keeps the project shown last, however long an earlier one took", async () => {
  let where = { directory: "a", server: "s" }, open = () => {};
  const closed: string[] = [], made: ((id: string) => void)[] = [], signal = { Connect: () => {} };
  const shared = {
    ui: { col: () => null, embed: ({ embed }: any) => embed }, call: async () => [], here: () => where, attempt: (work: any) => work, weak: () => null,
    Embeds: { Available: () => true, Close: (id: string) => closed.push(id), CreateAsync: () => new Promise((done) => made.push(done as any)), Message: signal, PostMessage: () => {} }, Theme: { Changed: signal }, System: {}, Layout: {},
  };
  const module: any = {};
  new Function("module", "require", "task", readFileSync(new URL("../gui/github.js", import.meta.url), "utf8"))(module, () => "", { delay: () => {} });
  let render = () => null as any;
  shared.ui.col = ((_: any, inside: any[]) => inside[0]) as any;
  module.exports.setup({ AddCommand: () => {}, AddPanel: (panel: any) => { open = panel.onFocus; render = panel.render; } }, shared);
  open(); where = { directory: "b", server: "s" }; open();
  made[1]!("B"); await new Promise(setImmediate); made[0]!("A"); await new Promise(setImmediate);
  assert.deepEqual([render(), closed], ["B", ["A"]]);
});
