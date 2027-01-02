import assert from "node:assert/strict";
import test from "node:test";

import { limitWarning } from "../src/index.ts";
import {
  clock,
  claudeRateLimitOf,
  claudeReadings,
  claudeUsage,
  claudeUsageAnswer,
  claudeWindows,
  isLimitError,
  limits,
  readClaude,
  readGo,
  rememberClaude,
  resetClaude,
  resetOf,
  restoreClaude,
  type Limits,
  type Window,
} from "../src/limits.ts";

class FakeStore {
  readonly data = new Map<string, any>();
  async get(key: string) { return this.data.get(key); }
  async set(key: string, value: any) { this.data.set(key, JSON.parse(JSON.stringify(value))); }
}

// Recorded from Claude Code's rate_limit_event: the top-level utilization can be absent while usage is low, but the
// unifiedWindows entry carries it as a fraction (0.05 is 5%).
const recorded = {
  status: "allowed",
  resetsAt: 1_792_833_000,
  rateLimitType: "five_hour",
  overageStatus: "rejected",
  overageDisabledReason: "org_level_disabled",
  isUsingOverage: false,
  unifiedWindows: { five_hour: { utilization: 0.05, resetsAt: 1_792_833_000 } },
};

const usageAnswer = {
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 20, utilization_precise: 19.6, resets_at: "2027-01-02T03:10:00+00:00" },
    seven_day: { utilization: 36, utilization_precise: 35.8, resets_at: "2027-01-06T14:00:00+00:00" },
    seven_day_opus: null,
    seven_day_sonnet: null,
  },
};

test("Claude readings use the fraction utilization and the refused window", () => {
  // OpenCode stores the finish metadata under the provider's key, which is the step's rateLimit.
  assert.deepEqual(claudeRateLimitOf({ rateLimit: recorded }), recorded);
  assert.deepEqual(claudeRateLimitOf({ "claude-agent": { rateLimit: recorded } }), recorded);
  assert.deepEqual(claudeRateLimitOf({}), undefined);
  assert.deepEqual(claudeReadings(recorded), [{ id: "five_hour", used: 5, resetsAt: 1_792_833_000_000 }]);
  assert.deepEqual(claudeReadings({ status: "allowed", rateLimitType: "five_hour", unifiedWindows: { five_hour: { utilization: 0.35, resetsAt: 1_792_833_000 }, seven_day: { utilization: 0.38, resetsAt: 1_799_244_000 } } }), [
    { id: "five_hour", used: 35, resetsAt: 1_792_833_000_000 },
    { id: "seven_day", used: 38, resetsAt: 1_799_244_000_000 },
  ]);
  assert.deepEqual(claudeReadings({ status: "allowed", resetsAt: 1_792_833_000, rateLimitType: "five_hour" }), []);
  assert.deepEqual(claudeReadings({ status: "rejected", rateLimitType: "seven_day_sonnet", resetsAt: 1_792_833_000 }), [
    { id: "seven_day_sonnet", used: 100, resetsAt: 1_792_833_000_000 },
  ]);
  assert.deepEqual(claudeReadings({ status: "rejected", rateLimitType: "seven_day", resetsAt: 1_792_833_000, unifiedWindows: { seven_day: { utilization: 0.98, resetsAt: 1_792_833_000 } } }), [
    { id: "seven_day", used: 100, resetsAt: 1_792_833_000_000 },
  ]);
});

test("Claude's get_usage control answer is parsed as percentages", () => {
  const parsed = claudeUsageAnswer(usageAnswer);
  assert.equal(parsed.available, true);
  assert.deepEqual(parsed.readings, [
    { id: "five_hour", used: 19.6, resetsAt: Date.parse("2027-01-02T03:10:00+00:00") },
    { id: "seven_day", used: 35.8, resetsAt: Date.parse("2027-01-06T14:00:00+00:00") },
  ]);
  assert.deepEqual(claudeUsageAnswer({ rate_limits_available: false, rate_limits: null }), { readings: [], available: false });
});

test("the usage control request is answered without a prompt", async () => {
  let seen: any;
  const answer = await claudeUsage(async (program: string, args: string[], options: any) => {
    seen = { program, args, options };
    return [
      JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "initialize", response: { claude_code_version: "2.1.358" } } }),
      JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "usage", response: usageAnswer } }),
    ].join("\n");
  }, { ANTHROPIC_BASE_URL: "https://example.test" });
  assert.deepEqual(answer, usageAnswer);
  assert.equal(seen.program, "claude");
  assert.ok(seen.args.includes("stream-json"));
  assert.match(seen.options.input, /"subtype":"initialize"/);
  assert.match(seen.options.input, /"subtype":"get_usage"/);
  assert.equal(seen.options.env.ANTHROPIC_BASE_URL, "https://example.test");
});

