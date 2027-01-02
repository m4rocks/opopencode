import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { Computers } from "../src/computers.ts";
import { UPDATE_METHODS, newerVersion, updateHandlers } from "../src/updates.ts";

type Json = any;
type Ran = { code: number | null; stdout: string; stderr: string };

const dirs: string[] = [];
const closers: (() => void)[] = [];
after(async () => {
  for (const close of closers) close();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const tempDir = async (label: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), `opopencode-${label}-`));
  dirs.push(dir);
  return dir;
};

interface FakeComputer {
  name: string;
  url: string;
  token: string;
  dir: string;
  app: { version: string; channel: string };
  pid: number;
  down: boolean;
  active: (() => Json) | null;
  upgrades: number;
  restarts: number;
  handlers: Record<string, (input: Json) => Promise<Json>>;
  stop: () => void;
}

interface ComputerSpec {
  opencodeVersion?: string;
  channel?: string;
  active?: () => Json;
  latest?: () => Promise<string | null>;
  upgrade?: (ctrl: FakeComputer) => Promise<{ code: number | null; output: string }>;
  restart?: (ctrl: FakeComputer) => Promise<void>;
  git?: (args: string[], timeout: number) => Promise<Ran>;
  pluginDir?: string;
  pollMs?: number;
  restartTimeoutMs?: number;
}

