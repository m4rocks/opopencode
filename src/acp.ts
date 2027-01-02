// Antigravity and Mistral Vibe as OpenCode models, through their official ACP modes.
//
// Both run unmodified, with their own sign-in, instructions, tools and approvals. OpenCode is only the interface: it
// passes on the user's message, asks the user what the agent asks, and shows what the agent did. Neither vendor's
// harness is turned into a bare model, which Google's terms don't allow. The plugin's tools reach them as an MCP server,
// beside their own.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { Agent, initialize } from "./acp-client.ts";
import { answerOf, blocksOf, callID, card, formOf, permissionsOf, resultOf } from "./cards.ts";
import { type Offered, ownCall, SERVER, ToolServer, WAIT } from "./mcp.ts";
import { said } from "./shared.ts";
import { object, text as field } from "./tools.ts";
import { toolless } from "./toolless.ts";
import { wrap } from "./write-block.ts";

type Json = any;

/** What an agent must write outside the project to work at all, and the parts of that it has to leave alone. */
type Files = { state: string[]; settings: string[] };
interface Kind { id: string; name: string; program: string; args: string[]; env: NodeJS.ProcessEnv; patience: number; files: () => Files; meta?: (initialized: Json, instructions: string) => Json }
const under = (folder: string, names: string[]) => names.map((name) => join(folder, name));

// OpenCode picks a provider's logo by the first word of its id.
export const AGY = "google-antigravity";
/** Said of each on the Providers page, so that none is taken for a provider of OpenCode's own. */
export const VIA = "via ACP (OPopencode)";
/** Whether the agent adds to its own prompt what it is given. Vibe has nothing for that, and is told with the first message. */
const appends = (initialized: Json): boolean => Boolean(initialized?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append);
export const KINDS: Record<string, Kind> = {
  [AGY]: {
    id: AGY, name: "Antigravity", program: "agy", args: ["acp"], env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    // It gives up on an MCP tool after 3 minutes, and progress notices don't extend that.
    patience: 150_000,
    files: () => { const folder = join(homedir(), ".gemini"); return { state: [folder], settings: under(folder, ["config/config.json", "config/hooks.json", "config/mcp_config.json", "config/plugins", "config/rules", "config/skills", "antigravity-cli/settings.json", "GEMINI.md"]) }; },
    // An eager server's tools are in front of the model. It has to look up and read about the others first.
    meta: (initialized, append) => ({ antigravity: { eagerMcpServers: [SERVER], ...(appends(initialized) && append ? { systemPrompt: { append } } : {}) } }),
  },
  "mistral-vibe": { id: "mistral-vibe", name: "Mistral Vibe", program: "vibe-acp", args: [], env: { VIBE_ENABLE_UPDATE_CHECKS: "false", VIBE_SESSION_LOGGING__GENERATE_TITLES: "false" }, patience: 45_000, files: () => { const folder = process.env.VIBE_HOME || join(homedir(), ".vibe"); return { state: [folder], settings: under(folder, ["config.toml", "agents", "hooks.toml", "prompts", "skills", "tools"]) }; } },
};

/** What the plugin lends the agents of one project folder. */
export interface Host {
  cwd: string;
  instructions(): Promise<string>;
  /** What OpenCode's `warming` sends to keep a prompt cache. */
  keepAlive(): Promise<string>;
  load(key: string): Promise<Json>;
  save(key: string, value: Json): Promise<void>;
  /** Resolves when OpenCode's rules or the user allow it; rejects otherwise. */
  permit(sessionID: string, agent: string | undefined, request: { action: string; resources: string[]; metadata: Json }): Promise<void>;
  ask(sessionID: string, title: string, fields: Json[]): Promise<Record<string, Json> | null>;
  /** Closes the approvals and questions of a turn that was stopped. */
  settle(sessionID: string): Promise<void>;
  /** What the sessions a message mentions are about. OpenCode's own agents have a tool to read them; these have not. */
  refer(text: string): Promise<string[]>;
  /** Starts a step for work the agent began by itself. */
  wake(sessionID: string, name: string): Promise<void>;
  /** The plugin's own tools. Each asks for permission by itself, with the `metadata` of its `call` added to its own. */
  tools(): Offered[];
  /** Whether Auto-approve is on for a session. Antigravity's own mode follows it; Plan never does. */
  auto(sessionID: string): Promise<boolean>;
  /** The project folder a session is locked to, or null. */
  locked(sessionID: string): Promise<string | null>;
  /** The file that holds its agent's process to that folder, or null when it is not locked. */
  holding(sessionID: string, files: Files): Promise<string | null>;
  /** The assistant message that is being written, which a tool's questions belong to. */
  messageOf(sessionID: string): Promise<string | undefined>;
}

/** How long a CLI may take to say hello. Vibe has needed 40 seconds on a cold start. */
const STARTUP = 90_000;
const NO_USAGE = { inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: undefined, text: undefined, reasoning: undefined } };
const IDLE = 15 * 60_000;
const QUIET = 6_000;

const textOf = (content: Json): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => (part.type === "text" ? part.text : part.type === "file" ? `[attached ${part.filename ?? "file"}]` : "")).filter(Boolean).join("\n") : "";
const fingerprint = (texts: string[]) => createHash("sha256").update(JSON.stringify(texts)).digest("hex");

