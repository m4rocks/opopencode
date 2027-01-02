// The plugin's own tools for the agents that run through ACP. ACP lets a client name MCP servers for a session, and this is
// one: HTTP on this computer only, started for one agent process, with a secret only that agent is given.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { said } from "./shared.ts";
import type { Tool } from "./tools.ts";

type Json = any;

/** What the agent knows the server as. */
export const SERVER = "opopencode";
/** The first is the one offered to a client that asks for one not listed. Older ones send batches or need event streams. */
const VERSIONS = ["2025-11-25", "2025-06-18"];
const LARGEST = 4 * 1024 * 1024;

/** `reads`: it changes nothing, so it also works in Plan mode. A tool that doesn't say so is refused there. */
export type Offered = Tool & { reads?: boolean; /** A description that changes, written when the agent asks. */ describe?(agent?: string): Promise<string> };

export interface Lender {
  tools(): Offered[];
  /** The OpenCode agent the session is on, whose rules a description follows. */
  agent?(): string | undefined;
  /** The `call` a tool runs with, without its signal. Throws to refuse it, with a sentence for the agent. */
  context(tool: Offered): Promise<Json>;
  /** How long the agent waits for a tool, less some room, in milliseconds. */
  patience: number;
}

export const WAIT: Offered = {
  name: "wait_for_tool", reads: true,
  description: "Get the result of an opopencode tool that answered it is still running.",
  input: { type: "object", properties: { id: { type: "string", description: "The id it gave" } }, required: ["id"], additionalProperties: false },
  execute: async () => { throw new Error("The server answers this one itself"); },
};

/** The plugin's tool an ACP tool call names, and what it was given. Null for any other tool, whatever its title says. */
export function ownCall(call: Json): { name: string; input: Json } | null {
  const raw = call?.rawInput ?? call?.args ?? {};
  // Vibe has no name on a call and says it beside it.
  const called = call?.name ?? call?._meta?.tool_name;
  // Antigravity calls a server's tool through its own one when it hasn't loaded the server.
  if (called === "call_mcp_tool") return raw.ServerName === SERVER && typeof raw.ToolName === "string" ? { name: raw.ToolName, input: raw.Arguments ?? {} } : null;
  const name = /^(?:mcp_)?opopencode_(\w+)$/.exec(String(called ?? ""))?.[1];
  // Antigravity adds a summary of its own to every call and takes it out again.
  const { toolSummary: _, ...input } = raw;
  return name === undefined ? null : { name, input };
}

/** What is wrong with a tool's input, or null. OpenCode checks it for its own agents, and the tools count on that. */
export function problemWith(schema: Json, value: Json, at = "input"): string | null {
  const type = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  if (schema.type !== undefined && schema.type !== type && !(schema.type === "integer" && Number.isInteger(value))) return `${at} must be ${/^[aio]/.test(schema.type) ? "an" : "a"} ${schema.type}`;
  if (schema.enum !== undefined && !schema.enum.includes(value)) return `${at} must be one of ${schema.enum.join(", ")}`;
  if (type === "array" && schema.items) for (const [index, each] of value.entries()) { const problem = problemWith(schema.items, each, `${at}[${index}]`); if (problem) return problem; }
  if (type !== "object") return null;
  const properties = schema.properties ?? {};
  for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) return `${at}.${key} is missing`;
  for (const [key, each] of Object.entries(value)) {
    if (!Object.hasOwn(properties, key)) { if (schema.additionalProperties === false) return `${at}.${key} is not known`; continue; }
    const problem = problemWith(properties[key], each, `${at}.${key}`);
    if (problem) return problem;
  }
  return null;
}

const answered = (text: string, isError = false) => ({ content: [{ type: "text", text }], ...(isError ? { isError } : {}) });
const digest = (text: string) => createHash("sha256").update(text).digest();

/** How long the result of a tool waits to be asked for. */
const KEPT = 30 * 60_000;

class Refused extends Error {
  readonly code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}

interface Job { stop: AbortController; done: Promise<Json>; /** Until an unfetched result is let go. */ expiry?: NodeJS.Timeout }

export class ToolServer {
  private readonly lender: Lender;
  private readonly secret = randomBytes(32).toString("base64url");
  private readonly server: Server;
  /** Tools that are running, and finished ones whose result the agent hasn't fetched. */
  private readonly jobs = new Map<string, Job>();
  /** The requests being answered, for the agent to cancel. */
  private readonly asked = new Map<string, AbortController>();
  private port = 0;

  private constructor(lender: Lender) {
    this.lender = lender;
    this.server = createServer((request, response) => void this.serve(request, response).catch(() => response.destroy()));
    // It must never be what keeps OpenCode from closing.
    this.server.unref();
  }

  static async start(lender: Lender): Promise<ToolServer> {
    const own = new ToolServer(lender);
    await new Promise<void>((resolve, reject) => { own.server.once("error", reject); own.server.listen(0, "127.0.0.1", resolve); });
    own.port = (own.server.address() as { port: number }).port;
    return own;
  }

  /** How ACP's `mcpServers` names it. */
  get entry(): Json { return { type: "http", name: SERVER, url: `http://127.0.0.1:${this.port}/mcp`, headers: [{ name: "Authorization", value: `Bearer ${this.secret}` }] }; }

  offers(name: string): boolean { return [WAIT, ...this.lender.tools()].some((tool) => tool.name === name); }

  /** Stops every running tool: the user pressed Stop. */
  cancel() { for (const [id, job] of this.jobs) { job.stop.abort(); this.drop(id); } }
  private drop(id: string) { clearTimeout(this.jobs.get(id)?.expiry); this.jobs.delete(id); }

  close() { this.cancel(); this.server.close(); this.server.closeAllConnections(); }