async function fakeGit(initial: Json = {}) {
  const s = {
    inside: true, within: "", status: "", upstream: "origin/main", behind: 0, ahead: 0,
    fetchFail: false, pullFail: false, onPull: null as null | (() => Promise<void>), calls: [] as string[][],
    ...initial,
  };
  const git = async (args: string[]): Promise<Ran> => {
    s.calls.push(args);
    const key = args.join(" ");
    if (key === "rev-parse --show-prefix") return s.inside ? { code: 0, stdout: `${s.within}\n`, stderr: "" } : { code: 128, stdout: "", stderr: "fatal: not a git repository" };
    if (key === "status --porcelain") return { code: 0, stdout: s.status === "" ? "" : `${s.status}\n`, stderr: "" };
    if (key === "rev-parse --abbrev-ref --symbolic-full-name @{u}") return s.upstream === "" ? { code: 128, stdout: "", stderr: "fatal: no upstream configured" } : { code: 0, stdout: `${s.upstream}\n`, stderr: "" };
    if (key === "fetch --quiet") return s.fetchFail ? { code: 128, stdout: "", stderr: "fatal: unable to access remote" } : { code: 0, stdout: "", stderr: "" };
    if (key === "rev-list --left-right --count @{u}...HEAD") return s.broken ? { code: 128, stdout: "", stderr: "fatal: bad object" } : { code: 0, stdout: `${s.behind}\t${s.ahead}\n`, stderr: "" };
    if (key === "pull --ff-only") {
      if (s.pullFail) return { code: 128, stdout: "", stderr: "fatal: Not possible to fast-forward, aborting." };
      s.behind = 0;
      if (s.onPull !== null) await s.onPull();
      return { code: 0, stdout: "Fast-forward\n", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: `unexpected git args: ${key}` };
  };
  return { s, git };
}

async function fakeComputer(name: string, spec: ComputerSpec = {}): Promise<FakeComputer> {
  const dir = spec.pluginDir ?? await tempDir(`remote-${name}`);
  if (spec.pluginDir === undefined) await writeFile(join(dir, "package.json"), JSON.stringify({ name: "opopencode", version: "0.0.1" }));
  const stored = new Map<string, Json>();
  const app = { version: spec.opencodeVersion ?? "2.7.0", channel: spec.channel ?? "latest" };
  const ctrl: FakeComputer = {
    name, url: "", token: `token-${name}`, dir, app, pid: 4000 + Math.floor(Math.random() * 1000),
    down: false, active: spec.active ?? (() => ({})), upgrades: 0, restarts: 0, handlers: {}, stop: () => {},
  };
  const ctx = { app, storage: { get: async (key: string) => stored.get(key), set: async (key: string, value: Json) => { stored.set(key, value); } } };
  ctrl.handlers = updateHandlers(ctx, new Computers(ctx.storage), {
    pluginDir: dir,
    git: spec.git ?? (async () => ({ code: 128, stdout: "", stderr: "fatal: not a git repository" })),
    latest: spec.latest ?? (async () => "2.7.1"),
    upgrade: async () => { ctrl.upgrades += 1; return spec.upgrade ? spec.upgrade(ctrl) : { code: 0, output: "Upgrade complete" }; },
    restart: async () => { ctrl.restarts += 1; if (spec.restart) return spec.restart(ctrl); },
    pollMs: spec.pollMs ?? 10,
    restartTimeoutMs: spec.restartTimeoutMs ?? 200,
    now: () => Date.now(),
  });
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    const say = (status: number, value: Json) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
    if (ctrl.down) { response.writeHead(503); response.end("down"); return; }
    if (request.headers.authorization !== `Basic ${Buffer.from(`opencode:${ctrl.token}`).toString("base64")}`) return say(401, {});
    if (request.url === "/api/info") return say(200, { version: ctrl.app.version, pid: ctrl.pid, hostname: name });
    if (request.url === "/api/session/active") {
      try { return say(200, { data: await (ctrl.active ? ctrl.active() : {}) }); }
      catch { return say(500, { message: "no active list" }); }
    }
    const method = /^\/api\/rpc\/opopencode\/(.+)$/.exec(request.url ?? "")?.[1];
    if (method !== undefined) {
      const handler = ctrl.handlers[decodeURIComponent(method)];
      if (!handler) return say(200, { output: { error: `rpc.method_not_found: ${method}` } });
      const { input } = JSON.parse(body || "{}");
      try {
        const value = await handler(input ?? {});
        return say(200, { output: { value: JSON.parse(JSON.stringify(value ?? null)) } });
      } catch (error) {
        return say(200, { output: { error: error instanceof Error ? error.message : String(error) } });
      }
    }
    return say(404, {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as Json).port;
  ctrl.url = `http://127.0.0.1:${port}`;
  ctrl.stop = () => { server.closeAllConnections(); server.close(); };
  closers.push(ctrl.stop);
  return ctrl;
}

async function linked(computers: FakeComputer[]) {
  const dir = await tempDir("local");
  const saved = new Map<string, Json>();
  saved.set("computers", computers.map((each) => ({ name: each.name, url: each.url, token: each.token })));
  const ctx = { app: { version: "2.7.0", channel: "latest" }, storage: { get: async (key: string) => saved.get(key), set: async (key: string, value: Json) => void saved.set(key, value) } };
  const store = new Computers(ctx.storage);
  const handlers = updateHandlers(ctx, store, { pluginDir: dir, pollMs: 10, restartTimeoutMs: 160, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) });
  return { handlers, store, dir };
}

async function waitJob(handlers: Record<string, (input: Json) => Promise<Json>>, name: string): Promise<Json> {
  const end = Date.now() + 4000;
  for (;;) {
    const jobs = await handlers["updates.status"]({});
    const job = jobs[name];
    if (job && job.finishedAt) return job;
    if (Date.now() > end) throw new Error(`job ${name} did not finish: ${JSON.stringify(job)}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("newerVersion compares releases and ignores dev builds", () => {
  assert.equal(newerVersion("2.7.0", "2.7.1"), true);
  assert.equal(newerVersion("2.7.9", "2.7.10"), true);
  assert.equal(newerVersion("2.7.1", "2.7.0"), false);
  assert.equal(newerVersion("2.7.0", "2.7.0"), false);
  assert.equal(newerVersion("local", "2.7.1"), false);
});

test("lists OpenCode and plugin versions, update availability and the git state on each linked computer", async () => {
  const fake = await fakeGit({ behind: 3, onPull: null });
  const remote = await fakeComputer("mac", {
    opencodeVersion: "2.7.0",
    latest: async () => "2.7.1",
    active: () => ({ ses_1: { type: "running" }, ses_2: { type: "running" } }),
    git: fake.git,
  });
  const { handlers } = await linked([remote]);
  const [row] = await handlers["updates.list"]({ refresh: true });
  assert.equal(row.name, "mac");
  assert.equal(row.opencode.version, "2.7.0");
  assert.equal(row.opencode.latest, "2.7.1");
  assert.equal(row.opencode.available, true);
  assert.equal(row.plugin.version, "0.0.1");
  assert.equal(row.plugin.git.state, "behind");
  assert.equal(row.plugin.git.canPull, true);
  assert.match(row.plugin.git.message, /3 new commits/);
  assert.match(row.plugin.git.message, /git pull --ff-only/);
  assert.equal(row.active, 2);
  // With remote equal to current, no update is available.
  const fake2 = await fakeGit({ behind: 0 });
  const remote2 = await fakeComputer("mac", { latest: async () => "2.7.0", git: fake2.git });
  const second = await linked([remote2]);
  const [row2] = await second.handlers["updates.list"]({ refresh: true });
  assert.equal(row2.opencode.available, false);
  assert.equal(row2.plugin.git.state, "up-to-date");
});

test("says so and does nothing to the plugin with local changes or unpushed commits", async () => {
  const dirty = await fakeGit({ status: " M src/index.ts", behind: 2 });
  const remoteDirty = await fakeComputer("dirty", { git: dirty.git });
  const pushy = await fakeGit({ ahead: 2, behind: 1 });
  const remotePushy = await fakeComputer("pushy", { git: pushy.git });
  const { handlers } = await linked([remoteDirty, remotePushy]);

  const [dirtyRow, pushyRow] = await handlers["updates.list"]({ refresh: true });
  assert.equal(dirtyRow.plugin.git.state, "changed");
  assert.equal(dirtyRow.plugin.git.canPull, false);
  assert.match(dirtyRow.plugin.git.message, /local changes/);
  assert.equal(pushyRow.plugin.git.state, "unpushed");
  assert.equal(pushyRow.plugin.git.canPull, false);
  assert.match(pushyRow.plugin.git.message, /2 unpushed commits/);

  const dirtyStart = await handlers["updates.start"]({ name: "dirty", choice: "plugin" });
  assert.equal(dirtyStart.started, true);
  const dirtyJob = await waitJob(handlers, "dirty");
  assert.equal(dirtyJob.ok, true);
  assert.match(dirtyJob.result, /OPopencode on dirty has local changes, so it was left as it is/);
  assert.equal(dirty.s.calls.filter((args: string[]) => args[0] === "pull").length, 0);

  const pushyStart = await handlers["updates.start"]({ name: "pushy", choice: "plugin" });
  assert.equal(pushyStart.started, true);
  const pushyJob = await waitJob(handlers, "pushy");
  assert.equal(pushyJob.ok, true);
  assert.match(pushyJob.result, /OPopencode on pushy has unpushed commits, so it was left as it is/);
  assert.equal(pushy.s.calls.filter((args: string[]) => args[0] === "pull").length, 0);
});

test("pulls the plugin with git pull --ff-only only when it is clean and behind", async () => {
  const dir = await tempDir("pull-target");
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "opopencode", version: "0.0.1" }));
  const fake = await fakeGit({ behind: 2 });
  fake.s.onPull = async () => { await writeFile(join(dir, "package.json"), JSON.stringify({ name: "opopencode", version: "0.0.2" })); };
  const remote = await fakeComputer("mac", {
    git: fake.git,
    latest: async () => "2.7.1",
    // Pull sees the folder above, not the throwaway default one.
    pluginDir: dir,
  });
  const { handlers } = await linked([remote]);
  const answer = await handlers["updates.start"]({ name: "mac", choice: "plugin" });
  assert.equal(answer.started, true);
  const job = await waitJob(handlers, "mac");
  assert.equal(job.ok, true);
  assert.match(job.result, /Updated OPopencode on mac from 0\.0\.1 to 0\.0\.2\./);
  assert.equal(fake.s.calls.filter((args: string[]) => args.join(" ") === "pull --ff-only").length, 1);
  const [row] = await handlers["updates.list"]({ refresh: true });
  assert.equal(row.plugin.version, "0.0.2");
  assert.equal(row.plugin.git.state, "up-to-date");
});

test("updates OpenCode through the fake updater, then polls the version after the restart", async () => {
  let upgradeDone: { code: number; output: string } = { code: 0, output: "Upgrade complete" };
  const remote = await fakeComputer("mac", {
    opencodeVersion: "2.7.0",
    latest: async () => "2.7.1",
    upgrade: async () => upgradeDone,
    restart: async (ctrl) => { ctrl.app.version = "2.7.1"; ctrl.pid += 1; },
  });
  const { handlers } = await linked([remote]);
  const started = await handlers["updates.start"]({ name: "mac", choice: "opencode" });
  assert.equal(started.started, true);
  const job = await waitJob(handlers, "mac");
  assert.equal(job.ok, true);
  assert.match(job.result, /Updated OpenCode on mac from 2\.7\.0 to 2\.7\.1\./);
  assert.equal(remote.upgrades, 1);
  assert.equal(remote.restarts, 1);
  const [row] = await handlers["updates.list"]({ refresh: true });
  assert.equal(row.opencode.version, "2.7.1");
  assert.equal(row.opencode.available, false);
  // Until this process ends no second update starts.
  await remote.handlers["updates.opencode"]({});
  assert.equal(remote.upgrades, 1);
  (globalThis as any).__opopencode_updates.remotes.clear();
  // The updater's skipped case keeps the same version but a new process.
  upgradeDone = { code: 0, output: "OpenCode upgrade skipped: 2.7.1 is already installed" };
  await handlers["updates.start"]({ name: "mac", choice: "opencode", confirmed: true });
  const skipped = await waitJob(handlers, "mac");
  assert.equal(skipped.ok, true);
  assert.match(skipped.result, /OpenCode on mac (restarted on version 2\.7\.1|was already the newest version \(2\.7\.1\))/);
  const last = (await remote.handlers["updates.state"]({ refresh: false })).last;
  assert.equal(last.skipped, true);
  assert.equal(last.ok, true);
});

test("reports an updater failure without restarting, and a restart that never comes back with a plain message", async () => {
  const remote = await fakeComputer("bad", {
    upgrade: async () => ({ code: 1, output: "npm ERR! network down" }),
  });
  const { handlers } = await linked([remote]);
  await handlers["updates.start"]({ name: "bad", choice: "opencode" });
  const failed = await waitJob(handlers, "bad");
  assert.equal(failed.ok, false);
  assert.match(failed.result, /Couldn't update OpenCode on bad: npm ERR! network down/);
  assert.equal(remote.restarts, 0);

  // The service is restarted but never answers again.
  const silent = await fakeComputer("silent", {
    upgrade: async () => ({ code: 0, output: "Upgrade complete" }),
    restart: async (ctrl) => { ctrl.down = true; },
  });
  const second = await linked([silent]);
  await second.handlers["updates.start"]({ name: "silent", choice: "opencode" });
  const gone = await waitJob(second.handlers, "silent");
  assert.equal(gone.ok, false);
  assert.match(gone.result, /OpenCode on silent didn't come back within .* seconds of restarting\. It may still be starting; check it there\./);

  // The restart command runs but the old process keeps answering.
  const stuck = await fakeComputer("stuck");
  const third = await linked([stuck]);
  await third.handlers["updates.start"]({ name: "stuck", choice: "opencode" });
  const old = await waitJob(third.handlers, "stuck");
  assert.equal(old.ok, false);
  assert.match(old.result, /OpenCode on stuck didn't restart \(it still answers as version 2\.7\.0\)\. Restart it there by hand\./);
});

test("asks first when sessions are working there, for one computer and for Update all", async () => {
  let macActive: Json = { ses_a: { type: "running" } };
  const mac = await fakeComputer("mac", {
    active: () => macActive,
    upgrade: async (ctrl) => { return { code: 0, output: `updated-${ctrl.name}` }; },
    restart: async (ctrl) => { ctrl.app.version = "2.7.1"; ctrl.pid += 1; },
  });
  const linux = await fakeComputer("linux", {
    upgrade: async () => ({ code: 0, output: "Upgrade complete" }),
    restart: async (ctrl) => { ctrl.app.version = "2.7.1"; ctrl.pid += 1; },
  });
  const { handlers } = await linked([mac, linux]);

  const blocked = await handlers["updates.start"]({ name: "mac", choice: "opencode", confirmed: false });
  assert.equal(blocked.started, false);
  assert.deepEqual(blocked.needsConfirm, [{ name: "mac", sessions: 1 }]);
  assert.equal(mac.upgrades, 0);
  assert.equal((await handlers["updates.status"]({})).mac, undefined);

  const allBlocked = await handlers["updates.startAll"]({ choice: "opencode", confirmed: false });
  assert.deepEqual(allBlocked.started, []);
  assert.deepEqual(allBlocked.needsConfirm, [{ name: "mac", sessions: 1 }]);
  assert.equal(mac.upgrades, 0);
  assert.equal(linux.upgrades, 0);

  macActive = {};
  const all = await handlers["updates.startAll"]({ choice: "opencode", confirmed: true });
  assert.deepEqual(all.started.sort(), ["linux", "mac"]);
  const [macJob, linuxJob] = await Promise.all([waitJob(handlers, "mac"), waitJob(handlers, "linux")]);
  assert.equal(macJob.ok, true);
  assert.equal(linuxJob.ok, true);
  assert.equal(mac.upgrades, 1);
  assert.equal(linux.upgrades, 1);

  // When the active-session list can't be read, still ask rather than restart sessions unknowingly.
  mac.active = () => { throw new Error("no session list"); };
  const mac2 = await linked([mac]);
  const unknown = await mac2.handlers["updates.start"]({ name: "mac", choice: "plugin", confirmed: false });
  assert.deepEqual(unknown.needsConfirm, [{ name: "mac", sessions: null }]);
});

test("ignores caller input other than the fixed choice and a linked computer's name", async () => {
  let pulled = 0;
  const dir = await tempDir("safe");
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "opopencode", version: "0.0.1" }));
  const fake = await fakeGit({ behind: 1, onPull: async () => { pulled += 1; } });
  const remote = await fakeComputer("mac", {
    git: fake.git,
    upgrade: async (ctrl) => ({ code: 0, output: "Upgrade complete" }),
    restart: async (ctrl) => { ctrl.app.version = "2.7.1"; ctrl.pid += 1; },
  });
  const { handlers } = await linked([remote]);
  await assert.rejects(handlers["updates.start"]({ name: "mac", choice: "rm -rf /" }), /Unknown update choice/);
  await assert.rejects(handlers["updates.start"]({ name: "http://evil.example", choice: "all" }), /No linked computer/);
  // A linked caller can only ask for the fixed update; it can't pass a URL, version or command.
  await remote.handlers["updates.opencode"]({ url: "http://evil.example", version: "9.9.9", method: "curl", command: "rm -rf /" });
  for (let i = 0; i < 50; i++) {
    const status = await handlers["updates.status"]({});
    if (status.mac && status.mac.finishedAt) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(remote.upgrades, 1);
  // updates.plugin ignores the same arguments and only runs the fixed pull once the plugin is clean and behind.
  const answer = await remote.handlers["updates.plugin"]({ url: "http://evil.example", version: "9.9.9", command: "rm -rf /" });
  assert.equal(answer.ok, true);
  assert.equal(pulled, 1);
  assert.deepEqual(fake.s.calls.filter((args: string[]) => args[0] === "pull"), [["pull", "--ff-only"]]);
});

test("lists an unreachable linked computer without failing the others", async () => {
  const remote = await fakeComputer("mac", { latest: async () => "2.7.1" });
  const gone = await fakeComputer("gone");
  gone.stop();
  const { handlers } = await linked([remote, gone]);
  const rows = await handlers["updates.list"]({ refresh: true });
  const mac = rows.find((row: Json) => row.name === "mac");
  const dead = rows.find((row: Json) => row.name === "gone");
  assert.equal(mac.opencode.version, "2.7.0");
  assert.match(dead.error, /can't be reached/);
  assert.equal(dead.opencode.version, null);
});

test("the Unix socket and all update RPCs are declared", () => {
  assert.deepEqual([...UPDATE_METHODS], ["updates.list", "updates.start", "updates.startAll", "updates.status", "updates.state", "updates.opencode", "updates.plugin"]);
});

test("the Linked computers page says what can't be updated from another computer and shows progress", async () => {
  const page: Json = {};
  new Function("module", readFileSync(new URL("../gui/updates.js", import.meta.url), "utf8"))(page);
  const calls: Json[] = [];
  const ui = {
    settingsRow: (props: Json, control: Json) => ({ kind: "row", props, control }),
    row: (props: Json, children: Json[]) => ({ kind: "row-layout", props, children }),
    button: (props: Json) => ({ kind: "button", props }),
  };
  let fire = 0;
  const win = page.exports.setup({}, {
    ui,
    callHome: async (method: string, input: Json) => {
      calls.push({ method, input });
      if (method === "updates.list") return [{
        name: "mac", url: "http://mac", active: 0,
        opencode: { version: "2.7.0", latest: "2.7.1", available: true, error: null },
        plugin: { version: "0.0.1", git: { state: "behind", ahead: 0, behind: 2, canPull: true, message: "update available: 2 new commits (git pull --ff-only)" } },
      }];
      if (method === "updates.status") return {};
      return {};
    },
    attempt: (work: Json) => async (event: Json) => work(event),
    task: { spawn: (work: Json) => { void work(); }, wait: async () => {} },
    changed: { Fire: () => { fire += 1; } },
    say: () => {},
    Dialog: { ConfirmAsync: async () => true },
  });
  await win.refresh(true);
  const nodes = win.rows({ Handler: (fn: Json) => fn });
  assert.equal(nodes.length, 2);
  assert.match(nodes[0].props.description, /desktop app updates itself in its own updater and can't be updated from another computer/);
  assert.match(nodes[1].props.description, /OpenCode 2\.7\.0 · update 2\.7\.1 available/);
  assert.match(nodes[1].props.description, /OPopencode 0\.0\.1 · update available: 2 new commits \(git pull --ff-only\)/);
  assert.equal(nodes[0].control.children[1].props.text, "Update all");
  assert.equal(nodes[1].control.props.text, "Update");
  // A running job shows its progress in the row.
  win.state.jobs = { mac: { name: "mac", phase: "opencode-restart", text: "Restarting OpenCode on mac…", result: "", ok: null, startedAt: 1, finishedAt: null } };
  const busyNodes = win.rows({ Handler: (fn: Json) => fn });
  assert.match(busyNodes[1].props.description, /Restarting OpenCode on mac…/);
  assert.equal(busyNodes[1].control.props.loading, true);
  assert.equal(busyNodes[1].control.props.disabled, true);
  assert.ok(calls.some((call) => call.method === "updates.list"));
  assert.ok(fire > 0);
});

test("a copy OpenCode installed itself is updated by OpenCode, and a folder inside another checkout is left alone", async () => {
  const dir = await tempDir("package");
  await writeFile(join(dir, "package.json"), JSON.stringify({ version: "1.0.0" }));
  const ctx = { app: { version: "2.7.0", channel: "latest" }, storage: { get: async () => undefined, set: async () => {} } };
  const git = await fakeGit({ behind: 3, within: "plugins/opopencode/" });
  const target = "github:m4rocks/opopencode#release";
  let source: Json = { type: "package", target };
  let outdated = true;
  const asked: Json[] = [];
  const own = async (method: string, path: string, body?: Json) => {
    asked.push([method, path, body]);
    if (path === "/api/plugin/update") { outdated = false; return null; }
    return { data: [{ id: "opopencode", source: path.endsWith("/check") && outdated ? { ...source, outdated } : source }] };
  };
  const handlers = updateHandlers(ctx, new Computers(ctx.storage as any), { pluginDir: dir, own, git: git.git, latest: async () => "2.7.0" });
  assert.equal((await handlers["updates.state"]!({ refresh: true })).plugin.git.message, "update available");
  assert.equal((await handlers["updates.plugin"]!({})).updated, true);
  assert.deepEqual(asked.at(-1), ["POST", "/api/plugin/update", { targets: [target] }]);
  assert.equal((await handlers["updates.state"]!({ refresh: true })).plugin.git.message, "up to date");
  assert.equal(git.s?.calls.length ?? 0, 0);

  source = { type: "directory" };
  assert.equal((await handlers["updates.state"]!({ refresh: true })).plugin.git.state, "not-git");
  assert.equal((await handlers["updates.plugin"]!({})).updated, false);
});

test("a check that fails is no good news", async () => {
  for (const [given, why] of [[{ broken: true }, /compare/], [{ fetchFail: true }, /git remote/]] as const) {
    const remote = await fakeComputer(`failing${why.source.length}`, { git: (await fakeGit(given)).git });
    assert.equal((await remote.handlers["updates.state"]({ refresh: true })).plugin.git.state, "error");
    const pulled = await remote.handlers["updates.plugin"]({});
    assert.equal(pulled.ok, false);
    assert.match(pulled.text, why);
  }
});
