import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ask, type Computer, type Computers, plugin } from "./computers.ts";
import { blood, flow, type Hands } from "./core.ts";
import { ownServer } from "./move.ts";
import { run } from "./run.ts";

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
export const newerVersion = (current: string, latest: string): boolean => blood("updates.newer", [current, latest]);

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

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

  const hands: Hands = {
    "plugin.version": readPluginVersion, package: packageOf, git, own, now, latest: latestFn, upgrade: upgradeFn, restart: restartFn,
    ask: (computer, method, path, body, timeout) => askFn(computer, method, path, body ?? undefined, timeout), plugin: pluginFn,
    "git.seen": (value: PluginState | null) => { const remote = remoteFor(); if (value === null) delete remote.git; else remote.git = { value, at: now() }; },
    last: (last: Last) => writeLast({ ...last, at: now() }), restarting: () => { const { job } = remoteFor(); if (job !== null) job.phase = "restarting"; },
    patience: () => ({ restart: restartTimeoutMs, upgrade: upgradeTimeoutMs }), pause: () => sleep(pollMs),
  };

  async function pluginState(refresh: boolean): Promise<PluginState> {
    const remote = remoteFor();
    const version = await readPluginVersion();
    const cached = remote.git;
    if (!refresh && cached !== undefined && now() - cached.at < GIT_TTL && cached.value.version === version) return cached.value;
    const value: PluginState = await flow("updates.plugin", [true], hands);
    remote.git = { value, at: now() };
    return value;
  }

  async function checkLatest(refresh: boolean): Promise<{ latest: string | null; available: boolean | null; error: string | null }> {
    const version = String(app.version ?? "unknown");
    const channel = String(app.channel ?? "latest");
    const key = `${version}|${channel}`;
    const remote = remoteFor();
    if (!refresh && remote.latest !== undefined && remote.latest.key === key && now() - remote.latest.at < LATEST_TTL) return remote.latest.value;
    const value = await flow("updates.latest", [version, channel], hands);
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
    remote.job = { kind: "opencode", phase: "upgrading", startedAt: now() };
    void flow("updates.upgrade", [from], hands).catch(() => {}).finally(() => { remote.job = null; });
    return { started: true };
  }

  async function pullPlugin(): Promise<Json> {
    const running = shared.pulling.get(pluginDir);
    if (running !== undefined) return running;
    const work = flow("updates.pull", [], hands).finally(() => shared.pulling.delete(pluginDir));
    shared.pulling.set(pluginDir, work);
    return work;
  }

  const needsConfirm = (all: Computer[]): Promise<{ name: string; sessions: number | null }[]> => flow("updates.confirm", [all], hands);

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
      addLine(job, `Update failed: ${message(error)}`);
      finish(job, false);
    });
    return job;
  }

  async function runJob(job: Job, computer: Computer, choice: Choice): Promise<void> {
    finish(job, await flow("updates.job", [computer, choice], { ...hands, job: (now: Partial<Job>) => { Object.assign(job, now); }, "job.line": (line: string) => { addLine(job, line); } }));
  }

  async function list(input: Json): Promise<Json> {
    const all = await computers.list();
    return flow("updates.list", [all, all.map((computer) => publicJob(computer.name)), input?.refresh === true], hands);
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
