import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";

import { Agent, initialize } from "./acp-client.ts";
import type { Store } from "./computers.ts";
import { must, run } from "./run.ts";

export interface Window { label: string; used: number; resetsAt: number | null; minutes: number | null; ahead: number | null }
export interface Limits { id: string; name: string; windows: Window[]; error?: string }

const time = (value: unknown): number | null => {
  if (typeof value === "number") return value * 1000;
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isNaN(parsed) ? null : parsed;
};

/** Percentage points spent beyond the share of the window that has passed; negative when behind. */
export function aheadOf(used: number, resetsAt: number | null, minutes: number | null, now = Date.now()): number | null {
  if (resetsAt === null || minutes === null) return null;
  const length = minutes * 60_000;
  const start = resetsAt - length;
  if (now < start || now >= resetsAt) return null;
  return Math.round(used - ((now - start) / length) * 100);
}

const window = (label: string, used: unknown, resets: unknown, minutes: number | null): Window[] => {
  if (typeof used !== "number" || !Number.isFinite(used)) return [];
  const resetsAt = time(resets);
  const percent = Math.round(Math.min(Math.max(used, 0), 100));
  return [{ label, used: percent, resetsAt, minutes, ahead: aheadOf(percent, resetsAt, minutes) }];
};

/** Antigravity keeps the limits of its Gemini models and its Claude and GPT models apart, and Claude has some for one model. */
export function windowsOf(found: Limits | undefined, model?: string | null): Window[] {
  const all = found?.windows ?? [];
  const family = /opus|sonnet|haiku|fable/i.exec(model ?? "")?.[0].toLowerCase();
  if (found?.id === "claude" && family) return all.filter((each) => !/^(opus|sonnet) /i.test(each.label) || each.label.toLowerCase().startsWith(family));
  if (found?.id !== "antigravity" || !model) return all;
  if (!all.some((each) => each.label.includes(", "))) return all;
  const wantsClaude = /^(?:claude|gpt)/i.test(model);
  return all.filter((each) => {
    const cut = each.label.lastIndexOf(", ");
    const group = cut < 0 ? "" : each.label.slice(0, cut).toLowerCase();
    return wantsClaude ? group.includes("claude") || group.includes("gpt") : group.includes("gemini");
  });
}

// Claude Agent's provider passes plan usage from Claude Code without reading its sign-in: the finish metadata of each
// step has the latest rate_limit_event, failures carry the refused window, and Claude Code itself answers `get_usage`
// without a model turn. Read at most once per window and keep the last reading for restarts.
const CLAUDE_WINDOWS: Record<string, { label: string; minutes: number }> = {
  five_hour: { label: "5 hours", minutes: 300 },
  seven_day: { label: "Week", minutes: 10080 },
  seven_day_opus: { label: "Opus week", minutes: 10080 },
  seven_day_sonnet: { label: "Sonnet week", minutes: 10080 },
};
const CLAUDE_ORDER = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"];
const CLAUDE_KEY = "limits.claude";
const CLAUDE_ARGS = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--no-session-persistence", "--strict-mcp-config", "--permission-mode", "dontAsk", "--setting-sources", "", "--tools", ""];
const CLAUDE_INPUT = [
  JSON.stringify({ type: "control_request", request_id: "initialize", request: { subtype: "initialize" } }),
  JSON.stringify({ type: "control_request", request_id: "usage", request: { subtype: "get_usage", skip_behaviors: true } }),
  "",
].join("\n");

export interface ClaudeReading { id: string; used: number; resetsAt: number | null }
export interface ClaudeUsage { readings: ClaudeReading[]; available: boolean }
interface StoredClaudeWindow { used: number; resetsAt: number | null }
interface ClaudeState { at: number; windows: Record<string, StoredClaudeWindow>; store?: Store; loading?: Promise<void> }

const isObject = (value: unknown): value is Record<string, any> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The finish metadata OpenCode keeps on a Claude Agent step: core stores it under the provider's key. */
export function claudeRateLimitOf(native: unknown): unknown {
  if (!isObject(native)) return undefined;
  if (native.rateLimit !== undefined) return native.rateLimit;
  const provider = native["claude-agent"];
  return isObject(provider) ? provider.rateLimit : undefined;
}

