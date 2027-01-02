// Two computers with their windows, running the real gui/sessions.js and src/open.ts on a clock the test turns.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { closeAfterTurn, keepOpen } from "../src/more-tools.ts";
import { OpenSessions, servesWindows } from "../src/open.ts";
import { savedTabs } from "../src/snoozed.ts";

// The window's files are CommonJS for OpenCode, in a package of ES modules.
function load(name: string, require?: (path: string) => any): any {
  const module: any = {};
  new Function("module", "require", "Date", readFileSync(new URL(`../gui/${name}`, import.meta.url), "utf8"))(module, require, { now: () => 1e12 + clock.now * 1000 });
  return module.exports;
}
let clock = { now: 0 };
const tabsModule = load("tabs.js");
const sessionsModule = load("sessions.js", () => tabsModule);

const signal = () => {
  const heard: Array<(value?: any) => void> = [];
  return { Connect: (listener: any) => void heard.push(listener), Fire: (value?: any) => { for (const each of heard) each(value); } };
};
const settle = async () => { for (let turn = 0; turn < 20; turn++) await new Promise(setImmediate); };

/** A clock that only moves when told to. */
class Clock {
  now = 0;
  private timers: Array<{ at: number; resolve: () => void }> = [];
  wait(seconds: number) { return new Promise<void>((resolve) => this.timers.push({ at: this.now + seconds, resolve })); }
  async run(seconds: number) {
    const until = this.now + seconds;
    for (;;) {
      await settle();
      this.timers.sort((a, b) => a.at - b.at);
      const next = this.timers[0];
      if (!next || next.at > until) break;
      this.timers.shift();
      this.now = next.at;
      next.resolve();
    }
    this.now = until;
  }
  /** The computer sleeps: time goes on and no timer runs. */
  sleep(seconds: number) { this.now += seconds; for (const each of this.timers) each.at += seconds; }
}

class Computer {
  sessions: Record<string, any> = {};
  up = true;
  /** Reads of one session fail. */
  broken = false;
  /** It answers, but archives nothing. */
  failing = false;
  unreadable = new Set<string>();
  windows: Win[] = [];
  saved = new Map<string, unknown>();
  open!: OpenSessions;
  /** The app's stores: the first lasts as long as the app runs, the second is saved. */
  memory = new Map<string, any>();
  value = new Map<string, any>();
  /** How long reading that takes. */
  slow = 0;
  /** What the app has saved about its tabs, a moment behind. */
  disk: { on: boolean; snoozed: string[]; tabs: string[] } | null = { on: false, snoozed: [], tabs: [] };
  name: string;
  world: World;
  constructor(name: string, world: World) { this.name = name; this.world = world; this.start(); }
  start() {
    this.open = new OpenSessions({ get: async (key) => this.saved.get(key), set: async (key, value) => void this.saved.set(key, structuredClone(value)) },
      async (id) => { if (this.unreadable.has(id) || !this.sessions[id]) throw new Error("no"); return this.sessions[id]; },
      (state) => { for (const window of this.world.windows()) if (this.up && window.up && !window.deaf) window.events.Fire({ serverId: window.keyOf(this), data: structuredClone(state) }); });
  }
  create(id: string, more: any = {}) { this.sessions[id] = { time: {}, ...more }; }
  /** Called when a session at work is done. */
  private ends = new Map<string, Array<() => void>>();
  /** What `sessions.close` and `sessions.open` of the plugin do here. */
  close(id: string) {
    closeAfterTurn({ session: {
      wait: () => new Promise<void>((resolve) => { if (this.sessions[id].busy) this.ends.set(id, [...(this.ends.get(id) ?? []), resolve]); else resolve(); }),
      update: async ({ archived }: any) => { if (archived) { this.sessions[id].time.archived = 1; await this.open.remove(id); } },
    } }, id);
    return this.open.remove(id);
  }
  report(ids: string[], opened: string[]) { for (const id of opened) keepOpen(id); return this.open.add(ids, opened); }
  finish(id: string) { this.sessions[id].busy = false; for (const end of this.ends.get(id) ?? []) end(); this.ends.delete(id); }
  archived(id: string) { return this.sessions[id].time.archived !== undefined; }
  async listed() { return (await this.open.add([])).ids; }
}