/** What tells two messages apart. Attachments with the same name can hold different things. */
const markOf = (entry: { text: string; part: Json }): string => {
  if (entry.part?.type !== "file") return entry.text;
  const data = entry.part.data;
  return `${entry.text} ${createHash("sha256").update(data instanceof URL ? data.href : data ?? "").digest("hex")}`;
};

/** `answered`: the last message sent got its answer, so hearing nothing new means the user went back to an earlier point. */
export interface Seen { count: number; hash: string; answered?: boolean }
/** What OpenCode says a tool it ran gave back. */
const outcomeOf = ({ output }: Json): { text: string; failed: boolean } => {
  const { type, value, reason } = output ?? {};
  const text = type === "content" ? value.map((part: Json) => (part.type === "text" ? part.text : `[${part.mediaType ?? part.type}, not shown here]`)).join("\n") : type === "execution-denied" ? reason ?? "It was not allowed" : typeof value === "string" ? value : JSON.stringify(value ?? null);
  // OpenCode hands a provider like this one the failure of a tool as text.
  if (type === "text" && text.startsWith('{"error":')) {
    try { const { error, content } = JSON.parse(text); if (typeof error?.type === "string" && typeof error.message === "string" && Array.isArray(content)) return { text: error.message, failed: true }; } catch { /* The script's own output. */ }
  }
  return { text, failed: /^(error|execution-denied)/.test(String(type)) };
};

/** The conversation in order, one entry per part the user sent: OpenCode joins messages sent back to back into one. */
const entriesOf = (prompt: Json[]): { role: "user" | "assistant"; text: string; part: Json }[] => prompt.flatMap((message): { role: "user" | "assistant"; text: string; part: Json }[] => {
  if (message.role === "assistant") return [{ role: "assistant" as const, text: textOf(message.content), part: null }];
  if (message.role !== "user") return [];
  const parts: Json[] = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
  return parts.map((part) => ({ role: "user" as const, text: textOf([part]), part })).filter((entry) => entry.text !== "");
});
const seenOf = (prompt: Json[]): Seen => {
  const texts = entriesOf(prompt).filter((entry) => entry.role === "user").map(markOf);
  return { count: texts.length, hash: fingerprint(texts) };
};
/** A long history loses its middle: it begins with what the chat is about, or with OpenCode's summary of all before it. */
const told = (entries: string[], whole: boolean): string => {
  const all = entries.join("\n\n");
  if (whole || all.length <= 100_000) return all;
  return `${entries[0]!.slice(0, 40_000)}\n\n[part of the conversation left out]\n\n${all.slice(-60_000)}`;
};

/**
 * What the agent hasn't been told yet. Null when OpenCode's history is no longer the one it knows (the user rewound the
 * chat, or OpenCode compacted it), which takes a new agent session. `whole`: a summary has to be of everything.
 */
export function unseen(prompt: Json[], seen: Seen, whole = false): { before: string; parts: Json[] } | null {
  const entries = entriesOf(prompt);
  const users = entries.flatMap((entry, index) => (entry.role === "user" ? [{ index, text: markOf(entry) }] : []));
  if (users.length < seen.count || fingerprint(users.slice(0, seen.count).map((user) => user.text)) !== seen.hash) return null;
  const from = users[seen.count]?.index;
  if (from === undefined) return { before: "", parts: [] };
  const rest = entries.slice(seen.count === 0 ? 0 : from);
  // What follows the last answer is the request. An answer among the news came from another model, so it is told as history.
  const answered = rest.findLastIndex((entry) => entry.role === "assistant" && entry.text !== "");
  return {
    before: told(rest.slice(0, answered + 1).filter((entry) => entry.text !== "").map((entry) => `${entry.role}: ${entry.text}`), whole),
    parts: rest.slice(answered + 1).filter((entry) => entry.role === "user").map((entry) => entry.part),
  };
}

/** Why a step ended whose calls OpenCode runs now. */
const CALLS = "tool-calls";

/** Turns ACP updates into the parts of one OpenCode step. */
export class Turn {
  private block: { id: string; type: "text" | "reasoning" } | null = null;
  private tools = new Map<string, string | null>();
  private parts = 0;
  private readonly emit: (part: Json) => void;
  constructor(emit: (part: Json) => void) { this.emit = emit; }

  get busy(): boolean { return [...this.tools.values()].some((name) => name !== null); }