/** Read the windows in a Claude Code rate_limit_event or refused rate_limit_info. */
export function claudeReadings(info: unknown): ClaudeReading[] {
  if (!isObject(info)) return [];
  const type = typeof info.rateLimitType === "string" ? info.rateLimitType : undefined;
  const rejected = info.status === "rejected";
  const percent = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? Math.min(Math.max(value * 100, 0), 100) : null);
  const top = (): number | null => (rejected && type !== undefined ? 100 : percent(info.utilization));
  const found = new Map<string, ClaudeReading>();
  if (isObject(info.unifiedWindows)) {
    for (const [id, value] of Object.entries(info.unifiedWindows)) {
      if (!(id in CLAUDE_WINDOWS) || !isObject(value)) continue;
      const same = id === type;
      const used = same && rejected ? 100 : (percent(value.utilization) ?? (same ? top() : null));
      if (used === null) continue;
      found.set(id, { id, used, resetsAt: time(value.resetsAt ?? value.resets_at) ?? (same ? time(info.resetsAt) : null) });
    }
  }
  if (type !== undefined && type in CLAUDE_WINDOWS && !found.has(type)) {
    const used = top();
    if (used !== null) found.set(type, { id: type, used, resetsAt: time(info.resetsAt) });
  }
  return [...found.values()];
}

/** Read the plan rate-limit rows of Claude Code's get_usage control response (utilization is 0-100). */
export function claudeUsageAnswer(response: unknown): ClaudeUsage {
  if (!isObject(response) || !isObject(response.rate_limits)) return { readings: [], available: false };
  const readings: ClaudeReading[] = [];
  for (const id of CLAUDE_ORDER) {
    const bucket = response.rate_limits[id];
    if (!isObject(bucket)) continue;
    const value = typeof bucket.utilization_precise === "number" && Number.isFinite(bucket.utilization_precise) ? bucket.utilization_precise : bucket.utilization;
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    readings.push({ id, used: Math.min(Math.max(value, 0), 100), resetsAt: time(bucket.resets_at) });
  }
  return { readings, available: response.rate_limits_available !== false };
}

const claudeState = (): ClaudeState => ((globalThis as any).__opopencode_claude_limits ??= { at: 0, windows: {} });
const claudeWrite: { last: Promise<unknown> } = ((globalThis as any).__opopencode_claude_write ??= { last: Promise.resolve() });

/** Clears the in-memory reading; the next restore reads what storage kept. Used by tests. */
export function resetClaude(): void {
  const state = claudeState();
  state.at = 0;
  state.windows = {};
  delete state.store;
  delete state.loading;
}

function storedClaude(value: unknown): { at: number; windows: Record<string, StoredClaudeWindow> } | null {
  if (!isObject(value) || !isObject(value.windows)) return null;
  const windows: Record<string, StoredClaudeWindow> = {};
  for (const [id, saved] of Object.entries(value.windows)) {
    if (!(id in CLAUDE_WINDOWS) || !isObject(saved) || typeof saved.used !== "number" || !Number.isFinite(saved.used)) continue;
    if (saved.resetsAt !== null && typeof saved.resetsAt !== "number") continue;
    windows[id] = { used: Math.min(Math.max(saved.used, 0), 100), resetsAt: saved.resetsAt };
  }
  return { at: typeof value.at === "number" && Number.isFinite(value.at) ? value.at : 0, windows };
}

function pruneClaude(now: number): boolean {
  const state = claudeState();
  let changed = false;
  for (const [id, saved] of Object.entries(state.windows)) {
    if (saved.resetsAt !== null && saved.resetsAt <= now) { delete state.windows[id]; changed = true; }
  }
  return changed;
}

function persistClaude(): Promise<void> {
  const state = claudeState();
  const store = state.store;
  if (store === undefined) return Promise.resolve();
  const saved = { at: state.at, windows: Object.fromEntries(Object.entries(state.windows).map(([id, each]) => [id, { ...each }])) };
  const next = claudeWrite.last.catch(() => {}).then(() => store.set(CLAUDE_KEY, saved));
  claudeWrite.last = next;
  return next.then(() => {});
}

