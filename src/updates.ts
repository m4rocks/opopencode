import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ask, type Computer, type Computers, plugin } from "./computers.ts";
import { ownServer } from "./move.ts";
import { run } from "./run.ts";
import { said } from "./shared.ts";

type Json = any;

/** RPC names to add to `methods` in src/index.ts; the handlers below go in its handlers map. */
export const UPDATE_METHODS = ["updates.list", "updates.start", "updates.startAll", "updates.status", "updates.state", "updates.opencode", "updates.plugin"] as const;

export interface PluginGit {
  state: "up-to-date" | "behind" | "unpushed" | "changed" | "not-git" | "no-upstream" | "error";
  ahead: number;
  behind: number;
  canPull: boolean;
  message: string;
}
export interface PluginState { version: string; git: PluginGit }
export interface Job {
  name: string;
  phase: "starting" | "plugin" | "opencode-upgrade" | "opencode-restart" | "done";
  text: string;
  result: string;
  ok: boolean | null;
  startedAt: number;
  finishedAt: number | null;
}
interface Last { kind: "opencode"; ok: boolean; from: string; at: number; text?: string; skipped?: boolean; restarting?: boolean }
interface RemoteState {
  job: { kind: "opencode"; phase: "upgrading" | "restarting"; startedAt: number } | null;
  latest?: { key: string; value: { latest: string | null; available: boolean | null; error: string | null }; at: number };
  git?: { value: PluginState; at: number };
}
interface SharedUpdates { jobs: Map<string, Job>; remotes: Map<string, RemoteState>; pulling: Map<string, Promise<Json>> }

const shared: SharedUpdates = ((globalThis as Json).__opopencode_updates ??= { jobs: new Map(), remotes: new Map(), pulling: new Map() });
const LAST_KEY = "updates.last";
const GIT_TTL = 30_000;
const LATEST_TTL = 60_000;
const OUTPUT_TAIL = 2_000;
const CHOICES = ["all", "opencode", "plugin"] as const;
type Choice = (typeof CHOICES)[number];

export interface UpdateOptions {
  ask?: typeof ask;
  plugin?: typeof plugin;
  /** Runs OpenCode's own updater here (`opencode upgrade`). */
  upgrade?: () => Promise<{ code: number | null; output: string }>;
  /** Starts OpenCode's own `opencode service restart` here, detached from this process. */
  restart?: () => Promise<void>;
  /** Runs git here with fixed arguments and no shell. */
  git?: (args: string[], timeout: number) => Promise<{ code: number | null; stdout: string; stderr: string }>;
  /** Asks OpenCode's update service for the newest version in this channel. */
  latest?: (version: string, channel: string) => Promise<string | null>;
  pluginDir?: string;
  /** Asks the OpenCode server this runs in. */
  own?: ReturnType<typeof ownServer>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollMs?: number;
  /** How long OpenCode has to come back after its restart. */
  restartTimeoutMs?: number;
  /** How long the whole OpenCode update and restart may take. */
  upgradeTimeoutMs?: number;
}

/** Whether `latest` is a newer version than `current`. Dev and non-numeric versions never count. */
export function newerVersion(current: string, latest: string): boolean {
  if (latest === "" || latest === current) return false;
  const parts = (value: string) => value.replace(/^v/, "").split("-")[0]!.split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : NaN));
  const [a, b] = [parts(current), parts(latest)];
  if ([...a, ...b].some((part) => Number.isNaN(part))) return false;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const [x, y] = [a[i] ?? 0, b[i] ?? 0];
    if (x !== y) return y > x;
  }
  return false;
}

const tail = (text: string): string => {
  const clean = text.trim();
  return clean.length <= OUTPUT_TAIL ? clean : `…${clean.slice(-(OUTPUT_TAIL - 1))}`;
};
const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;
const firstLine = (text: string): string => text.trim().split(/\r?\n/)[0] ?? "";

async function defaultLatest(version: string, channel: string): Promise<string | null> {
  // The same fixed release endpoint and query as OpenCode's CLI updater, packages/cli/src/services/updater.ts:326-330.
  const url = `https://opencode.ai/update/api/${encodeURIComponent(channel)}/cli/npm?current=${encodeURIComponent(version)}`;
  const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`OpenCode's update service answered ${response.status}`);
  const data = (await response.json()) as Json;
  return typeof data?.version === "string" ? data.version : null;
}