class World {
  clock = new Clock();
  a: Computer;
  b: Computer;
  constructor() { clock = this.clock; this.a = new Computer("a", this); this.b = new Computer("b", this); }
  windows() { return [...this.a.windows, ...this.b.windows]; }
  run(seconds = 15) { return this.clock.run(seconds); }
  async connect(computer: Computer, up: boolean) {
    computer.up = up;
    for (const window of this.windows()) if (window.home !== computer) { window.servers.Changed.Fire(); }
    await settle();
  }
}

class Win {
  tabs: Array<{ id: string; server: string; sessionId: string; active: boolean }> = [];
  tabsChanged = signal();
  events = signal();
  connected = signal();
  servers = { Changed: signal(), List: () => [] as any[], Health: (_: string): any => null };
  up = true;
  /** The app knows none of the sessions itself. */
  unloaded = false;
  /** Gets no events. */
  deaf = false;
  /** Tabs.Open does nothing this many more times. */
  refuse = 0;
  /** The next answers don't arrive, though the server did its part. */
  lose = 0;
  /** Answers wait here until released. */
  held: Array<() => void> | null = null;
  /** Every tab the window was made to open. */
  opens: string[] = [];
  labels: Record<string, string> = {};
  toasts: string[] = [];
  header: any;
  home: Computer;
  other: Computer;
  otherKey: string;

  constructor(world: World, home: Computer, options: { tabs?: Array<[Computer, string]>; address?: boolean } = {}) {
    this.home = home;
    this.other = home === world.a ? world.b : world.a;
    this.otherKey = options.address ? `http://${this.other.name}:4096` : `opopencode:${this.other.name}`;
    for (const [computer, id] of options.tabs ?? []) this.tabs.push({ id: `${this.keyOf(computer)}/${id}`, server: this.keyOf(computer), sessionId: id, active: false });
    home.windows.push(this);
    this.servers.List = () => this.up ? [
      { key: "local", name: "This computer", state: "ready", isLocal: true },
      { key: this.otherKey, name: this.other.name, state: this.other.up ? "ready" : "unreachable", isLocal: false },
    ] : [];
    const at = (key: string) => (key === "local" ? this.home : this.other);
    const call = async (method: string, input: any, options: any) => {
      const computer = at(options.server);
      if (!this.up || !computer.up) throw new Error("unreachable");
      const value: any = method === "sessions.open" ? await computer.report(input.ids, input.opened) : await computer.close(input.id);
      if (this.held) await new Promise<void>((resolve) => this.held!.push(resolve));
      if (this.lose > 0) { this.lose--; throw new Error("lost"); }
      return structuredClone(value);
    };
    const store = (map: Map<string, any>) => (key: string, initial: any) => {
      if (!map.has(key)) map.set(key, initial);
      const signalled = (map as any)[`signal:${key}`] ??= signal();
      return { Get: () => map.get(key), Set: (value: any) => { map.set(key, value); signalled.Fire(); }, Changed: signalled };
    };
    const known = (id: string, key: string) => {
      const session = at(key).sessions[id];
      return session && !this.unloaded ? { id, serverId: key, parentId: session.parentID, busy: session.busy } : null;
    };
    const parts: any = {
      ID: "opopencode", state: { linked: [{ name: this.other.name, url: `http://${this.other.name}:4096/` }] }, home: () => ({ server: "local" }),
      call, callHome: async () => { if (this.home.slow) await world.clock.wait(this.home.slow); return structuredClone(this.home.disk); }, attempt: (work: any) => work, events: () => this.events,
      task: { spawn: (work: () => Promise<unknown>) => void work(), wait: (seconds: number) => this.up ? world.clock.wait(seconds) : new Promise(() => {}) },
      ui: { row: (_: any, children: any) => children, icon: () => null, serverIndicator: ({ health }: any) => (health ? (health.healthy ? "on" : "off") : "unknown"), text: (text: string) => text },
      System: { RandomId: () => String(Math.random()) }, Toast: { Show: (toast: any) => this.toasts.push(toast.title) },
      Server: {
        Connected: this.connected,
        RequestAsync: async (method: string, path: string, body: any, options: any) => {
          const computer = at(options.server);
          if (!computer.up) return { ok: false, status: 0 };
          if (method === "GET" && computer.broken) return { ok: false, status: 500 };
          const id = path.split("/")[3]!;
          if (id === "active") return { ok: true, json: { data: Object.fromEntries(Object.entries(computer.sessions).filter(([, each]) => each.busy).map(([each]) => [each, {}])) } };
          const session = computer.sessions[id];
          if (!session) return { ok: false, status: 404 };
          if (method === "PATCH") {
            if (computer.failing) return { ok: false, status: 503 };
            if (body.archived) { session.time.archived = 1; await computer.open.remove(id); } else delete session.time.archived;
          }
          return { ok: true, json: { data: session } };
        },
      },
      Servers: this.servers,
      Sessions: {
        Changed: signal(), Get: (id: string, key = "local") => known(id, key),
        List: () => [this.home, this.other].filter((each) => each.up).flatMap((each) => Object.keys(each.sessions).map((id) => known(id, this.keyOf(each)))),
        SetOwner: (id: string, owner: any) => { this.labels[id] = owner.badge; },
      },
      Tabs: {
        Changed: this.tabsChanged, List: () => (this.up ? this.tabs.slice() : []),
        Open: ({ server, sessionId, focus }: any) => {
          if (!this.up || this.refuse-- > 0) return null;
          this.opens.push(sessionId);
          this.show(server, sessionId, focus);
          return sessionId;
        },
        Close: (id: string) => { this.tabs = this.tabs.filter((tab) => tab.id !== id); queueMicrotask(() => this.tabsChanged.Fire()); },
      },
    };
    const ctx = {
      AddMenuItem: () => {}, AddSlot: (slot: any) => { this.header = slot; },
      GetService: (name: string) => name === "Store" ? { Memory: store(home.memory), Value: store(home.value) } : { PluginDataDir: () => "" },
    };
    sessionsModule.setup(ctx, parts);
  }
  keyOf(computer: Computer) { return computer === this.home ? "local" : this.otherKey; }
  private show(server: string, sessionId: string, focus: boolean) {
    if (focus) for (const tab of this.tabs) tab.active = false;
    if (!this.tabs.some((tab) => tab.server === server && tab.sessionId === sessionId)) this.tabs.push({ id: `${server}/${sessionId}`, server, sessionId, active: focus });
    queueMicrotask(() => this.tabsChanged.Fire());
  }
  userOpens(computer: Computer, id: string) { this.show(this.keyOf(computer), id, true); }
  userCloses(computer: Computer, id: string) {
    this.tabs = this.tabs.filter((tab) => tab.server !== this.keyOf(computer) || tab.sessionId !== id);
    this.tabsChanged.Fire();
  }
  has(id: string) { return this.tabs.filter((tab) => tab.sessionId === id).length; }
  quit() { this.up = false; this.home.windows = this.home.windows.filter((each) => each !== this); }
}