test("Claude's reading is kept in storage, survives a restart, and expired windows leave", async () => {
  const now = Date.now();
  const reset = Math.ceil((now + 300_000) / 1000) * 1000;
  const store = new FakeStore();
  resetClaude();
  await store.set("limits.claude", {
    at: now - 10_000,
    windows: {
      five_hour: { used: 42, resetsAt: reset },
      seven_day: { used: 100, resetsAt: now - 1_000 },
    },
  });
  await restoreClaude(store);
  assert.deepEqual(claudeWindows(now).map((window) => [window.label, window.used, window.resetsAt, window.minutes]), [
    ["5 hours", 42, reset, 300],
  ]);

  await rememberClaude({ status: "allowed", rateLimitType: "five_hour", resetsAt: reset / 1000, unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: reset / 1000 } } }, now);
  const saved = await store.get("limits.claude");
  assert.equal(saved.windows.five_hour.used, 50);
  assert.equal(saved.windows.five_hour.resetsAt, reset);
  assert.equal(saved.windows.seven_day, undefined);

  resetClaude();
  await restoreClaude(store);
  assert.deepEqual(claudeWindows(now).map((window) => [window.label, window.used]), [["5 hours", 50]]);
});

test("Claude shows its plan with a placeholder before any reading, and keeps stored windows if the CLI cannot answer", async () => {
  resetClaude();
  const failed = async () => { throw new Error("no answer"); };
  await assert.rejects(() => readClaude({ usage: failed }), /Shows after Claude's next answer/);
  const reader = (): [string, string, () => Promise<Window[]>] => ["claude", "Claude", () => readClaude({ usage: failed })];
  assert.deepEqual(await limits(["claude-agent"], true, [reader()]), [
    { id: "claude", name: "Claude", windows: [], error: "Shows after Claude's next answer" },
  ]);
  assert.deepEqual(await limits(["opencode"], true, [reader()]), []);

  resetClaude();
  const now = Date.now();
  const reset = Math.ceil((now + 300_000) / 1000) * 1000;
  const store = new FakeStore();
  await store.set("limits.claude", { at: now, windows: { five_hour: { used: 30, resetsAt: reset } } });
  await restoreClaude(store);
  assert.deepEqual((await readClaude({ now, usage: failed })).map((window) => [window.label, window.used]), [["5 hours", 30]]);
});

test("Claude's control answer fills the windows when metadata had no utilization", async () => {
  resetClaude();
  const now = Date.parse("2027-01-02T00:10:00Z");
  const windows = await readClaude({ now, usage: async () => usageAnswer });
  assert.deepEqual(windows.map((window) => [window.label, window.used, window.minutes]), [
    ["5 hours", 20, 300],
    ["Week", 36, 10080],
  ]);
  assert.equal(windows[0]!.resetsAt, Date.parse("2027-01-02T03:10:00+00:00"));
  assert.equal(windows[0]!.ahead, -20);
});

test("a Claude refusal gives the reset for retrying after the limit", async () => {
  const now = Date.now();
  const reset = Math.ceil((now + 600_000) / 1000) * 1000;
  resetClaude();
  assert.equal(isLimitError("Claude Code subscription limit reached (seven day). Resets at 1/2/2027, 3:00:00 PM."), true);
  await rememberClaude({ status: "rejected", rateLimitType: "seven_day_sonnet", resetsAt: reset / 1000 }, now);
  const found: Limits = { id: "claude", name: "Claude", windows: claudeWindows(now) };
  assert.equal(resetOf(found, now), reset);
});

test("Antigravity uses only the model group's windows for the reset and warning", () => {
  const now = 1_800_000_000_000;
  const group = (name: string, used: number, resetsAt: number | null): Window => ({ label: name, used, resetsAt, minutes: 300, ahead: 0 });
  const plan: Limits = {
    id: "antigravity", name: "Antigravity",
    windows: [
      group("Gemini Models, 5 hours", 100, now + 99 * 60_000),
      group("Claude and GPT models, 5 hours", 100, now + 22 * 60_000),
      group("Gemini Models, Week", 20, now + 48 * 60 * 60_000),
      group("Claude and GPT models, Week", 20, now + 48 * 60 * 60_000),
    ],
  };
  assert.equal(resetOf(plan, now, "claude-sonnet-4-5"), now + 22 * 60_000);
  assert.equal(resetOf(plan, now, "gpt-oss-120b"), now + 22 * 60_000);
  assert.equal(resetOf(plan, now, "gemini-3-pro"), now + 99 * 60_000);
  assert.equal(resetOf(plan, now), now + 99 * 60_000);

  const warning: Limits = {
    id: "antigravity", name: "Antigravity",
    windows: [
      group("Gemini Models, 5 hours", 95, null),
      group("Claude and GPT models, 5 hours", 10, null),
    ],
  };
  assert.equal(limitWarning("google-antigravity", [warning], "claude-sonnet-4-5"), null);
  assert.match(limitWarning("google-antigravity", [warning], "gemini-3-pro") ?? "", /Gemini Models, 5 hours: 95% used/);
  const claudeWarning: Limits = { ...warning, windows: [group("Gemini Models, 5 hours", 10, null), group("Claude and GPT models, 5 hours", 96, null)] };
  assert.match(limitWarning("google-antigravity", [claudeWarning], "gpt-6") ?? "", /Claude and GPT models, 5 hours: 96% used/);
});

test("OpenCode Go's limits are asked with OpenCode's own connection", async () => {
  const usage = {
    rolling: { status: "ok", percent: 5.4, resetsAt: "2027-01-02T05:00:00Z" },
    weekly: { status: "rate-limited", percent: 99.2, resetsAt: "2027-01-04T00:00:00Z" },
    monthly: { status: "ok", percent: 27, resetsAt: "2027-03-31T00:00:00Z" },
  };
  const asked: [string, any][] = [];
  const answer = (status: number, body: unknown = { usage }) => (async (url: string, init: any) => { asked.push([url, init.headers]); return new Response(JSON.stringify(body), { status }); }) as any;
  const connections = (found: Record<string, any>) => ({ active: async (id: string) => (found[id] ? { id } : undefined), resolve: async (connection: any) => found[connection.id] });
  const account = { type: "oauth", access: "account", metadata: { server: "https://console.opencode.ai/console", orgID: "org_1" } };

  const windows = await readGo(connections({ opencode: account }), answer(200));
  assert.deepEqual(windows.map((each) => [each.label, each.used, each.minutes]), [["5 hours", 5, 300], ["Week", 100, 10080], ["Month", 27, 31 * 1440]]);
  assert.equal(asked[0]![0], "https://opencode.ai/zen/go/v1/usage");
  assert.equal(asked[0]![1].authorization, "Bearer account");
  assert.equal(asked[0]![1]["x-opencode-org-id"], "org_1");

  assert.deepEqual(await readGo(connections({}), answer(200)), []);
  assert.deepEqual(await readGo(connections({ opencode: account }), answer(403)), []);
  await readGo(connections({ "opencode-go": { type: "key", key: "own" }, opencode: account }), answer(200));
  assert.equal(asked.at(-1)![1].authorization, "Bearer own");
  await assert.rejects(readGo(connections({ opencode: account }), answer(500)), /OpenCode answered 500/);
  await assert.rejects(readGo(connections({ opencode: account }), answer(401)), /OpenCode answered 401/);
  const both = connections({ "opencode-go": { type: "key", key: "old" }, opencode: account });
  const oldKey = (async (url: any, init: any) => answer(init.headers.authorization === "Bearer old" ? 401 : 200)(url, init)) as typeof fetch;
  assert.equal((await readGo(both, oldKey)).length, 3);
});

test("a reset is told by the clock, with its day when that isn't today", () => {
  const now = new Date(2027, 0, 2, 2, 20).getTime();
  const at = (day: number, hour: number) => clock(new Date(2027, 0, day, hour, 36).getTime(), now);
  const time = (hour: number) => new Date(2027, 0, 1, hour, 36).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  assert.equal(at(2, 5), time(5));
  assert.equal(at(4, 2), `${new Date(2027, 0, 4).toLocaleDateString(undefined, { weekday: "short" })} ${time(2)}`);
  assert.equal(at(24, 2), `${new Date(2027, 0, 24).toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${time(2)}`);
});

test("the sidebar shows what the agent is told, and a reading without a reset doesn't undo a refusal", async () => {
  resetClaude();
  const resetsAt = Math.ceil(Date.now() / 1000) + 3600;
  const shown = async () => (await limits(["claude-agent"], false, [["claude", "Claude", async () => claudeWindows()]]))[0]!.windows[0]!.used;
  await rememberClaude({ rateLimitType: "five_hour", resetsAt, utilization: 0.1 });
  assert.equal(await shown(), 10);
  await rememberClaude({ rateLimitType: "five_hour", resetsAt, status: "rejected" });
  assert.equal(await shown(), 100);
  await rememberClaude({ rateLimitType: "five_hour", utilization: 0.3 });
  assert.equal(await shown(), 100);
  resetClaude();
});

test("once Claude's last window is over, it is read again at once", async () => {
  resetClaude();
  let reads = 0;
  const reader: any = [["claude", "Claude", async () => { reads++; return claudeWindows(); }]];
  const resetsAt = Math.floor(Date.now() / 1000) + 2;
  await rememberClaude({ rateLimitType: "five_hour", resetsAt, utilization: 0.85 });
  await limits(["claude-agent"], true, reader);
  await new Promise((resolve) => setTimeout(resolve, resetsAt * 1000 - Date.now() + 50));
  await rememberClaude({ rateLimitType: "five_hour", resetsAt, utilization: 0.85 });
  assert.deepEqual((await limits(["claude-agent"], false, reader))[0]!.windows, []);
  assert.equal(reads, 2);
  resetClaude();
});
