import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";

import { Agent, initialize } from "./acp-client.ts";
import type { Store } from "./computers.ts";
import { blood, flow } from "./core.ts";
import { must, run } from "./run.ts";

export interface Window { label: string; used: number; resetsAt: number | null; minutes: number | null; ahead: number | null }
export interface Limits { id: string; name: string; windows: Window[]; error?: string }

/** Percentage points spent beyond the share of the window that has passed; negative when behind. */
export const aheadOf = (used: number, resetsAt: number | null, minutes: number | null, now = Date.now()): number | null => blood("limits.aheadOf", [used, resetsAt, minutes, now]);

/** Antigravity keeps the limits of its Gemini models and its Claude and GPT models apart, and Claude has some for one model. */
export const windowsOf = (found: Limits | undefined, model?: string | null): Window[] => blood("limits.windowsOf", [found ?? null, model ?? ""]);

// Claude Agent's provider passes plan usage from Claude Code without reading its sign-in: the finish metadata of each
// step has the latest rate_limit_event, failures carry the refused window, and Claude Code itself answers `get_usage`
// without a model turn. Read at most once per window and keep the last reading for restarts.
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
export const claudeReadings = (info: unknown): ClaudeReading[] => blood("limits.claudeReadings", [info ?? null]);

/** Read the plan rate-limit rows of Claude Code's get_usage control response (utilization is 0-100). */
export const claudeUsageAnswer = (response: unknown): ClaudeUsage => blood("limits.claudeUsageAnswer", [response ?? null]);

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

function pruneClaude(now: number): boolean {
  const state = claudeState();
  const before = Object.keys(state.windows).length;
  state.windows = blood("limits.claudePrune", [state.windows, now]);
  return Object.keys(state.windows).length !== before;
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

export const claudeWindows = (now = Date.now()): Window[] => blood("limits.claudeWindows", [claudeState().windows, now]);

function publishClaude(now: number): void {
  const windows = claudeWindows(now);
  const entry = shared.get("claude");
  if (entry !== undefined) entry.last = windows.length === 0 ? undefined : { id: "claude", name: "Claude", windows };
}

async function applyClaude(readings: ClaudeReading[], now: number): Promise<boolean> {
  const state = claudeState();
  const before = JSON.stringify(state.windows);
  state.windows = blood("limits.claudeApply", [state.windows, readings, now]);
  const changed = JSON.stringify(state.windows) !== before;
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
    const parsed: Pick<ClaudeState, "at" | "windows"> | null = blood("limits.claudeStored", [saved ?? null]);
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
  const env: NodeJS.ProcessEnv | null = blood("limits.claudeEnv", [provider ?? null, homedir()]);
  if (env?.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = resolve(env.CLAUDE_CONFIG_DIR);
  return env ?? undefined;
}

/** Ask Claude Code's own CLI for its plan usage without sending a prompt or reading its stored sign-in. */
export async function claudeUsage(read: typeof must = must, env?: NodeJS.ProcessEnv): Promise<unknown> {
  const merged: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CODE_ENTRYPOINT: "opencode", ...env };
  const answer = await read(merged.OPENCODE_CLAUDE_PATH || "claude", CLAUDE_ARGS, { cwd: tmpdir(), env: merged, input: CLAUDE_INPUT, timeout: 20_000 });
  return blood("limits.claudeAnswer", [answer]);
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
  return blood("limits.claudeShown", [claudeWindows(now), answer]);
}

async function codex(): Promise<Window[]> {
  const agent = new Agent("codex", ["app-server"], { cwd: tmpdir() });
  try {
    await agent.request("initialize", { clientInfo: { name: "opopencode", version: "0.0.1" } }, 15_000);
    agent.notify("initialized", {});
    const answer = await agent.request("account/rateLimits/read", null, 15_000);
    return blood("limits.codex", [answer ?? null, Date.now()]);
  } finally { agent.stop(); }
}

async function antigravity(): Promise<Window[]> {
  const env = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
  if ((await run("agy", ["login", "--status"], { cwd: tmpdir(), env, timeout: 15_000 })).code !== 0) throw new Error("Not signed in to Antigravity");
  return blood("limits.antigravity", [JSON.parse(await must("agy", ["-p", "/usage", "--output-format", "json"], { cwd: tmpdir(), env, timeout: 15_000 })), Date.now()]);
}

async function vibe(): Promise<Window[]> {
  const agent = new Agent("vibe-acp", [], { cwd: tmpdir(), env: { VIBE_ENABLE_UPDATE_CHECKS: "false" } });
  try {
    await agent.request("initialize", initialize, 15_000);
    const { sessionId } = await agent.request("session/new", { cwd: tmpdir(), mcpServers: [] }, 15_000);
    const account = await agent.request("_account/read", { sessionId }, 15_000);
    await agent.request("session/delete", { sessionId }, 5_000).catch(() => {});
    return blood("limits.vibe", [account ?? null, Date.now()]);
  } finally { agent.stop(); }
}

/** OpenCode Go's allowance, asked with the connection OpenCode hands its plugins, as OpenCode's own usage page asks it. */
export const readGo = (connections: any, request: typeof fetch = fetch): Promise<Window[]> => flow("limits.readGo", [Date.now()], {
  credential: async (id: string) => { const connection = await connections.active(id); return (connection && await connections.resolve(connection)) ?? null; },
  origin: (server: string) => new URL(server).origin,
  request: async (url: string, headers: Record<string, string>) => {
    const answer = await request(url, { headers, redirect: "error", signal: AbortSignal.timeout(15_000) }).catch(() => { throw new Error("Could not reach OpenCode"); });
    return { status: answer.status, body: answer.ok ? await answer.json() : null };
  },
});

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
  const plans = new Set(providerIDs.map((id) => blood("limits.planOf", [id])));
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

export const limitsOf = (providerID: string, all = knownLimits()): Limits | undefined => blood("limits.limitsOf", [providerID, all, Date.now()]) ?? undefined;

export const inWords = (window: Window, now = Date.now()): string => blood("limits.inWords", [window, now]);

/** `5:36 AM`, with its day unless that is today, and a date when it is most of a week off. The window can't format a local time. */
export function clock(at: number, now = Date.now()): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (date.toDateString() === new Date(now).toDateString()) return time;
  return `${date.toLocaleDateString(undefined, at - now > 6 * 86_400_000 ? { month: "short", day: "numeric" } : { weekday: "short" })} ${time}`;
}

export const duration = (ms: number): string => blood("limits.duration", [ms]);

/** One paragraph for an agent that is spending too fast, or nothing. */
export const limitWarning = (providerID: string, all = knownLimits(), model?: string | null): string | null => blood("limits.warning", [providerID, all, model ?? "", Date.now()]);

export const isLimitError = (message: string): boolean => blood("limits.isError", [message]);

/** When a provider that is out answers again: the latest reset among its full windows. */
export const resetOf = (found: Limits | undefined, now = Date.now(), model?: string | null): number | null => blood("limits.resetOf", [found ?? null, now, model ?? ""]);