/** Both computers, each with one window, and a session of `b` open on both. */
async function pair(more: any = {}) {
  const world = new World();
  world.b.create("ses_x", more);
  const a = new Win(world, world.a), b = new Win(world, world.b);
  await world.run(2);
  b.userOpens(world.b, "ses_x");
  await world.run(2);
  assert.equal(a.has("ses_x"), 1);
  return { world, a, b };
}

test("a session opened on one computer shows on the other, and closing it closes it everywhere", async () => {
  const { world, a, b } = await pair();
  a.userCloses(world.b, "ses_x");
  await world.run(2);
  assert.equal(b.has("ses_x"), 0);
  assert.equal(world.b.archived("ses_x"), true);
  await world.run(60);
  assert.equal(a.has("ses_x") + b.has("ses_x"), 0);
});

test("closing a busy session closes its tabs, lets it work on, and archives it once it is done", async () => {
  const { world, a, b } = await pair({ busy: true });
  a.userCloses(world.b, "ses_x");
  await world.run();
  assert.equal(b.has("ses_x"), 0);
  assert.equal(world.b.archived("ses_x"), false);
  assert.deepEqual(await world.b.listed(), []);
  // The phone app goes by this alone: it has no tabs to close.
  world.b.finish("ses_x");
  await world.run();
  assert.equal(world.b.archived("ses_x"), true);
  // Opened again where it was closed, it is back for good.
  a.userOpens(world.b, "ses_x");
  await world.run();
  assert.deepEqual([world.b.archived("ses_x"), a.has("ses_x"), b.has("ses_x")], [false, 1, 1]);
});