/** The installed OpenCode program to ask to update itself. Tests replace both actions. */
function opencodeCommand(): string {
  const name = basename(process.execPath).toLowerCase();
  return /^opencode(?:-server)?(?:\.exe)?$/.test(name) ? process.execPath : "opencode";
}

export function updateHandlers(ctx: Json, computers: Computers, options: UpdateOptions = {}): Record<string, (input: Json) => Promise<Json>> {
  const app = ctx.app ?? {};
  const pluginDir = options.pluginDir ?? fileURLToPath(new URL("..", import.meta.url));
  const prefix = `${pluginDir}|`;
  const askFn = options.ask ?? ask;
  const pluginFn = options.plugin ?? plugin;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pollMs = options.pollMs ?? 1_000;
  const restartTimeoutMs = options.restartTimeoutMs ?? 120_000;
  const upgradeTimeoutMs = options.upgradeTimeoutMs ?? 10 * 60_000;
  const latestFn = options.latest ?? defaultLatest;
  const git = options.git ?? (async (args: string[], timeout: number) => {
    const ran = await run("git", ["-C", pluginDir, ...args], {
      timeout,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
    });
    return { code: ran.code, stdout: ran.stdout, stderr: ran.stderr };
  });
  const own = options.own ?? ownServer();
  /** What OpenCode installed this plugin from, such as `github:m4rocks/opopencode#release`; null for a folder. */
  const packageOf = async (method: string, path: string, body?: Json): Promise<{ target: string; outdated?: boolean } | null> => {
    const answer = await own(method, path, body);
    const source = (answer?.data ?? answer)?.find?.((each: Json) => each.id === "opopencode")?.source;
    return source?.type === "package" ? source : null;
  };
  const upgradeFn = options.upgrade ?? (async () => {
    const ran = await run(opencodeCommand(), ["upgrade"], { timeout: upgradeTimeoutMs });
    return { code: ran.code, output: [ran.stdout, ran.stderr].filter(Boolean).join("\n").trim() };
  });
  const restartFn = options.restart ?? (async () => {
    // Detached: `service restart` stops the service this plugin runs in (packages/cli/src/commands/handlers/service/restart.ts:13),
    // so it has to finish after we are gone.
    const child = spawn(opencodeCommand(), ["service", "restart"], { detached: true, windowsHide: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  });

  const remoteFor = (): RemoteState => {
    let found = shared.remotes.get(pluginDir);
    if (found === undefined) { found = { job: null }; shared.remotes.set(pluginDir, found); }
    return found;
  };
  const jobKey = (name: string) => `${prefix}${name.toLowerCase()}`;

  async function readLast(): Promise<Last | null> {
    try { return ((await ctx.storage?.get(LAST_KEY)) as Last | undefined) ?? null; } catch { return null; }
  }
  async function writeLast(last: Last): Promise<void> {
    try { await ctx.storage?.set(LAST_KEY, last); } catch { /* The version poll still tells the result. */ }
  }

  async function readPluginVersion(): Promise<string> {
    try {
      const parsed = JSON.parse(await readFile(join(pluginDir, "package.json"), "utf8")) as Json;
      return typeof parsed?.version === "string" ? parsed.version : "unknown";
    } catch { return "unknown"; }
  }

  async function computeGit(fetchRemote: boolean): Promise<PluginState> {
    const version = await readPluginVersion();
    const fail = (state: PluginGit["state"], reason: string): PluginState =>
      ({ version, git: { state, ahead: 0, behind: 0, canPull: false, message: reason } });
    const call = async (args: string[], timeout = 30_000) => {
      try { return await git(args, timeout); } catch (error) { return { code: 1, stdout: "", stderr: said(error) }; }
    };
    // OpenCode updates what it installed itself.
    const installed = await packageOf("GET", "/api/plugin").catch(() => null);
    if (installed !== null) {
      try {
        const outdated = (await packageOf("POST", "/api/plugin/check", { target: installed.target }))?.outdated === true;
        return { version, git: { state: outdated ? "behind" : "up-to-date", ahead: 0, behind: outdated ? 1 : 0, canPull: outdated, message: outdated ? "update available" : "up to date" } };
      } catch (error) { return fail("error", `couldn't check for a new version: ${said(error)}`); }
    }
    // The checkout's own top, not one the folder happens to be in, such as a home folder kept in git.
    const within = await call(["rev-parse", "--show-prefix"]);
    if (within.code !== 0 || within.stdout.trim() !== "") return fail("not-git", "not a git checkout; update it where it was installed");
    const status = await call(["status", "--porcelain"]);
    if (status.code !== 0) return fail("error", `couldn't check its git checkout: ${firstLine(status.stderr || status.stdout) || "git failed"}`);
    if (status.stdout.trim() !== "") return fail("changed", "local changes; not updated automatically");
    const upstream = await call(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
    if (upstream.code !== 0) return fail("no-upstream", "no upstream branch; can't tell if it's up to date");
    if (fetchRemote) {
      const fetched = await call(["fetch", "--quiet"], 30_000);
      if (fetched.code !== 0) return fail("error", `couldn't check its git remote: ${firstLine(fetched.stderr || fetched.stdout) || "git fetch failed"}`);
    }
    const counted = await call(["rev-list", "--left-right", "--count", "@{u}...HEAD"]);
    const [behind, ahead] = counted.code === 0 ? counted.stdout.trim().split(/\s+/).map(Number) : [];
    if (!Number.isInteger(behind) || !Number.isInteger(ahead)) return fail("error", `couldn't compare it with its remote: ${firstLine(counted.stderr) || "git failed"}`);
    if (ahead > 0) {
      const both = behind > 0 ? ` and ${plural(behind, "new commit")}` : "";
      return { version, git: { state: "unpushed", ahead, behind, canPull: false, message: `has ${plural(ahead, "unpushed commit")}${both}; not updated automatically` } };
    }
    if (behind > 0) return { version, git: { state: "behind", ahead, behind, canPull: true, message: `update available: ${plural(behind, "new commit")} (git pull --ff-only)` } };
    return { version, git: { state: "up-to-date", ahead: 0, behind: 0, canPull: false, message: "up to date" } };
  }

  async function pluginState(refresh: boolean): Promise<PluginState> {
    const remote = remoteFor();
    const version = await readPluginVersion();
    const cached = remote.git;
    if (!refresh && cached !== undefined && now() - cached.at < GIT_TTL && cached.value.version === version) return cached.value;
    const value = await computeGit(true);
    remote.git = { value, at: now() };
    return value;
  }

  async function checkLatest(refresh: boolean): Promise<{ latest: string | null; available: boolean | null; error: string | null }> {
    const version = String(app.version ?? "unknown");
    const channel = String(app.channel ?? "latest");
    const key = `${version}|${channel}`;
    const remote = remoteFor();
    if (!refresh && remote.latest !== undefined && remote.latest.key === key && now() - remote.latest.at < LATEST_TTL) return remote.latest.value;
    let value: { latest: string | null; available: boolean | null; error: string | null };
    if (channel === "local" || version === "local" || !/^\d+\.\d+/.test(version)) {
      value = { latest: null, available: null, error: "this copy runs from a source checkout or dev build and doesn't update itself" };
    } else {
      try {
        const latest = await latestFn(version, channel);
        value = latest === null
          ? { latest: null, available: null, error: "OpenCode's update service didn't name a version" }
          : { latest, available: newerVersion(version, latest), error: null };
      } catch (error) {
        value = { latest: null, available: null, error: `couldn't reach OpenCode's update service: ${said(error)}` };
      }
    }
    remote.latest = { key, value, at: now() };
    return value;
  }

  async function remoteState(refresh: boolean): Promise<Json> {
    const version = String(app.version ?? "unknown");
    const channel = String(app.channel ?? "latest");
    const [checked, pluginStateNow, last] = await Promise.all([checkLatest(refresh), pluginState(refresh), readLast()]);
    const remote = remoteFor();
    return {
      opencode: { version, channel, latest: checked.latest, available: checked.available, error: checked.error },
      plugin: pluginStateNow,
      job: remote.job === null ? null : { ...remote.job },
      last,
    };
  }

  async function startOpenCode(): Promise<Json> {
    const remote = remoteFor();
    if (remote.job !== null) return { started: false, text: "An OpenCode update is already running on this computer." };
    const from = String(app.version ?? "unknown");
    const job: NonNullable<RemoteState["job"]> = { kind: "opencode", phase: "upgrading", startedAt: now() };
    remote.job = job;
    void (async () => {
      try {
        const ran = await upgradeFn();
        const output = tail(ran.output);
        if (ran.code !== 0) {
          await writeLast({ kind: "opencode", ok: false, from, at: now(), text: output || `OpenCode's updater exited with code ${ran.code}` });
          remote.job = null;
          return;
        }
        const skipped = /upgrade skipped|already installed/i.test(output);
        // Write the outcome before the restart stops this process; the new process reads it from storage.
        await writeLast({ kind: "opencode", ok: true, restarting: true, skipped, from, at: now(), text: output });
        job.phase = "restarting";
        await restartFn();
        // This process is about to end. Until then a second update must not start, and one that never ends has to let go.
        setTimeout(() => { if (remote.job === job) remote.job = null; }, restartTimeoutMs).unref();
      } catch (error) {
        await writeLast({ kind: "opencode", ok: false, from, at: now(), text: `OpenCode's update failed: ${said(error)}` });
        remote.job = null;
      }
    })();
    return { started: true };
  }

  async function pullPlugin(): Promise<Json> {
    const running = shared.pulling.get(pluginDir);
    if (running !== undefined) return running;
    const work = (async (): Promise<Json> => {
      const remote = remoteFor();
      const before = await computeGit(true);
      remote.git = { value: before, at: now() };
      const version = before.version;
      if (before.git.state === "error") return { ok: false, updated: false, version, text: before.git.message };
      if (!before.git.canPull) return { ok: true, updated: false, skipped: true, version, state: before.git.state, message: before.git.message };
      const installed = await packageOf("GET", "/api/plugin").catch(() => null);
      if (installed !== null) {
        try { await own("POST", "/api/plugin/update", { targets: [installed.target] }); }
        catch (error) { return { ok: false, updated: false, version, text: said(error) }; }
        delete remote.git;
        return { ok: true, updated: true, version: "the newest version", from: version };
      }
      let pulled: { code: number | null; stdout: string; stderr: string };
      try { pulled = await git(["pull", "--ff-only"], 120_000); }
      catch (error) { return { ok: false, updated: false, version, text: `git pull --ff-only failed: ${said(error)}` }; }
      if (pulled.code !== 0) {
        return { ok: false, updated: false, version, text: `git pull --ff-only failed: ${tail([pulled.stderr, pulled.stdout].filter(Boolean).join("\n")) || `git exited with code ${pulled.code}`}` };
      }
      const after = await computeGit(false);
      remote.git = { value: after, at: now() };
      return { ok: true, updated: true, version: after.version, from: version };
    })().finally(() => shared.pulling.delete(pluginDir));
    shared.pulling.set(pluginDir, work);
    return work;
  }

  /** How many sessions run on that computer now; "unknown" when it answered badly, "unreachable" when it didn't answer. */
  async function activeOn(computer: Computer): Promise<number | "unknown" | "unreachable"> {
    try {
      const answer = await askFn(computer, "GET", "/api/session/active", undefined, 8_000);
      return Object.keys(answer?.data ?? {}).length;
    } catch (error) {
      return /can't be reached/.test(said(error)) ? "unreachable" : "unknown";
    }
  }

  async function needsConfirm(all: Computer[]): Promise<{ name: string; sessions: number | null }[]> {
    const checks = await Promise.all(all.map(async (computer) => ({ name: computer.name, active: await activeOn(computer) })));
    return checks
      .filter((each) => each.active === "unknown" || (typeof each.active === "number" && each.active > 0))
      .map((each) => ({ name: each.name, sessions: typeof each.active === "number" ? each.active : null }));
  }

  function explain(error: unknown, name: string): string {
    const text = said(error);
    if (text.includes("rpc.method_not_found")) return `OPopencode on ${name} is too old to update from here. Update it there first.`;
    if (text.includes("doesn't have OPopencode")) return `OPopencode isn't running on ${name}.`;
    return text;
  }

  function publicJob(name: string): Job | null {
    const found = shared.jobs.get(jobKey(name));
    return found === undefined ? null : { ...found };
  }

  function addLine(job: Job, line: string): void {
    job.result = job.result === "" ? line : `${job.result}\n${line}`;
  }

  function finish(job: Job, ok: boolean): void {
    job.ok = ok;
    job.phase = "done";
    job.finishedAt = now();
    job.text = ok ? "Done" : "Failed";
  }

  function startJob(computer: Computer, choice: Choice): Job {
    const key = jobKey(computer.name);
    const existing = shared.jobs.get(key);
    if (existing !== undefined && existing.finishedAt === null) return existing;
    const job: Job = { name: computer.name, phase: "starting", text: "Starting…", result: "", ok: null, startedAt: now(), finishedAt: null };
    shared.jobs.set(key, job);
    void runJob(job, computer, choice).catch((error) => {
      addLine(job, `Update failed: ${said(error)}`);
      finish(job, false);
    });
    return job;
  }

  async function runJob(job: Job, computer: Computer, choice: Choice): Promise<void> {
    let ok = true;
    if (choice === "all" || choice === "plugin") {
      job.phase = "plugin";
      job.text = `Updating OPopencode on ${computer.name}…`;
      try {
        const answer = await pluginFn(computer, "updates.plugin", {}, 150_000);
        if (answer.ok === false) {
          ok = false;
          addLine(job, `Couldn't update OPopencode on ${computer.name}: ${answer.text || "git pull --ff-only failed"}`);
        } else if (answer.updated) {
          addLine(job, answer.from && answer.from !== answer.version
            ? `Updated OPopencode on ${computer.name} from ${answer.from} to ${answer.version}.`
            : `Pulled OPopencode on ${computer.name} (version ${answer.version}).`);
        } else {
          addLine(job, `OPopencode on ${computer.name} ${pulledNote(answer) || "is already up to date"}.`);
        }
      } catch (error) {
        ok = false;
        addLine(job, `Couldn't update OPopencode on ${computer.name}: ${explain(error, computer.name)}`);
      }
    }
    if (choice === "all" || choice === "opencode") {
      job.phase = "opencode-upgrade";
      job.text = `Updating OpenCode on ${computer.name}…`;
      const result = await updateOpenCode(job, computer);
      addLine(job, result.text);
      if (!result.ok) ok = false;
    }
    finish(job, ok);
  }

  function pulledNote(answer: Json): string {
    switch (answer.state) {
      case "changed": return "has local changes, so it was left as it is";
      case "unpushed": return "has unpushed commits, so it was left as it is";
      case "not-git": return "isn't a git checkout, so update it where it was installed";
      case "no-upstream": return "has no upstream branch, so git pull can't update it";
      case "error": return `couldn't check its git checkout: ${String(answer.message ?? "").replace(/^couldn't check its git checkout: /, "")}`;
      default: return "is already up to date";
    }
  }

  async function updateOpenCode(job: Job, computer: Computer): Promise<{ ok: boolean; text: string }> {
    let before: Json;
    try { before = await askFn(computer, "GET", "/api/info", undefined, 8_000); }
    catch (error) { return { ok: false, text: `Couldn't reach ${computer.name}: ${said(error)}` }; }
    let baselineAt = 0;
    try {
      const state = await pluginFn(computer, "updates.state", { refresh: false }, 30_000);
      baselineAt = typeof state?.last?.at === "number" ? state.last.at : 0;
      const started = await pluginFn(computer, "updates.opencode", {}, 20_000);
      if (started?.started === false) return { ok: false, text: started.text || `An OpenCode update is already running on ${computer.name}.` };
    } catch (error) {
      return { ok: false, text: `Couldn't update OpenCode on ${computer.name}: ${explain(error, computer.name)}` };
    }

    const startedAt = now();
    let restartSeenAt: number | null = null;
    let skipped = false;
    const startRestartClock = () => {
      if (restartSeenAt !== null) return;
      restartSeenAt = now();
      job.phase = "opencode-restart";
      job.text = `Restarting OpenCode on ${computer.name}…`;
    };

    for (;;) {
      let info: Json = null;
      try { info = await askFn(computer, "GET", "/api/info", undefined, 5_000); } catch {}
      if (info !== null && typeof info.version === "string") {
        const changed = info.version !== before.version || (info.pid !== undefined && before.pid !== undefined && info.pid !== before.pid);
        if (changed) {
          return {
            ok: true,
            text: info.version !== before.version
              ? `Updated OpenCode on ${computer.name} from ${before.version} to ${info.version}.`
              : skipped
                ? `OpenCode on ${computer.name} was already the newest version (${info.version}).`
                : `OpenCode on ${computer.name} restarted on version ${info.version}.`,
          };
        }
        // Still the old process: see what its updater says, so a failure is shown without waiting for the timeout.
        try {
          const state = await pluginFn(computer, "updates.state", { refresh: false }, 5_000);
          if (state?.job?.kind === "opencode") {
            job.phase = state.job.phase === "restarting" ? "opencode-restart" : "opencode-upgrade";
            job.text = state.job.phase === "restarting" ? `Restarting OpenCode on ${computer.name}…` : `Updating OpenCode on ${computer.name}…`;
            if (state.job.phase === "restarting") startRestartClock();
          }
          const last = state?.last;
          if (last !== null && last !== undefined && last.kind === "opencode" && (last.at ?? 0) > baselineAt) {
            if (last.ok === false) return { ok: false, text: `Couldn't update OpenCode on ${computer.name}: ${last.text || "the updater failed"}` };
            skipped ||= last.skipped === true;
            if (last.restarting || last.ok === true) startRestartClock();
          }
        } catch {}
      } else {
        startRestartClock();
      }

      const current = now();
      if (restartSeenAt !== null && current - restartSeenAt >= restartTimeoutMs) {
        const seconds = Math.round(restartTimeoutMs / 100) / 10;
        return {
          ok: false,
          text: info !== null
            ? `OpenCode on ${computer.name} didn't restart (it still answers as version ${info.version}). Restart it there by hand.`
            : `OpenCode on ${computer.name} didn't come back within ${seconds} seconds of restarting. It may still be starting; check it there.`,
        };
      }
      if (current - startedAt >= upgradeTimeoutMs) {
        return { ok: false, text: `Updating OpenCode on ${computer.name} didn't finish within ${Math.round(upgradeTimeoutMs / 60_000)} minutes.` };
      }
      await sleep(pollMs);
    }
  }

  async function list(input: Json): Promise<Json> {
    const refresh = input?.refresh === true;
    const all = await computers.list();
    return Promise.all(all.map(async (computer) => {
      const [infoR, activeR, stateR] = await Promise.allSettled([
        askFn(computer, "GET", "/api/info", undefined, 8_000),
        activeOn(computer),
        pluginFn(computer, "updates.state", { refresh }, 30_000),
      ]);
      const info = infoR.status === "fulfilled" ? (infoR.value as Json) : null;
      const active = activeR.status === "fulfilled" && typeof activeR.value === "number" ? activeR.value : null;
      const job = publicJob(computer.name);
      if (stateR.status === "fulfilled") {
        const state = stateR.value as Json;
        return {
          name: computer.name, url: computer.url, active, job,
          opencode: { version: info?.version ?? state.opencode.version, latest: state.opencode.latest, available: state.opencode.available, error: state.opencode.error ?? null },
          plugin: state.plugin,
        };
      }
      const error = explain(stateR.reason, computer.name);
      return {
        name: computer.name, url: computer.url, active, job, error,
        opencode: {
          version: info?.version ?? null, latest: null, available: null,
          error: info ? "update OPopencode there first to check and update OpenCode from here" : null,
        },
        plugin: null,
      };
    }));
  }

  function choiceOf(input: unknown): Choice {
    if (input === undefined || input === null) return "all";
    if (!CHOICES.includes(input as Choice)) throw new Error("Unknown update choice");
    return input as Choice;
  }

  async function start(input: Json): Promise<Json> {
    const computer = await computers.named(typeof input?.name === "string" ? input.name : "");
    const choice = choiceOf(input?.choice);
    const confirm = await needsConfirm([computer]);
    if (confirm.length > 0 && input?.confirmed !== true) return { started: false, needsConfirm: confirm };
    const job = startJob(computer, choice);
    return { started: true, job: { ...job } };
  }

  async function startAll(input: Json): Promise<Json> {
    const choice = choiceOf(input?.choice);
    const all = await computers.list();
    const confirm = await needsConfirm(all);
    if (confirm.length > 0 && input?.confirmed !== true) return { started: [], needsConfirm: confirm };
    for (const computer of all) startJob(computer, choice);
    return { started: all.map((computer) => computer.name), needsConfirm: [] };
  }

  function status(): Json {
    const jobs: Json = {};
    for (const [key, job] of shared.jobs) if (key.startsWith(prefix)) jobs[job.name] = { ...job };
    return jobs;
  }

  return {
    "updates.list": async (input) => list(input ?? {}),
    "updates.start": async (input) => start(input ?? {}),
    "updates.startAll": async (input) => startAll(input ?? {}),
    "updates.status": async () => status(),
    "updates.state": async (input) => remoteState(input?.refresh === true),
    "updates.opencode": async () => startOpenCode(),
    "updates.plugin": async () => pullPlugin(),
  };
}