  update(update: Json) {
    const kind = update?.sessionUpdate;
    if (kind === "agent_message_chunk" && update.content?.text) this.say("text", update.content.text);
    else if (kind === "agent_thought_chunk" && update.content?.text) this.say("reasoning", update.content.text);
    else if (kind === "tool_call" || kind === "tool_call_update") this.tool(update);
  }
  private say(type: "text" | "reasoning", delta: string) {
    if (this.block?.type !== type) {
      this.endBlock();
      this.block = { id: `p${++this.parts}`, type };
      this.emit({ type: `${type}-start`, id: this.block.id });
    }
    this.emit({ type: `${type}-delta`, id: this.block!.id, delta });
  }
  private tool(update: Json) {
    const id = callID(update.toolCallId);
    if (!this.tools.has(id)) {
      const { name, input } = card(update);
      this.endBlock();
      this.tools.set(id, name);
      this.emit({ type: "tool-call", toolCallId: id, toolName: name, input: JSON.stringify(input), providerExecuted: true });
    }
    const name = this.tools.get(id);
    // `null` once the result is out: agents may repeat a finished call's last update.
    if (name == null || (update.status !== "completed" && update.status !== "failed")) return;
    this.tools.set(id, null);
    this.emit({ type: "tool-result", toolCallId: id, toolName: name, result: resultOf(update), isError: update.status === "failed", providerExecuted: true });
  }
  /** Ends the card of a call that turned out to need none. */
  close(toolCallId: string) { if (this.tools.get(callID(toolCallId)) != null) this.tool({ toolCallId, status: "completed" }); }
  /** A call OpenCode runs itself, once the step has ended with it. */
  call(id: string, name: string, input: Json) { this.endBlock(); this.emit({ type: "tool-call", toolCallId: id, toolName: name, input: JSON.stringify(input) }); }
  private endBlock() { if (this.block !== null) this.emit({ type: `${this.block.type}-end`, id: this.block.id }); this.block = null; }
  end(reason: string, usage: Json) {
    this.endBlock();
    for (const [id, name] of this.tools) if (name !== null) this.emit({ type: "tool-result", toolCallId: id, toolName: name, result: "The agent didn't say how this ended.", isError: true, providerExecuted: true });
    this.emit({ type: "finish", finishReason: { unified: reason === "max_tokens" ? "length" : reason === CALLS ? "tool-calls" : "stop", raw: reason }, usage });
  }
}

/** One OpenCode session's agent. Its process may end and come back; the agent's own session is resumed. */
class Chat {
  private agent: Agent | null = null;
  /** The folder the running process is locked to. */
  private lock: string | null = null;
  private initialized: Json;
  private tools: ToolServer | null = null;
  /** Calls to the plugin's tools that the agent announced and hasn't ended, oldest first. MCP doesn't say which one it is. */
  private calls: { id: string; name: string }[] = [];
  /** Calls of the agent's that OpenCode runs: each ends the step, and the next one brings its result. */
  private handed = new Map<string, { input: Json; state: "asking" | "ready" | "sent"; done: (text: string) => void; fail: (error: Error) => void }>();
  /** Those whose result is still to come, also when the agent itself no longer waits for it. */
  private owed = new Set<string>();
  /** Whether the running agent was given Code Mode. It asks for the tools once, when it starts. */
  private scripts = false;
  /** The agent's calls that get no card. */
  private cardless = new Set<string>();
  /** What the running agent was told on top of its own prompt. */
  private instructions = "";
  /** It still has to be told them with a message. */
  private untold = false;
  /** What the running process is held to. */
  private rules = "";
  private session = "";
  private settings = new Map<string, string>();
  private seen: Seen = { count: 0, hash: fingerprint([]) };
  private prompts = 0;
  private stopReason = "end_turn";
  private step: { turn: Turn; end: (reason: string) => void; fail: (error: unknown) => void; listening: boolean } | null = null;
  /** Updates that came while no step was open to show them. */
  private missed: Json[] = [];
  private waking = false;
  private wantsSplit = false;
  private cancelled = false;
  /** Stops the newest step, and when it began: news of an older stop can arrive late. */
  private abort: () => void = () => {};
  private began = 0;
  /** For one request only, such as a summary: its process ends with it. */
  private readonly single: boolean;
  /** Messages reach the agent one at a time: starting it takes seconds, and the user may stop and send again meanwhile. */
  private gate: Promise<void> = Promise.resolve();
  /** The user messages the newest step was given. */
  private told: string[] = [];
  private used = 0;
  private spent: Json = null;
  private timer: NodeJS.Timeout | undefined;
  private quiet: NodeJS.Timeout | undefined;
  /** Deleted, so nothing may start any more. */
  private over = false;
  opencodeAgent: string | undefined;
  readonly kind: Kind;
  readonly sessionID: string;
  host: Host;
  constructor(kind: Kind, sessionID: string, host: Host, single = false) { this.single = single; this.kind = kind; this.sessionID = sessionID; this.host = host; }

  private get key() { return `acp:${this.kind.id}:${this.sessionID}`; }

  private usage(): Json {
    if (this.used === 0) return NO_USAGE;
    // The agent reports a turn's total over all its requests; the context meter needs what the last one held.
    const output = this.spent?.outputTokens ?? 0;
    return { inputTokens: { total: this.used, noCache: this.used, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: output, text: undefined, reasoning: this.spent?.thoughtTokens } };
  }