test("a busy session closed and opened again before it is done stays open", async () => {
  const { world, a, b } = await pair({ busy: true });
  a.userCloses(world.b, "ses_x");
  await world.run();
  b.userOpens(world.b, "ses_x");
  await world.run();
  world.b.finish("ses_x");
  await world.run();
  assert.deepEqual([world.b.archived("ses_x"), a.has("ses_x"), b.has("ses_x")], [false, 1, 1]);
});

test("1: a late answer doesn't undo a newer one, also after the server restarts", async () => {
  const { world, a, b } = await pair();
  world.b.create("ses_y");
  a.deaf = true;
  a.held = [];
  await world.run(11);
  const late = a.held.splice(0);
  a.held = null;
  a.deaf = false;
  b.userCloses(world.b, "ses_x");
  world.b.start();
  b.userOpens(world.b, "ses_y");
  await world.run(2);
  assert.equal(a.has("ses_x"), 0);
  a.opens.length = 0;
  for (const answer of late) answer();
  await world.run(2);
  assert.deepEqual(a.opens, []);
  assert.equal(a.has("ses_x"), 0);
  assert.equal(a.has("ses_y"), 1);
});

test("1: every change has a higher revision, also after a restart", async () => {
  const world = new World();
  world.a.create("ses_x");
  const first = await world.a.open.add(["ses_x"]);
  world.a.start();
  const second = await world.a.open.remove("ses_x");
  assert.ok(second.rev > first.rev);
});

test("2: a computer that wakes with a stale tab closes it and reopens nothing", async () => {
  // At work, so it isn't archived: only the memory of the close keeps it closed.
  const { world, a, b } = await pair({ busy: true });
  a.quit();
  b.userCloses(world.b, "ses_x");
  await world.run();
  world.a.memory.clear();
  const again = new Win(world, world.a, { tabs: [[world.b, "ses_x"]] });
  await world.run();
  assert.equal(again.has("ses_x") + b.has("ses_x"), 0);
  assert.deepEqual(await world.b.listed(), []);
});

test("2: opening it again wins over the earlier close, also an archived one", async () => {
  const { world, a, b } = await pair();
  a.userCloses(world.b, "ses_x");
  await world.run();
  assert.equal(world.b.archived("ses_x"), true);
  a.userOpens(world.b, "ses_x");
  await world.run();
  assert.equal(world.b.archived("ses_x"), false);
  assert.equal(a.has("ses_x"), 1);
  assert.equal(b.has("ses_x"), 1);
});

test("2: a busy session closed here and opened again on the other computer comes back", async () => {
  const { world, a, b } = await pair({ busy: true });
  a.userCloses(world.b, "ses_x");
  await world.run();
  b.userOpens(world.b, "ses_x");
  await world.run();
  assert.equal(a.has("ses_x"), 1);
});

test("2: a session closed elsewhere and opened only to read stays open", async () => {
  const { world, a, b } = await pair();
  a.userCloses(world.b, "ses_x");
  await world.run();
  b.userOpens(world.b, "ses_x");
  await world.run(60);
  assert.equal(b.has("ses_x"), 1);
  assert.equal(world.b.archived("ses_x"), true);
  assert.equal(a.has("ses_x"), 0);
});

test("2: a tab closed before the server's answer doesn't open again", async () => {
  const world = new World();
  world.b.create("ses_y");
  const a = new Win(world, world.a);
  await world.run(2);
  // Only the answer tells this window the session is listed.
  a.deaf = true;
  a.held = [];
  a.userOpens(world.b, "ses_y");
  await settle();
  a.userCloses(world.b, "ses_y");
  const answers = a.held.splice(0);
  a.held = null;
  for (const answer of answers) answer();
  await world.run();
  assert.equal(a.has("ses_y"), 0);
  assert.equal(world.b.archived("ses_y"), true);
});

test("3: two windows of one computer both close a tab, and a new one opens once", async () => {
  const world = new World();
  world.b.create("ses_x");
  const one = new Win(world, world.a), two = new Win(world, world.a), b = new Win(world, world.b);
  await world.run(2);
  b.userOpens(world.b, "ses_x");
  await world.run();
  assert.equal(one.has("ses_x") + two.has("ses_x"), 1);
  const other = one.has("ses_x") ? two : one;
  other.userOpens(world.b, "ses_x");
  await world.run();
  b.userCloses(world.b, "ses_x");
  await world.run();
  assert.equal(one.has("ses_x") + two.has("ses_x"), 0);
});