export function claudeWindows(now = Date.now()): Window[] {
  const state = claudeState();
  return CLAUDE_ORDER.flatMap((id) => {
    const saved = state.windows[id];
    if (saved === undefined || (saved.resetsAt !== null && saved.resetsAt <= now)) return [];
    const meta = CLAUDE_WINDOWS[id]!;
    const used = Math.round(Math.min(Math.max(saved.used, 0), 100));
    return [{ label: meta.label, used, resetsAt: saved.resetsAt, minutes: meta.minutes, ahead: aheadOf(used, saved.resetsAt, meta.minutes, now) }];
  });
}

function publishClaude(now: number): void {
  const windows = claudeWindows(now);
  const entry = shared.get("claude");
  if (entry !== undefined) entry.last = windows.length === 0 ? undefined : { id: "claude", name: "Claude", windows };
}

async function applyClaude(readings: ClaudeReading[], now: number): Promise<boolean> {
  const state = claudeState();
  let changed = pruneClaude(now);
  for (const reading of readings) {
    if (!(reading.id in CLAUDE_WINDOWS)) continue;
    if (reading.resetsAt !== null && reading.resetsAt <= now) continue;
    const existing = state.windows[reading.id];
    let used = Math.min(Math.max(reading.used, 0), 100);
    // The same window's usage only grows; a refused or fuller reading must not fall back to an earlier/lower one.
    if (existing !== undefined && reading.resetsAt !== null && existing.resetsAt === reading.resetsAt && existing.used > used) used = existing.used;
    let resetsAt = reading.resetsAt;
    if (resetsAt === null && existing !== undefined && existing.resetsAt !== null && existing.resetsAt > now) resetsAt = existing.resetsAt;
    if (existing === undefined || existing.used !== used || existing.resetsAt !== resetsAt) {
      state.windows[reading.id] = { used, resetsAt };
      changed = true;
    }
  }
  if (changed) {
    state.at = Math.max(state.at, now);
    publishClaude(now);
    await persistClaude();
  }
  return changed;
}

/** Restore the saved reading once; the storage is shared by every project folder in this server. */
export async function restoreClaude(store: Store): Promise<void> {
  const state = claudeState();
  state.store = store;
  if (state.loading !== undefined) return state.loading;
  state.loading = (async () => {
    let saved: unknown;
    try { saved = await store.get(CLAUDE_KEY); } catch { saved = undefined; }
    const parsed = storedClaude(saved);
    if (parsed !== null) {
      // A reading that arrived while storage was being read stays newer than the saved one.
      state.windows = { ...parsed.windows, ...state.windows };
      state.at = Math.max(state.at, parsed.at);
    }
    if (pruneClaude(Date.now())) await persistClaude().catch(() => {});
  })();
  await state.loading;
}

/** Remember one rate_limit_info from a step or a refusal. */
export async function rememberClaude(info: unknown, now = Date.now()): Promise<boolean> {
  const readings = claudeReadings(info);
  if (readings.length === 0) return false;
  return applyClaude(readings, now);
}