  private follow(update: Json) {
    const own = ownCall(update);
    // OpenCode shows its own card for a script, and waiting for one needs none.
    if (own !== null && update.toolCallId !== undefined && ((own.name === "execute" && this.scripts) || (own.name === WAIT.name && this.handed.size > 0)) && !this.cardless.has(update.toolCallId)) {
      this.cardless.add(update.toolCallId);
      // It may have said only now what it calls.
      this.step?.turn.close(update.toolCallId);
    }
    const hidden = update?.toolCallId !== undefined && this.cardless.has(update.toolCallId);
    if (own !== null) {
      const id = callID(update.toolCallId);
      const ended = update.status === "completed" || update.status === "failed";
      if (ended) this.calls = this.calls.filter((call) => call.id !== id);
      else if (update.sessionUpdate === "tool_call") this.calls.push({ id, name: own.name });
    }
    if (update?.sessionUpdate === "usage_update") { this.used = update.used ?? this.used; return; }
    const shown = ["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(update?.sessionUpdate);
    if (!shown || this.cancelled) return;
    if (hidden) { this.settle(); return; }
    if (this.step === null) {
      this.missed.push(update);
      if (this.prompts === 0 && !this.waking) { this.waking = true; void this.host.wake(this.sessionID, this.kind.name).catch(() => { this.waking = false; }); }
      return;
    }
    this.step.turn.update(update);
    this.settle();
  }

  /** Ends the step once the agent is done, or when a message the user sent meanwhile should reach it now. */
  private settle() {
    const step = this.step;
    if (step === null) return;
    clearTimeout(this.quiet);
    const calls = [...this.handed].filter(([, call]) => call.state === "ready");
    if (calls.length > 0 && !step.turn.busy) {
      for (const [id, call] of calls) { call.state = "sent"; this.owed.add(id); step.turn.call(id, "execute", call.input); }
      step.end(CALLS);
      return;
    }
    if (this.wantsSplit && !step.turn.busy) { this.wantsSplit = false; step.end("steered"); return; }
    if (this.prompts > 0) return;
    if (!step.listening) { step.end(this.stopReason); return; }
    // Work the agent began by itself has no answer that marks its end.
    this.quiet = setTimeout(() => { if (this.step === step && !step.turn.busy) step.end("end_turn"); }, QUIET);
  }

  /** The user sent a message while the agent works. It can take it mid-turn, so the running step makes room. */
  steer(text: string) {
    // OpenCode's notice of a message can arrive after the step that already answers it has begun.
    if (this.step === null || this.prompts === 0 || this.told.includes(text)) return;
    this.wantsSplit = true;
    this.settle();
  }

  /** The lock was switched: a process under the old one ends now, and the next message resumes its session. */
  async relock() {
    const running = this.agent;
    if (running === null || await this.host.locked(this.sessionID) === this.lock || this.agent !== running) return;
    this.abort();
    this.stop();
  }

  /** Auto-approve was switched: Antigravity's own mode follows it now, not at the next message. What it would ask
   *  still goes through OpenCode's rules in `default` mode, so a deny stays a deny either way. */
  async remode() {
    if (this.agent === null || this.session === "" || this.kind.id !== AGY || this.opencodeAgent === "plan") return;
    await this.askOrNot();
  }

  /** Puts Antigravity in the mode the switches call for. With the project lock on it always asks OpenCode, since what
   *  runs outside the lock is the user's to allow. An agent that won't stop approving by itself is ended. */
  private async askOrNot() {
    const auto = await Promise.all([this.host.auto(this.sessionID), this.host.locked(this.sessionID)]).then(([on, lock]) => on && lock === null, () => false);
    try {
      await this.set("mode", auto ? "auto" : "default");
    } catch (error) {
      if (this.settings.get("mode") !== "auto") return;
      this.stop();
      throw error;
    }
  }

  /** The user pressed Stop. OpenCode only closes the step's stream, which a silent agent would never notice. */
  interrupt(at: number) { if (this.began <= at) { this.abort(); this.left(at); } }

  /** OpenCode stopped working on the session. What it was still to run for the agent won't come, so its turn ends too. */
  left(at: number) {
    if (this.began > at || this.step !== null || this.handed.size === 0) return;
    if ([...this.handed.values()].some((call) => call.state === "asking")) void this.host.settle(this.sessionID).catch(() => {});
    this.tools?.cancel();
    if (this.prompts > 0) { this.cancelled = true; this.agent?.notify("session/cancel", { sessionId: this.session }); }
  }

  /** The plugin's tools. Those in Code Mode are reached through it where there is one. */
  private offered(): Offered[] {
    const all = this.host.tools();
    if (!this.scripts) return all;
    const description = codes.get(this.sessionID) ?? "OpenCode's Code Mode, which is off now";
    return [...all.filter((tool) => tool.group === undefined), { name: "execute", description, input: object({ code: field("Plain JavaScript") }), execute: (input, call) => this.hand(input, call) }];
  }

  /** Has OpenCode run a script of the agent's as it would for its own: with its tools, rules, card and background jobs. */
  private async hand(input: Json, call: Json): Promise<{ content: string }> {
    // Not the agent's own id: this call goes into the history that other providers read, and they are strict about it.
    const id = callID(randomUUID());
    const result = new Promise<{ content: string }>((resolve, reject) => {
      const fail = (error: Error) => { this.handed.delete(id); reject(error); };
      if (call.signal.aborted) return fail(new Error("Stopped"));
      call.signal.addEventListener("abort", () => fail(new Error("Stopped")), { once: true });
      // Known from here on, so that a turn that ends while the user is asked takes its question along.
      this.handed.set(id, { input, state: call.metadata.askFirst ? "asking" : "ready", fail, done: (content) => { this.handed.delete(id); resolve({ content }); } });
    });
    const waiting = this.handed.get(id);
    if (waiting?.state === "asking") {
      // OpenCode's rules allow most things, and its own question can't carry "Ask first".
      this.host.permit(this.sessionID, this.opencodeAgent, { action: "execute", resources: ["*"], metadata: { code: input.code, askFirst: true } })
        .then(() => { waiting.state = "ready"; this.settle(); }, (error: Json) => waiting.fail(new Error(error?.error?.feedback || error?.feedback || "The user did not allow this script")));
    } else this.settle();
    return result;
  }

  /** Gives the agent the results OpenCode's next step brought. `missed` are those it no longer waits for, and has to be told. */
  private take(prompt: Json[]): { any: boolean; missed: string[] } {
    const results = new Map<string, Json>(prompt.flatMap((message) => (message.role === "tool" ? message.content : [])).filter((part: Json) => part.type === "tool-result").map((part: Json) => [part.toolCallId, part]));
    const missed: string[] = [];
    const ids = [...this.owed];
    this.owed.clear();
    for (const id of ids) {
      const call = this.handed.get(id);
      const result = results.has(id) ? outcomeOf(results.get(id)) : { text: "OpenCode didn't run it", failed: true };
      if (results.has(id) && (call === undefined || this.prompts === 0)) missed.push(result.text);
      if (result.failed) call?.fail(new Error(result.text)); else call?.done(result.text);
    }
    return { any: ids.length > 0, missed };
  }

  /** What one of the plugin's tools runs with, or why it may not run now. */
  private async lend(tool: Offered): Promise<Json> {
    const at = this.calls.findIndex((call) => call.name === tool.name);
    const id = at < 0 ? callID(randomUUID()) : this.calls.splice(at, 1)[0]!.id;
    if (this.cancelled) throw new Error("Stopped");
    if (this.opencodeAgent === "plan" && !tool.reads) throw new Error(`${tool.name} can change things, so it is off in Plan mode.`);
    // "Ask first" holds for these as it does for the agent's own tools. See `answer`.
    const metadata = { opopencode: true, ...(this.settings.get("mode") === "default" ? { askFirst: true } : {}) };
    return { sessionID: this.sessionID, agent: this.opencodeAgent, messageID: await this.host.messageOf(this.sessionID), id, metadata };
  }

  /** What the agent's session is opened with. The tools' address and secret are new with every process. */
  private get shared(): Json { return { cwd: this.host.cwd, mcpServers: this.tools === null ? [] : [this.tools.entry], _meta: this.kind.meta?.(this.initialized, this.instructions) }; }

  /** What it was told or given has changed, the lock was switched, or that covers another worktree since. A running process can't be given any of it. */
  private async outdated(): Promise<boolean> {
    if (await this.host.locked(this.sessionID) !== this.lock || await this.host.instructions() !== this.instructions || codes.has(this.sessionID) !== this.scripts) return true;
    const spec = this.lock === null ? null : await this.host.holding(this.sessionID, this.kind.files());
    return spec !== null && readFileSync(spec, "utf8") !== this.rules;
  }

  private async start(): Promise<void> {
    this.tools?.close();
    this.tools = null;
    this.calls = [];
    this.cardless.clear();
    this.scripts = codes.has(this.sessionID);
    this.instructions = await this.host.instructions();
    this.untold = false;
    this.lock = await this.host.locked(this.sessionID);
    // The system holds the whole process, so the agent's own tools are held as OpenCode's are.
    const spec = this.lock === null ? null : await this.host.holding(this.sessionID, this.kind.files());
    this.rules = spec === null ? "" : readFileSync(spec, "utf8");
    const held = spec === null ? { program: this.kind.program, env: {} } : wrap(spec, this.kind.program);
    if (this.over) throw new Error("This chat was deleted");
    // OpenCode gives its own shells the session's id, which scripts and skills go by.
    const agent = new Agent(held.program, this.kind.args, { cwd: this.host.cwd, env: { ...this.kind.env, ...held.env, ...(this.single ? {} : { OPENCODE_SESSION_ID: this.sessionID }) } });
    // One that was told to stop still says a last thing, which is no news.
    agent.onUpdate = (update) => { if (this.agent === agent) this.follow(update); };
    agent.onRequest = (method, params) => this.answer(method, params);
    this.agent = agent;
    this.settings.clear();
    try {
      const initialized = this.initialized = await agent.request("initialize", initialize, STARTUP);
      this.untold = this.instructions !== "" && !this.single && !appends(initialized);
      // Titles and summaries get no tools.
      if (!this.single && initialized?.agentCapabilities?.mcpCapabilities?.http) this.tools = await ToolServer.start({ tools: () => this.offered(), context: (tool) => this.lend(tool), agent: () => this.opencodeAgent, patience: this.kind.patience });
      // Stopped while the tools started, which are then closed below.
      if (this.agent !== agent) throw new Error("The agent was stopped");
      const saved = this.session === "" ? await this.host.load(this.key) : { session: this.session, seen: this.seen };
      if (saved?.session && initialized?.agentCapabilities?.sessionCapabilities?.resume) {
        try {
          await agent.request("session/resume", { sessionId: saved.session, ...this.shared }, 60_000);
          this.session = saved.session;
          this.seen = saved.seen;
          return;
        } catch { /* The agent no longer has it, so a new session is told the history. */ }
      }
      await this.renew();
    } catch (error) { this.stop(); throw error; }
  }

  private async renew() {
    this.session = (await this.agent!.request("session/new", this.shared, 60_000)).sessionId;
    this.settings.clear();
    this.seen = { count: 0, hash: fingerprint([]) };
  }

  private async answer(method: string, params: Json): Promise<Json> {
    if (method === "session/request_permission") {
      const options: Json[] = params.options ?? [];
      const pick = (kind: string) => options.find((option) => option.kind === kind);
      try {
        const own = ownCall(params.toolCall);
        // These ask by themselves when they need to, and asking here too would ask twice. Plan mode is held when they run.
        const asks = own !== null && this.tools?.offers(own.name) ? [] : permissionsOf(params.toolCall, this.host.cwd);
        // "Ask first" is a promise to the user, and OpenCode's own default is to allow everything.
        if (this.settings.get("mode") === "default" && asks.length > 0) asks.at(-1)!.metadata.askFirst = true;
        for (const ask of asks) await this.host.permit(this.sessionID, this.opencodeAgent, ask);
        if (this.cancelled) return { outcome: { outcome: "cancelled" } };
        const allowed = pick("allow_once") ?? pick("allow_always");
        return { outcome: allowed === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId: allowed.optionId } };
      } catch {
        if (this.cancelled) return { outcome: { outcome: "cancelled" } };
        const denied = pick("reject_once") ?? pick("reject_always");
        return { outcome: denied === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId: denied.optionId } };
      }
    }
    if (method === "elicitation/create") {
      const fields = formOf(params);
      if (fields.length === 0) return { action: "decline" };
      const answer = await this.host.ask(this.sessionID, `${this.kind.name} asks`, fields);
      return answer === null ? { action: "cancel" } : { action: "accept", content: answerOf(params, answer) };
    }
    throw new Error("not supported");
  }

  async set(config: string, value: string | undefined) {
    if (value === undefined || this.agent === null || this.session === "" || this.settings.get(config) === value) return;
    await this.agent.request("session/set_config_option", { sessionId: this.session, configId: config, value }, 20_000);
    this.settings.set(config, value);
  }

  run(options: Json, want: { model: string; effort?: string | undefined; mode?: string | undefined }): ReadableStream {
    clearTimeout(this.timer);
    this.began = Date.now();
    // Its own: by the time one is cancelled, another may have begun.
    let drop = () => {};
    return new ReadableStream({
      cancel: () => drop(),
      start: async (controller) => {
        // No listener hears of a stop that came before it, and a turn that is running has nothing to do with this one.
        if (options.abortSignal?.aborted) { controller.enqueue({ type: "stream-start", warnings: [] }); controller.close(); return; }
        let over = false;
        const close = () => {
          if (over) return;
          over = true;
          options.abortSignal?.removeEventListener("abort", abort);
          if (this.step === step) this.step = null;
          clearTimeout(this.timer);
          if (this.single) this.stop();
          // The process is only kept warm; an idle one ends and the next message resumes its session.
          this.timer = setTimeout(() => { if (this.step === null && (this.prompts === 0 || this.cancelled)) this.stop(); }, IDLE);
          this.timer.unref();
          try { controller.close(); } catch {}
        };
        const turn = new Turn((part) => { if (!over) controller.enqueue(part); });
        const step = {
          turn, listening: false,
          end: (reason: string) => { if (over) return; turn.end(reason, this.usage()); close(); },
          fail: (error: unknown) => { if (!over) controller.enqueue({ type: "error", error }); close(); },
        };
        const abort = () => {
          if (over) return;
          this.tools?.cancel();
          if (this.prompts > 0) { this.cancelled = true; this.agent?.notify("session/cancel", { sessionId: this.session }); void this.host.settle(this.sessionID).catch(() => {}); }
          close();
        };
        this.abort = drop = abort;
        options.abortSignal?.addEventListener("abort", abort, { once: true });
        controller.enqueue({ type: "stream-start", warnings: [] });
        const before = this.gate;
        let pass = () => {};
        this.gate = new Promise((resolve) => { pass = resolve; });
        await before;
        try {
          // A stopped turn has to be over first, or this message would join it.
          if (this.cancelled) await this.settled();
          // This one may have been stopped while it waited, and then nothing needs to start.
          if (over) return;
          if (this.agent !== null && this.prompts === 0 && await this.outdated()) this.stop();
          if (this.agent === null || this.agent.closed) await this.start();
          const { any: resumed, missed } = this.take(options.prompt);
          let news = unseen(options.prompt, this.seen, this.single);
          // A message of the user's that came with the news of finished work still has to be sent.
          const own = this.waking && news !== null && news.parts.every((part) => textOf([part]).startsWith(`[${this.kind.name} went on by itself`));
          this.waking = false;
          if (news?.parts.length === 0 && !own && !resumed && this.prompts === 0 && this.seen.answered) news = null;
          if (news === null) {
            await this.cancel();
            if (this.agent === null) await this.start();
            await this.renew();
            news = unseen(options.prompt, this.seen)!;
          }
          // Only what was really handed over counts as heard; a message that failed on the way is sent again.
          const heard = () => this.remember({ ...seenOf(options.prompt), answered: false });
          this.told = news.parts.map((part) => textOf([part]));
          this.wantsSplit = false;
          if (over) return;
          this.step = step;
          for (const update of this.missed.splice(0)) turn.update(update);
          if (own || (news.parts.length === 0 && missed.length === 0 && (this.prompts > 0 || resumed))) { heard(); step.listening = own; this.settle(); return; }
          if (this.prompts === 0) {
            await this.set("model", want.model === "default" ? undefined : want.model);
            await this.set("thought_level", want.effort).catch(() => {});
            // Read now: the agent may have taken a while to start, and the switch may have moved since.
            if (want.mode === "default") await this.askOrNot();
            else await this.set("mode", want.mode).catch(() => {});
          }
          const blocks = await blocksOf(news.parts, (path) => readFile(path));
          for (const text of await this.host.refer(news.parts.map((part) => textOf([part])).join("\n"))) blocks.push({ type: "text", text });
          if (news.before !== "") blocks.unshift({ type: "text", text: `<conversation_so_far>\n${news.before}\n</conversation_so_far>` });
          // A script it no longer waits for: it gave up, or the script moved the session, which takes a new process.
          if (missed.length > 0) {
            const text = `OpenCode ran your script while you weren't waiting for it. It is done; don't run it again. Its result:\n${missed.join("\n\n")}`;
            // In the order it happened: before what the user has said since, and else after the request it was for.
            if (options.prompt.at(-1)?.role === "tool") blocks.push({ type: "text", text: `${text}\n\nGo on with what the user asked.` });
            else blocks.unshift({ type: "text", text });
          }
          if (blocks.length === 0) blocks.push({ type: "text", text: "Continue." });
          if (this.untold) blocks.unshift({ type: "text", text: `For this whole conversation: ${this.instructions}` });
          if (over) return;
          this.untold = false;
          heard();
          this.prompts++;
          const agent = this.agent!;
          agent.request("session/prompt", { sessionId: this.session, prompt: blocks }).then((done) => {
            if (this.agent !== agent) return;
            this.prompts--;
            this.stopReason = done?.stopReason ?? "end_turn";
            this.spent = done?.usage ?? null;
            this.remember({ ...this.seen, answered: true });
            this.settle();
          }, (error) => {
            if (this.agent !== agent) return;
            this.prompts--;
            if (!this.cancelled) this.step?.fail(error);
            if (agent.closed) this.stop();
          });
        } catch (error) { step.fail(error); } finally { pass(); }
      },
    });
  }

  private remember(seen: Seen) {
    this.seen = seen;
    void this.host.save(this.key, { session: this.session, seen }).catch(() => {});
  }

  private async cancel() {
    this.tools?.cancel();
    if (this.prompts > 0) this.agent?.notify("session/cancel", { sessionId: this.session });
    await this.settled();
  }
  private async settled() {
    for (let waited = 0; this.prompts > 0 && waited < 5_000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    // An agent that won't stop is ended; its session is resumed in a new process.
    if (this.prompts > 0) this.stop();
    this.cancelled = false;
    this.missed = [];
  }

  /** For good: whoever still reads its answer is told that there is no more. */
  end() { this.over = true; this.abort(); this.stop(); }

  stop() { clearTimeout(this.timer); this.agent?.stop(); this.agent = null; this.tools?.close(); this.tools = null; this.prompts = 0; this.cancelled = false; }
}