test("3: a tab moved to another window is not a close", async () => {
  const { world, a } = await pair();
  const two = new Win(world, world.a);
  a.userCloses(world.b, "ses_x");
  two.userOpens(world.b, "ses_x");
  await world.run();
  assert.equal(world.b.archived("ses_x"), false);
  assert.equal(two.has("ses_x"), 1);
  assert.equal(a.has("ses_x"), 0);
});

test("4: a tab that didn't open is tried again", async () => {
  const world = new World();
  world.b.create("ses_x");
  const a = new Win(world, world.a), b = new Win(world, world.b);
  await world.run(2);
  a.refuse = 2;
  b.userOpens(world.b, "ses_x");
  await world.run(4);
  assert.equal(a.has("ses_x"), 1);
});

test("4: a session the server can't read yet is reported again at once", async () => {
  const world = new World();
  world.b.create("ses_x");
  const a = new Win(world, world.a), b = new Win(world, world.b);
  await world.run(2);
  world.b.unreadable.add("ses_x");
  b.userOpens(world.b, "ses_x");
  await world.run(1.5);
  world.b.unreadable.clear();
  await world.run(1.5);
  assert.equal(a.has("ses_x"), 1);
});

test("5: a computer that comes back is caught up at once", async () => {
  const { world, a, b } = await pair();
  await world.connect(world.b, false);
  world.b.create("ses_y");
  await world.b.open.add(["ses_y"]);
  b.userOpens(world.b, "ses_y");
  await world.run(12);
  assert.equal(a.has("ses_y"), 0);
  await world.connect(world.b, true);
  await world.run(0.1);
  assert.equal(a.has("ses_y"), 1);
});

test("5: a close made while the other computer was off reaches it, and nothing reopens meanwhile", async () => {
  const { world, a, b } = await pair();
  await world.connect(world.b, false);
  a.userCloses(world.b, "ses_x");
  await world.run();
  a.quit();
  world.a.memory.clear();
  const again = new Win(world, world.a);
  await world.connect(world.b, true);
  await world.run();
  assert.equal(world.b.archived("ses_x"), true);
  assert.equal(again.has("ses_x") + b.has("ses_x"), 0);
});

test("5: a close that can't be passed on yet stays closed until it can", async () => {
  const { world, a, b } = await pair();
  await world.connect(world.b, false);
  a.userCloses(world.b, "ses_x");
  await world.run();
  a.quit();
  world.a.memory.clear();
  world.b.broken = true;
  const again = new Win(world, world.a);
  await world.connect(world.b, true);
  await world.run();
  assert.equal(again.has("ses_x"), 0);
  world.b.broken = false;
  await world.run();
  assert.equal(world.b.archived("ses_x"), true);
  assert.equal(b.has("ses_x"), 0);
});

test("5: a close whose archiving fails is tried until it works", async () => {
  for (const offline of [false, true]) {
    const { world, a, b } = await pair();
    world.b.failing = true;
    if (offline) await world.connect(world.b, false);
    a.userCloses(world.b, "ses_x");
    await world.run();
    if (offline) await world.connect(world.b, true);
    await world.run();
    assert.deepEqual([world.b.archived("ses_x"), a.has("ses_x")], [false, 0]);
    world.b.failing = false;
    await world.run();
    assert.deepEqual([world.b.archived("ses_x"), a.has("ses_x") + b.has("ses_x")], [true, 0]);
  }
});

test("5: a session whose window is gone shows in the one that is left", async () => {
  const { world, a } = await pair();
  // Reloading the plugin makes the window a new one, too. The tab went while nobody looked.
  a.quit();
  const again = new Win(world, world.a);
  await world.run();
  assert.equal(again.has("ses_x"), 0);
  await world.run(60);
  assert.equal(again.has("ses_x"), 1);
});

test("5: two windows that sleep for long don't open each other's sessions when they wake", async () => {
  const { world, a } = await pair();
  const two = new Win(world, world.a);
  await world.run();
  world.clock.sleep(3600);
  world.b.create("ses_y");
  world.b.windows[0]!.userOpens(world.b, "ses_y");
  await world.run();
  assert.deepEqual([a.has("ses_x"), two.has("ses_x")], [1, 0]);
  assert.equal(a.has("ses_y") + two.has("ses_y"), 1);
});