/** Environment the Claude Agent provider would give Claude Code for this connection. */
export function claudeEnv(provider: unknown): NodeJS.ProcessEnv | undefined {
  if (!isObject(provider)) return undefined;
  const settings = isObject(provider.settings) ? provider.settings : {};
  const env: NodeJS.ProcessEnv = {};
  if (typeof settings.baseURL === "string") env.ANTHROPIC_BASE_URL = settings.baseURL;
  if (typeof settings.apiKey === "string") env.ANTHROPIC_API_KEY = settings.apiKey;
  if (typeof settings.authToken === "string") env.ANTHROPIC_AUTH_TOKEN = settings.authToken;
  const dirs = (Array.isArray(settings.configDir) ? settings.configDir : [settings.configDir]).filter((each: unknown): each is string => typeof each === "string");
  if (dirs.length > 0) env.CLAUDE_CONFIG_DIR = resolve(dirs[0]!.replace(/^~\//, `${homedir()}/`));
  if (isObject(provider.headers)) {
    const headers = Object.entries(provider.headers).filter(([, value]) => typeof value === "string").map(([name, value]) => `${name}: ${value}`);
    if (headers.length > 0) env.ANTHROPIC_CUSTOM_HEADERS = headers.join("\n");
  }
  if (isObject(provider.body) && Object.keys(provider.body).length > 0) env.CLAUDE_CODE_EXTRA_BODY = JSON.stringify(provider.body);
  return Object.keys(env).length > 0 ? env : undefined;
}

/** Ask Claude Code's own CLI for its plan usage without sending a prompt or reading its stored sign-in. */
export async function claudeUsage(read: typeof must = must, env?: NodeJS.ProcessEnv): Promise<unknown> {
  const merged: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CODE_ENTRYPOINT: "opencode", ...env };
  const answer = await read(merged.OPENCODE_CLAUDE_PATH || "claude", CLAUDE_ARGS, { cwd: tmpdir(), env: merged, input: CLAUDE_INPUT, timeout: 20_000 });
  let usage: unknown;
  for (const line of answer.split("\n")) {
    if (line.trim() === "") continue;
    let message: any;
    try { message = JSON.parse(line); } catch { continue; }
    if (message?.type !== "control_response") continue;
    const response = message.response;
    if (response?.request_id === "usage") {
      if (response.subtype !== "success") throw new Error(typeof response.error === "string" ? response.error : "Claude Code could not report its usage");
      usage = response.response;
    } else if (response?.request_id === "initialize" && response.subtype !== "success") {
      throw new Error(typeof response.error === "string" ? response.error : "Claude Code could not start");
    }
  }
  if (usage === undefined) throw new Error("Claude Code did not report its usage");
  return usage;
}

export interface ClaudeReadOptions { env?: NodeJS.ProcessEnv; now?: number; usage?: () => Promise<unknown> }

export async function readClaude(options: ClaudeReadOptions = {}): Promise<Window[]> {
  const now = options.now ?? Date.now();
  if (pruneClaude(now)) await persistClaude().catch(() => {});
  let answer: ClaudeUsage | null = null;
  try {
    answer = claudeUsageAnswer(await (options.usage ? options.usage() : claudeUsage(must, options.env)));
    if (answer.readings.length > 0) await applyClaude(answer.readings, now);
  } catch {
    // Keep the last reading when Claude Code cannot be asked right now.
  }
  pruneClaude(now);
  const windows = claudeWindows(now);
  if (windows.length > 0) return windows;
  if (answer !== null && !answer.available) return [];
  throw new Error("Shows after Claude's next answer");
}

async function codex(): Promise<Window[]> {
  const agent = new Agent("codex", ["app-server"], { cwd: tmpdir() });
  try {
    await agent.request("initialize", { clientInfo: { name: "opopencode", version: "0.0.1" } }, 15_000);
    agent.notify("initialized", {});
    const answer = await agent.request("account/rateLimits/read", null, 15_000);
    const limits = answer?.rateLimits;
    return [limits?.primary, limits?.secondary].flatMap((each: any) => {
      const minutes = each?.windowDurationMins ?? null;
      return window(minutes === 300 ? "5 hours" : minutes === 10080 ? "Week" : "Limit", each?.usedPercent, each?.resetsAt, minutes);
    });
  } finally { agent.stop(); }
}

async function antigravity(): Promise<Window[]> {
  const env = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
  if ((await run("agy", ["login", "--status"], { cwd: tmpdir(), env, timeout: 15_000 })).code !== 0) throw new Error("Not signed in to Antigravity");
  const groups: any[] = JSON.parse(await must("agy", ["-p", "/usage", "--output-format", "json"], { cwd: tmpdir(), env, timeout: 15_000 }))?.command?.data?.groups;
  // Not the same as an account without limits, which would make the ones known so far go.
  if (!Array.isArray(groups)) throw new Error("Antigravity did not report its usage");
  return groups.flatMap((group) => (group.buckets ?? []).flatMap((bucket: any) => window(
    `${group.name}, ${bucket.window === "5h" ? "5 hours" : "week"}`,
    typeof bucket.remaining_fraction === "number" ? (1 - bucket.remaining_fraction) * 100 : undefined,
    bucket.reset_time,
    bucket.window === "5h" ? 300 : 10080,
  )));
}

async function vibe(): Promise<Window[]> {
  const agent = new Agent("vibe-acp", [], { cwd: tmpdir(), env: { VIBE_ENABLE_UPDATE_CHECKS: "false" } });
  try {
    await agent.request("initialize", initialize, 15_000);
    const { sessionId } = await agent.request("session/new", { cwd: tmpdir(), mcpServers: [] }, 15_000);
    const account = await agent.request("_account/read", { sessionId }, 15_000);
    await agent.request("session/delete", { sessionId }, 5_000).catch(() => {});
    const week = account?.budget?.windows?.find((each: any) => each.name === "week");
    return [
      ...window("Week", week?.usagePercentage, week?.resetsAt, 10080),
      ...window("Month", account?.budget?.usagePercentage, account?.budget?.resetAt, 43200),
    ];
  } finally { agent.stop(); }
}

/** The month that ends at `resetsAt`, in minutes: a plan that began on the 31st starts over on a shorter month's last day. */
function monthBefore(resetsAt: number): number {
  const start = new Date(resetsAt);
  const day = start.getUTCDate();
  start.setUTCMonth(start.getUTCMonth() - 1);
  if (start.getUTCDate() !== day) start.setUTCDate(0);
  return (resetsAt - start.getTime()) / 60_000;
}

/** OpenCode Go's allowance, asked with the connection OpenCode hands its plugins, as OpenCode's own usage page asks it. */
export async function readGo(connections: any, request: typeof fetch = fetch): Promise<Window[]> {
  // A key that no longer works may stand beside a sign-in that does.
  let refused = false;
  for (const id of ["opencode-go", "opencode"]) {
    const connection = await connections.active(id);
    const credential = connection && await connections.resolve(connection);
    const token = credential?.type === "oauth" ? credential.access : credential?.type === "key" ? credential.key : undefined;
    if (!token) continue;
    const { server, orgID } = credential.metadata ?? {};
    // Sign-ins from before August 2026 name a host OpenCode has since left.
    const origin = typeof server === "string" ? new URL(server).origin.replace("https://console.opencode.ai", "https://opencode.ai") : "https://opencode.ai";
    const answer = await request(`${origin}/zen/go/v1/usage`, {
      headers: { accept: "application/json", authorization: `Bearer ${token}`, ...(typeof orgID === "string" ? { "x-opencode-org-id": orgID } : {}) },
      redirect: "error", signal: AbortSignal.timeout(15_000),
    }).catch(() => { throw new Error("Could not reach OpenCode"); });
    if (answer.status === 403) continue; // No Go plan in this workspace.
    if (answer.status === 401) { refused = true; continue; }
    if (!answer.ok) throw new Error(`OpenCode answered ${answer.status}`);
    const usage = ((await answer.json()) as any)?.usage;
    const meter = (label: string, found: any, minutes: number | null) => window(label, found?.status === "rate-limited" ? 100 : found?.percent, found?.resetsAt, minutes);
    const monthEnd = time(usage?.monthly?.resetsAt);
    return [
      ...meter("5 hours", usage?.rolling, 300),
      ...meter("Week", usage?.weekly, 10080),
      ...meter("Month", usage?.monthly, monthEnd === null ? null : monthBefore(monthEnd)),
    ];
  }
  if (refused) throw new Error("OpenCode answered 401");
  return [];
}

type Reader = (refresh?: boolean, env?: NodeJS.ProcessEnv) => Promise<Window[]>;
export const READERS: [string, string, Reader][] = [
  ["claude", "Claude", (_refresh, env) => readClaude({ env })],
  ["codex", "OpenAI", codex],
  ["antigravity", "Antigravity", antigravity],
  ["vibe", "Mistral Vibe", vibe],
];

const FRESH = 5 * 60_000;
// OpenCode loads the plugin once per project folder; the limits belong to the account, so they share one reading.
interface Reading { at: number; value: Promise<Limits>; last?: Limits; /** Still being read. */ pending?: boolean }
const shared: Map<string, Reading> = ((globalThis as any).__opopencode_limits2 ??= new Map());

/** The limits of the plans behind these providers. A plan whose provider is off isn't asked about. */
export function limits(providerIDs: string[], refresh = false, readers = READERS, env?: NodeJS.ProcessEnv): Promise<Limits[]> {
  const plans = new Set(providerIDs.map((id) => PROVIDERS[id]));
  return Promise.all(readers.filter(([id]) => plans.has(id)).map(([id, name, read]) => {
    const known = shared.get(id);
    const resetPassed = id === "claude" && (known?.last?.windows.some((window) => window.resetsAt !== null && window.resetsAt <= Date.now()) ?? false);
    if (known !== undefined && (known.pending || (!refresh && !resetPassed && Date.now() - known.at < FRESH))) return known.value.then((kept) => ({ ...kept, name })); // Kept through an update, which may have renamed it.
    const value = read(refresh, env).then(
      (windows): Limits => (entry.last = windows.length === 0 ? { id, name, windows, error: "No plan limits on this account" } : { id, name, windows }),
      (error): Limits => {
        const failed = { id, name, windows: [], error: error instanceof Error ? error.message : String(error) };
        // What was known holds until it resets: a chat that waits for that must not lose it to one bad answer.
        const kept = entry.last?.windows.filter((window) => window.resetsAt !== null && window.resetsAt > Date.now()) ?? [];
        entry.last = kept.length > 0 ? { id, name, windows: kept } : failed;
        return failed;
      },
    ).finally(() => { entry.pending = false; });
    const entry: Reading = { at: Date.now(), value, pending: true, ...(known?.last ? { last: known.last } : {}) };
    shared.set(id, entry);
    return value;
  }));
}

/** What was last read, without waiting: a model's turn must not wait for four CLIs. */
export const knownLimits = (): Limits[] => [...shared.values()].flatMap((each) => each.last ?? []);

const PROVIDERS: Record<string, string> = { "claude-agent": "claude", openai: "codex", "google-antigravity": "antigravity", "mistral-vibe": "vibe", "opencode-go": "go" };

export function limitsOf(providerID: string, all = knownLimits()): Limits | undefined {
  const found = all.find((each) => each.id === PROVIDERS[providerID]);
  if (found === undefined) return undefined;
  const now = Date.now();
  const windows = found.windows.filter((window) => window.resetsAt === null || window.resetsAt > now);
  return windows.length === found.windows.length ? found : { ...found, windows };
}

export const inWords = (window: Window, now = Date.now()): string => {
  const left = window.resetsAt === null ? "" : `, resets in ${duration(window.resetsAt - now)}`;
  const pace = window.ahead === null || Math.abs(window.ahead) <= 5 ? "" : window.ahead > 0 ? `, ${window.ahead} points ahead of pace` : `, ${-window.ahead} points under pace`;
  return `${window.label}: ${window.used}% used${pace}${left}`;
};

/** `5:36 AM`, with its day unless that is today, and a date when it is most of a week off. The window can't format a local time. */
export function clock(at: number, now = Date.now()): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (date.toDateString() === new Date(now).toDateString()) return time;
  return `${date.toLocaleDateString(undefined, at - now > 6 * 86_400_000 ? { month: "short", day: "numeric" } : { weekday: "short" })} ${time}`;
}

export function duration(ms: number): string {
  const minutes = Math.max(Math.floor(ms / 60_000), 1);
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 2880) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
}

const LIMIT = /usage limit|subscription limit reached|quota (reached|exhausted|exceeded)|hit your .*limit|rate_limit_error|out of vibe allowance/i;
export const isLimitError = (message: string): boolean => LIMIT.test(message);

/** When a provider that is out answers again: the latest reset among its full windows. */
export function resetOf(found: Limits | undefined, now = Date.now(), model?: string | null): number | null {
  const full = windowsOf(found, model).filter((window) => window.used >= 99 && window.resetsAt !== null && window.resetsAt > now);
  return full.length === 0 ? null : Math.max(...full.map((window) => window.resetsAt!));
}
