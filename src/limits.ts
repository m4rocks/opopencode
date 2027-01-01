import { tmpdir } from "node:os";

import { Agent, initialize } from "./acp-client.ts";
import { run } from "./run.ts";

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

// Claude has no reader on purpose. Its limits are only served to Claude Code's own sign-in token, and Anthropic's terms
// don't let other software use that.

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
  const { stdout } = await run("agy", ["-p", "/usage", "--output-format", "json"], { cwd: tmpdir(), env, timeout: 15_000 });
  const groups: any[] = JSON.parse(stdout)?.command?.data?.groups ?? [];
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

const READERS: [string, string, () => Promise<Window[]>][] = [
  ["codex", "ChatGPT / Codex", codex],
  ["antigravity", "Antigravity", antigravity],
  ["vibe", "Mistral Vibe", vibe],
];

const FRESH = 5 * 60_000;
// OpenCode loads the plugin once per project folder; the limits belong to the account, so they share one reading.
const shared: Map<string, { at: number; value: Promise<Limits>; last?: Limits }> = ((globalThis as any).__opopencode_limits2 ??= new Map());

/** The limits of the plans behind these providers. A plan whose provider is off isn't asked about. */
export function limits(providerIDs: string[], refresh = false, readers = READERS): Promise<Limits[]> {
  const plans = new Set(providerIDs.map((id) => PROVIDERS[id]));
  return Promise.all(readers.filter(([id]) => plans.has(id)).map(([id, name, read]) => {
    const known = shared.get(id);
    if (!refresh && known !== undefined && Date.now() - known.at < FRESH) return known.value;
    const value = read().then(
      (windows): Limits => (windows.length === 0 ? { id, name, windows, error: "No plan limits on this account" } : { id, name, windows }),
      (error): Limits => ({ id, name, windows: [], error: error instanceof Error ? error.message : String(error) }),
    );
    const entry: { at: number; value: Promise<Limits>; last?: Limits } = { at: Date.now(), value, ...(known?.last ? { last: known.last } : {}) };
    shared.set(id, entry);
    return value.then((found) => (entry.last = found));
  }));
}

/** What was last read, without waiting: a model's turn must not wait for four CLIs. */
export const knownLimits = (): Limits[] => [...shared.values()].flatMap((each) => each.last ?? []);

const PROVIDERS: Record<string, string> = { openai: "codex", "google-antigravity": "antigravity", "mistral-vibe": "vibe" };

export function limitsOf(providerID: string, all = knownLimits()): Limits | undefined {
  return all.find((each) => each.id === PROVIDERS[providerID]);
}

export const inWords = (window: Window, now = Date.now()): string => {
  const left = window.resetsAt === null ? "" : `, resets in ${duration(window.resetsAt - now)}`;
  const pace = window.ahead === null || Math.abs(window.ahead) <= 5 ? "" : window.ahead > 0 ? `, ${window.ahead} points ahead of pace` : `, ${-window.ahead} points under pace`;
  return `${window.label}: ${window.used}% used${pace}${left}`;
};

export function duration(ms: number): string {
  const minutes = Math.max(Math.floor(ms / 60_000), 1);
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 2880) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
}

const LIMIT = /usage limit|quota (reached|exhausted|exceeded)|hit your .*limit|rate_limit_error|out of vibe allowance/i;
export const isLimitError = (message: string): boolean => LIMIT.test(message);

/** When a provider that is out answers again: the latest reset among its full windows. */
export function resetOf(found: Limits | undefined, now = Date.now()): number | null {
  const full = (found?.windows ?? []).filter((window) => window.used >= 99 && window.resetsAt !== null && window.resetsAt > now);
  return full.length === 0 ? null : Math.max(...full.map((window) => window.resetsAt!));
}