test("5: two windows that come back with their tabs don't open each other's", async () => {
  const world = new World();
  for (const id of ["ses_x", "ses_y"]) { world.b.create(id); await world.b.open.add([], [id]); }
  const one = new Win(world, world.a, { tabs: [[world.b, "ses_x"]] }), two = new Win(world, world.a, { tabs: [[world.b, "ses_y"]] });
  await world.run();
  assert.deepEqual([one.opens, two.opens], [[], []]);
});

test("5: a tab dragged to another window is that one's, also once the first is closed", async () => {
  const { world, a } = await pair();
  const two = new Win(world, world.a), three = new Win(world, world.a);
  await world.run();
  two.userOpens(world.b, "ses_x");
  a.userCloses(world.b, "ses_x");
  await world.run();
  a.quit();
  await world.run(60);
  assert.deepEqual([two.has("ses_x"), three.has("ses_x")], [1, 0]);
});

test("a full list takes no new session, and closes no tab for it", async () => {
  const world = new World();
  const ids = Array.from({ length: 201 }, (_, at) => `ses_${at}`);
  for (const id of ids) world.a.create(id);
  const a = new Win(world, world.a, { tabs: ids.slice(0, 200).map((id) => [world.a, id] as [Computer, string]) });
  await world.run();
  a.userOpens(world.a, "ses_200");
  await world.run();
  assert.equal(a.tabs.length, 201);
});

test("an address two linked computers claim is neither's", () => {
  const at = "https://x.example";
  assert.equal(tabsModule.linked([{ key: at }], [{ name: "one", url: "http://1", urls: [at] }, { name: "two", url: "http://2", urls: [at] }], "opopencode").size, 0);
  assert.equal(tabsModule.linked([{ key: at }], [{ name: "one", url: "http://1", urls: [at] }], "opopencode").get(at), "one");
});

test("5: closing a session at work that the app hasn't loaded lets it work on", async () => {
  const { world, a, b } = await pair({ busy: true });
  a.unloaded = true;
  a.userCloses(world.b, "ses_x");
  await world.run();
  assert.deepEqual([world.b.archived("ses_x"), a.has("ses_x") + b.has("ses_x")], [false, 0]);
});

test("5: a close the app's record couldn't explain goes on once it can", async () => {
  const { world, a, b } = await pair();
  const disk = world.a.disk;
  world.a.disk = null;
  a.userCloses(world.b, "ses_x");
  await world.run();
  assert.equal(world.b.archived("ses_x"), false);
  world.a.disk = disk;
  await world.run(60);
  assert.deepEqual([world.b.archived("ses_x"), a.has("ses_x") + b.has("ses_x")], [true, 0]);
});

test("6: a linked computer also added by its address is shared with and named", async () => {
  const world = new World();
  world.b.create("ses_x");
  const a = new Win(world, world.a, { address: true }), b = new Win(world, world.b);
  await world.run(2);
  b.userOpens(world.b, "ses_x");
  await world.run(2);
  assert.equal(a.has("ses_x"), 1);
  // Never a mark in the title: the user does not want one.
  assert.deepEqual(a.labels, {});
  const badge = (more: any = {}) => a.header.render({}, { sessionId: "ses_x", ...more });
  assert.deepEqual(badge(), ["unknown", "b"]);
  a.servers.Health = () => ({ healthy: true });
  assert.deepEqual(badge(), ["on", "b"]);
  // Where the title needs the room only the dot stays.
  assert.deepEqual(badge({ compact: true }), ["on", null]);
  assert.equal(a.toasts.length, 0);
});

test("7: archived and child sessions stay out, and an archived one opened to read stays open", async () => {
  const world = new World();
  world.b.create("ses_old", { time: { archived: 1 } });
  world.b.create("ses_child", { parentID: "ses_old" });
  const a = new Win(world, world.a), b = new Win(world, world.b);
  await world.run(2);
  b.userOpens(world.b, "ses_old");
  b.userOpens(world.b, "ses_child");
  await world.run(60);
  assert.deepEqual(await world.b.listed(), []);
  assert.deepEqual((await world.b.open.add(["ses_child", "ses_old"], ["ses_child"])).ids, []);
  assert.equal(b.has("ses_old"), 1);
  assert.equal(b.has("ses_child"), 1);
  assert.equal(a.tabs.length, 0);
});