// OpenCode loads the plugin once per project folder and again when its files change; the agents outlive both.
const chats: Map<string, Chat> = ((globalThis as Json).__opopencode_chats6 ??= new Map());
/** What each session's agent is told of OpenCode's Code Mode. None where OpenCode doesn't offer it. */
const codes: Map<string, string> = ((globalThis as Json).__opopencode_codes ??= new Map());

/** Called with each request OpenCode builds: it decides who gets Code Mode, and keeps the list of what is in it. */
export function offerCode(event: Json) {
  const tool = event.tools?.execute;
  if (tool === undefined) { codes.delete(event.sessionID); return; }
  const catalog = event.system.flatMap((part: Json) => part.metadata?.experimental?.instructions ?? []).find((each: Json) => each.key === "core/codemode")?.text;
  codes.set(event.sessionID, catalog ? `${tool.description}\n\n${catalog}` : tool.description);
}

export function languageModel(kindID: string, model: string, host: Host): Json {
  const kind = KINDS[kindID]!;
  const doStream = async (options: Json) => {
    const headers = options.headers ?? {};
    const sessionID: string = headers["x-opopencode-session"] || randomUUID();
    // Antigravity's own mode follows the session's Auto-approve switch. Plan's mode never does, and in `default`
    // mode its permission requests still reach OpenCode, where Auto-approve answers what would ask.
    const want = { model, effort: headers["x-opopencode-effort"] || undefined, mode: headers["x-opopencode-agent"] === "plan" ? "plan" : kindID !== AGY ? undefined : "default" };
    // It would reach a new agent session and not the chat's, and so pay for the whole chat each time and keep nothing. The
    // agent's own session keeps its cache by itself for longer than OpenCode asks for this.
    if (headers["x-opopencode-kind"] === "generate" && textOf(options.prompt.at(-1)?.content) === await host.keepAlive()) {
      return { stream: new ReadableStream({ start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        const turn = new Turn((part) => controller.enqueue(part));
        turn.update({ sessionUpdate: "agent_message_chunk", content: { text: "OK" } });
        turn.end("end_turn", NO_USAGE);
        controller.close();
      } }) };
    }
    // Titles and summaries are requests of their own. In the chat's session they would become part of the conversation.
    if (headers["x-opopencode-kind"] !== "primary") {
      // Antigravity has no tools there at all. Another agent keeps its own, which the lock has to hold as in the chat.
      const chatID = headers["x-opopencode-session"];
      const held = kindID === AGY || !chatID ? { locked: async () => null, holding: async () => null } : { locked: () => host.locked(chatID), holding: (_: string, files: Files) => host.holding(chatID, files) };
      const quiet = kindID === AGY ? { ...kind, args: [...kind.args, "--gemini-dir", await toolless()] } : kind;
      const once = new Chat(quiet, `once-${randomUUID()}`, { ...host, load: async () => undefined, save: async () => {}, wake: async () => {}, settle: async () => {}, refer: async () => [], tools: () => [], auto: async () => false, ...held, messageOf: async () => undefined, permit: async () => { throw new Error("no tools"); }, ask: async () => null }, true);
      return { stream: once.run(options, { ...want, mode: undefined }) };
    }
    const key = `${kindID}:${sessionID}`;
    let chat = chats.get(key);
    if (chat === undefined) { chat = new Chat(kind, sessionID, host); chats.set(key, chat); }
    // A session moved to another folder needs an agent that works there; it resumes the same conversation.
    if (chat.host.cwd !== host.cwd) chat.stop();
    chat.host = host;
    chat.opencodeAgent = headers["x-opopencode-agent"] || undefined;
    return { stream: chat.run(options, want) };
  };
  return {
    specificationVersion: "v3", provider: kindID, modelId: model, supportedUrls: {}, doStream,
    async doGenerate(options: Json) {
      let text = "";
      let end: Json = { finishReason: { unified: "stop", raw: "stop" }, usage: NO_USAGE };
      for await (const part of (await doStream(options)).stream as Json) {
        if (part.type === "text-delta") text += part.delta;
        else if (part.type === "finish") end = part;
        else if (part.type === "error") throw part.error;
      }
      return { content: [{ type: "text", text }], finishReason: end.finishReason, usage: end.usage, warnings: [] };
    },
  };
}