  private async serve(request: IncomingMessage, response: ServerResponse) {
    const answer = (status: number, body?: Json, headers: Record<string, string> = {}) => {
      response.writeHead(status, { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    };
    const fail = (status: number, code: number, message: string, id: Json = null) => answer(status, { jsonrpc: "2.0", id, error: { code, message } });
    // A web page can reach this port too, under a name it pointed here. Browsers say where a request comes from; agents don't.
    if (request.headers.host !== `127.0.0.1:${this.port}` || request.headers.origin !== undefined) return answer(403);
    if (!timingSafeEqual(digest(request.headers.authorization ?? ""), digest(`Bearer ${this.secret}`))) return answer(401, undefined, { "www-authenticate": "Bearer" });
    if (request.url !== "/mcp") return answer(404);
    // There is nothing to stream and no session to end, which the protocol lets a server say this way.
    if (request.method !== "POST") return answer(405, undefined, { allow: "POST" });

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) { size += chunk.length; if (size > LARGEST) return answer(413, undefined, { connection: "close" }); chunks.push(chunk); }
    let message: Json;
    try { message = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return fail(400, -32700, "That is not JSON"); }
    if (message === null || typeof message !== "object" || Array.isArray(message) || message.jsonrpc !== "2.0") return fail(400, -32600, "Send one JSON-RPC message at a time");
    const version = request.headers["mcp-protocol-version"];
    if (version !== undefined && !VERSIONS.includes(String(version))) return fail(400, -32600, `Unsupported protocol version; this server speaks ${VERSIONS.join(" and ")}`, message.id ?? null);
    // An agent and its subagents can each have a connection, which number their requests alike.
    const session = String(request.headers["mcp-session-id"] ?? "");
    if (message.id === undefined || typeof message.method !== "string") {
      if (message.method === "notifications/cancelled") this.asked.get(`${session} ${JSON.stringify(message.params?.requestId)}`)?.abort();
      return answer(202);
    }

    const key = `${session} ${JSON.stringify(message.id)}`;
    const gone = new AbortController();
    this.asked.set(key, gone);
    response.once("close", () => gone.abort());
    try {
      const result = await this.answer(message.method, message.params ?? {}, gone.signal);
      answer(200, { jsonrpc: "2.0", id: message.id, result }, message.method === "initialize" ? { "mcp-session-id": randomUUID() } : {});
    } catch (error) {
      fail(200, error instanceof Refused ? error.code : -32603, said(error), message.id);
    } finally { if (this.asked.get(key) === gone) this.asked.delete(key); }
  }

  private async answer(method: string, params: Json, gone: AbortSignal): Promise<Json> {
    if (method === "initialize") return { protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: SERVER, version: "0.0.1" } };
    if (method === "ping") return {};
    if (method === "tools/list") return { tools: await Promise.all([...this.lender.tools(), WAIT].map(async (tool) => ({ name: tool.name, description: (await tool.describe?.(this.lender.agent?.()).catch(() => undefined)) ?? tool.description, inputSchema: tool.input, ...(tool.reads ? { annotations: { readOnlyHint: true } } : {}) }))) };
    if (method !== "tools/call") throw new Refused(-32601, `${method} is not supported`);
    const tool = [WAIT, ...this.lender.tools()].find((each) => each.name === params.name);
    if (tool === undefined) throw new Refused(-32602, `No tool is called ${params.name}`);
    const input = params.arguments ?? {};
    const problem = problemWith(tool.input, input);
    if (problem !== null) return answered(problem, true);
    if (tool !== WAIT) return this.wait(this.begin(tool, input), gone, true);
    if (!this.jobs.has(input.id)) return answered(`Nothing is running with the id ${input.id}. Its result was already given, or it was stopped.`, true);
    return this.wait(input.id, gone, false);
  }

  private begin(tool: Offered, input: Json): string {
    const id = randomBytes(4).toString("hex");
    const stop = new AbortController();
    const run = async () => {
      try {
        const call = await this.lender.context(tool);
        if (stop.signal.aborted) throw new Error("Stopped");
        return answered((await tool.execute(input, { ...call, signal: stop.signal })).content);
      } catch (error) { return answered(said(error) || "It failed without saying why", true); }
    };
    const done = run();
    this.jobs.set(id, { stop, done });
    // An agent that forgot about it would leave its result here for good.
    void done.then(() => { const job = this.jobs.get(id); if (job !== undefined) job.expiry = setTimeout(() => this.drop(id), KEPT).unref(); });
    return id;
  }

  /**
   * The tool's result, or word that it goes on. Agents give up on a tool after a fixed time, whatever it reports meanwhile,
   * and a check, a password or the user's approval can take longer.
   */
  private async wait(id: string, gone: AbortSignal, first: boolean): Promise<Json> {
    const job = this.jobs.get(id)!;
    let leave = () => {};
    let timer: NodeJS.Timeout | undefined;
    const left = new Promise<null>((resolve) => { leave = () => resolve(null); timer = setTimeout(leave, this.lender.patience); });
    gone.addEventListener("abort", leave, { once: true });
    job.stop.signal.addEventListener("abort", leave, { once: true });
    const result = await Promise.race([job.done, left]);
    clearTimeout(timer);
    gone.removeEventListener("abort", leave);
    job.stop.signal.removeEventListener("abort", leave);
    if (job.stop.signal.aborted) return answered("Stopped", true);
    // Nobody heard the answer. A tool whose own call was cancelled ends; one that is only waited for goes on.
    if (gone.aborted) { if (first) { job.stop.abort(); this.drop(id); } return answered("Cancelled", true); }
    if (result === null) return answered(`Not finished yet, and still going: it may be working, or waiting for the user. Call ${WAIT.name} with id "${id}" for its result. Don't start it again.`);
    this.drop(id);
    return result;
  }
}