for (const restart of [false, true]) {
  test(`7: a snoozed tab stays open elsewhere and comes back${restart ? " after a restart" : ""}`, async () => {
    const { world, a, b } = await pair();
    world.a.disk = { on: true, snoozed: [], tabs: ["ses_x"] };
    let window = a;
    window.userCloses(world.b, "ses_x");
    // The app saves the snooze a moment after the tab is gone.
    await world.run(2);
    world.a.disk = { on: true, snoozed: ["ses_x"], tabs: [] };
    await world.run(20);
    assert.equal(world.b.archived("ses_x"), false);
    assert.equal(b.has("ses_x"), 1);
    assert.equal(window.has("ses_x"), 0);
    if (restart) {
      window.quit();
      world.a.memory.clear();
      window = new Win(world, world.a);
      await world.run(20);
      assert.equal(window.has("ses_x"), 0);
    }
    // Its time comes: the app puts it back without showing it.
    window.tabs.push({ id: "back", server: window.keyOf(world.b), sessionId: "ses_x", active: false });
    window.tabsChanged.Fire();
    await world.run(20);
    assert.equal(window.has("ses_x"), 1);
    assert.equal(b.has("ses_x"), 1);
    // Back, it is like any other: closed and opened again on the other computer, it shows here too.
    world.a.disk = { on: true, snoozed: [], tabs: [] };
    b.userCloses(world.b, "ses_x");
    await world.run();
    b.userOpens(world.b, "ses_x");
    await world.run();
    assert.equal(window.has("ses_x"), 1);
  });
}

test("7: nothing opens before the snoozed tabs are read", async () => {
  const { world, a } = await pair();
  a.quit();
  world.a.memory.clear();
  world.a.disk = { on: true, snoozed: ["ses_x"], tabs: [] };
  world.a.slow = 2;
  const again = new Win(world, world.a);
  again.connected.Fire(true);
  await world.run(20);
  assert.equal(again.has("ses_x"), 0);
});

test("7: a snoozed tab whose session was closed meanwhile goes again", async () => {
  const { world, a, b } = await pair();
  world.a.disk = { on: true, snoozed: ["ses_x"], tabs: [] };
  a.userCloses(world.b, "ses_x");
  await world.run();
  b.userCloses(world.b, "ses_x");
  await world.run();
  a.tabs.push({ id: "back", server: a.keyOf(world.b), sessionId: "ses_x", active: false });
  a.tabsChanged.Fire();
  await world.run();
  assert.equal(a.has("ses_x"), 0);
  assert.equal(world.b.archived("ses_x"), true);
});

test("with snoozing on, a close waits for the app to save it and then closes everywhere", async () => {
  const { world, a, b } = await pair();
  world.a.disk = { on: true, snoozed: [], tabs: ["ses_x"] };
  a.userCloses(world.b, "ses_x");
  await world.run(3);
  assert.equal(world.b.archived("ses_x"), false);
  world.a.disk = { on: true, snoozed: [], tabs: [] };
  await world.run(3);
  assert.equal(world.b.archived("ses_x"), true);
  assert.equal(b.has("ses_x"), 0);
});

test("when the app's record can't be read, nothing is archived or closed elsewhere, and it is said once", async () => {
  const { world, a, b } = await pair();
  world.b.create("ses_y");
  b.userOpens(world.b, "ses_y");
  await world.run(2);
  world.a.disk = null;
  a.toasts.length = 0;
  a.userCloses(world.b, "ses_x");
  a.userCloses(world.b, "ses_y");
  await world.run(60);
  assert.equal(world.b.archived("ses_x") || world.b.archived("ses_y"), false);
  assert.equal(b.has("ses_x") + b.has("ses_y"), 2);
  assert.equal(a.has("ses_x") + a.has("ses_y"), 0);
  assert.deepEqual(a.toasts, ["Tab closed on this computer only"]);
});

test("lost answers only delay things", async () => {
  const world = new World();
  world.b.create("ses_x");
  const a = new Win(world, world.a), b = new Win(world, world.b);
  await world.run(2);
  a.lose = 2;
  b.lose = 2;
  a.deaf = true;
  b.userOpens(world.b, "ses_x");
  await world.run(40);
  assert.equal(a.has("ses_x"), 1);
});