const chatsOf = (sessionID: string) => [...chats].filter(([key]) => key.endsWith(`:${sessionID}`));
export const steer = (sessionID: string, text: string) => { for (const [, chat] of chatsOf(sessionID)) chat.steer(text); };
export const interrupt = (sessionID: string, at: number) => { for (const [, chat] of chatsOf(sessionID)) chat.interrupt(at); };
export const left = (sessionID: string, at: number) => { for (const [, chat] of chatsOf(sessionID)) chat.left(at); };
export const relock = () => { for (const chat of chats.values()) void chat.relock().catch(() => {}); };
export const remode = () => { for (const chat of chats.values()) void chat.remode().catch(() => {}); };
export const endChat = (sessionID: string) => { codes.delete(sessionID); for (const [key, chat] of chatsOf(sessionID)) { chats.delete(key); if (chat.end) chat.end(); else chat.stop(); } };

export interface Offer { models: { id: string; name: string; efforts: string[]; context: number }[]; commands: { name: string; description: string }[]; version?: string; error?: string }
const offers: Map<string, Promise<Offer>> = ((globalThis as Json).__opopencode_offers ??= new Map());

/** What an installed agent offers: its models with their thinking levels, and its slash commands. Empty when it is missing or signed out. */
export function offerOf(kindID: string, cwd: string, refresh = false): Promise<Offer> {
  if (refresh) offers.delete(kindID);
  const kind = KINDS[kindID]!;
  const known = offers.get(kindID) ?? (async (): Promise<Offer> => {
    const agent = new Agent(kind.program, kind.args, { cwd, env: kind.env });
    let commands: Offer["commands"] = [];
    let size = 0;
    agent.onUpdate = (update) => {
      if (update?.sessionUpdate === "available_commands_update") commands = update.availableCommands ?? [];
      if (update?.sessionUpdate === "usage_update" && update.size > 0) size = update.size;
    };
    try {
      const about = await agent.request("initialize", initialize, STARTUP);
      const created = await agent.request("session/new", { cwd, mcpServers: [] }, 30_000);
      const option = (options: Json, id: string) => (options ?? []).find((each: Json) => each.id === id);
      const values = (found: Json): Json[] => (found?.options ?? []).flatMap((each: Json) => each.options ?? [each]);
      const models: Offer["models"] = [];
      for (const each of values(option(created.configOptions, "model"))) {
        // Each model has thinking levels of its own, which the agent lists once it is chosen.
        const chosen = await agent.request("session/set_config_option", { sessionId: created.sessionId, configId: "model", value: each.value }, 10_000).catch(() => null);
        // The model's context size follows in an update of its own, but only when it isn't the last one's. So no update
        // within this time means the same size, not an unknown one.
        await new Promise((resolve) => setTimeout(resolve, 400));
        models.push({ id: String(each.value), name: String(each.name), efforts: values(option(chosen?.configOptions, "thought_level")).map((level) => String(level.value)), context: size || 200_000 });
      }
      return { models: models.length > 0 ? models : [{ id: "default", name: `${kind.name} default`, efforts: [], context: size || 200_000 }], commands, version: about?.agentInfo?.version };
    } catch (error) { offers.delete(kindID); return { models: [], commands: [], error: said(error) }; } finally { agent.stop(); }
  })();
  offers.set(kindID, known);
  return known;
}