/** The app's database, as it keeps it: locked for itself, with a log beside it. */
async function database(rows: Array<[string, unknown]>, read: (dir: string, file: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "app-"));
  const file = join(root, "opencode.sqlite");
  const held = new DatabaseSync(file);
  try {
    held.exec("pragma locking_mode = exclusive; pragma journal_mode = wal; create table state (name text, key text, value text)");
    const add = held.prepare("insert into state values ('', ?, ?)");
    for (const [key, value] of rows) add.run(key, typeof value === "string" ? value : JSON.stringify(value));
    await read(join(root, "plugin-data", "opopencode"), file);
    // The app goes on writing.
    add.run("after", "1");
  } finally {
    held.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const settings: [string, unknown] = ["rune.settings", { snoozeTabs: true }];
const strip: [string, unknown] = ["tabs", [{ type: "draft" }, { type: "session", sessionId: "ses_a" }]];

test("the app's saved tabs are read while it holds them, without touching them", async () => {
  await database([settings, strip, ["rune.snoozedTabs", [{ tab: { type: "session", sessionId: "ses_b" }, until: 1 }]]], async (dir, file) => {
    const before = [readFileSync(file), readFileSync(`${file}-wal`)];
    assert.deepEqual(await savedTabs(dir), { on: true, snoozed: ["ses_b"], tabs: ["ses_a"] });
    assert.deepEqual([readFileSync(file), readFileSync(`${file}-wal`)], before);
  });
  await database([["rune.settings", {}], strip], async (dir) => assert.deepEqual(await savedTabs(dir), { on: false, snoozed: [], tabs: ["ses_a"] }));
});

test("a record that is missing or looks different says nothing", async () => {
  assert.equal(await savedTabs(join(tmpdir(), "no-such-app", "plugin-data", "opopencode")), null);
  assert.equal(await savedTabs(join(tmpdir(), "elsewhere")), null);
  for (const rows of [
    [],
    [["rune.settings", "not json"], strip],
    [["rune.settings", { snoozeTabs: "yes" }], strip],
    [settings, ["tabs", { list: [] }]],
    [settings, ["tabs", [{ kind: "session", id: "ses_a" }]]],
    [settings, strip, ["rune.snoozedTabs", [{ session: "ses_b" }]]],
    [settings, strip, ["rune.snoozedTabs", { tabs: [] }]],
  ] as Array<Array<[string, unknown]>>) {
    await database(rows, async (dir) => assert.equal(await savedTabs(dir), null, JSON.stringify(rows)));
  }
  const root = mkdtempSync(join(tmpdir(), "app-"));
  try {
    writeFileSync(join(root, "opencode.sqlite"), "not a database at all, but long enough to be opened as one".repeat(100));
    assert.equal(await savedTabs(join(root, "plugin-data", "opopencode")), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("only the server that windows use opens what is written to, not an editor's own", () => {
  assert.equal(servesWindows(["opencode", "serve", "--service"]), true);
  assert.equal(servesWindows(["opencode", "serve", "--hostname", "127.0.0.1"]), true);
  assert.equal(servesWindows(["opencode", "serve", "--stdio", "--port", "0"]), false);
  assert.equal(servesWindows(["opencode", "acp"]), false);
});

test("the app's record is copied once, until it changes", { skip: process.platform === "win32" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "app-"));
  const held = new DatabaseSync(join(root, "opencode.sqlite"));
  try {
    held.exec("pragma locking_mode = exclusive; pragma journal_mode = wal; create table state (name text, key text, value text)");
    const save = (...ids: string[]) => { held.exec("delete from state"); held.prepare("insert into state values ('', 'tabs', ?)").run(JSON.stringify(ids.map((sessionId) => ({ type: "session", sessionId })))); };
    const dir = join(root, "plugin-data", "opopencode");
    save("ses_a");
    const all = await Promise.all([1, 2, 3].map(() => savedTabs(dir)));
    for (const each of all) assert.deepEqual(each?.tabs, ["ses_a"]);
    for (const id of ["ses_b", "ses_c", "ses_d"]) { save(id); assert.deepEqual((await savedTabs(dir))?.tabs, [id]); }
  } finally { held.close(); rmSync(root, { recursive: true, force: true }); }
});
