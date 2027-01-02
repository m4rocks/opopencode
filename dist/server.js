// src/acp.ts
import { createHash as createHash3, randomUUID as randomUUID3 } from "node:crypto";
import { readFileSync as readFileSync3 } from "node:fs";
import { readFile as readFile2 } from "node:fs/promises";
import { homedir as homedir7 } from "node:os";
import { join as join6 } from "node:path";

// src/acp-client.ts
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
var Agent = class {
  next = 0;
  waiting = /* @__PURE__ */ new Map();
  child;
  closed = false;
  onUpdate = () => {
  };
  onRequest = async () => {
    throw new Error("not supported");
  };
  constructor(program, args, options = {}) {
    this.child = spawn(program, args, { cwd: options.cwd, env: { ...process.env, ...options.env }, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    const end = (why) => {
      if (this.closed) return;
      this.closed = true;
      for (const { reject } of this.waiting.values()) reject(new Error(why));
      this.waiting.clear();
    };
    this.child.once("error", (error) => end(`${program} could not start: ${error.message}`));
    this.child.once("exit", (code) => end(`${program} stopped (${code})`));
    this.child.stdin.on("error", () => {
    });
    createInterface({ input: this.child.stdout }).on("line", (line) => this.read(line));
  }
  read(line) {
    let message2;
    try {
      message2 = JSON.parse(line);
    } catch {
      return;
    }
    if (message2.method !== void 0) {
      if (message2.id === void 0) {
        if (message2.method === "session/update") this.onUpdate(message2.params?.update);
        return;
      }
      this.onRequest(message2.method, message2.params).then(
        (result) => this.write({ jsonrpc: "2.0", id: message2.id, result }),
        (error) => this.write({ jsonrpc: "2.0", id: message2.id, error: { code: -32601, message: String(error?.message ?? error) } })
      );
      return;
    }
    const waiting2 = this.waiting.get(message2.id);
    if (waiting2 === void 0) return;
    this.waiting.delete(message2.id);
    if (message2.error !== void 0) waiting2.reject(new Error(message2.error.message ?? "request failed"));
    else waiting2.resolve(message2.result);
  }
  write(message2) {
    if (!this.closed) this.child.stdin.write(`${JSON.stringify(message2)}
`);
  }
  request(method, params, timeout) {
    if (this.closed) return Promise.reject(new Error("the agent is not running"));
    const id = ++this.next;
    return new Promise((resolve11, reject) => {
      const timer = timeout === void 0 ? void 0 : setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`${method} did not answer`));
      }, timeout);
      this.waiting.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve11(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        }
      });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }
  notify(method, params) {
    this.write({ jsonrpc: "2.0", method, params });
  }
  stop() {
    this.child.stdin.end();
    setTimeout(() => this.child.kill(), 500).unref();
  }
};
var initialize = { protocolVersion: 1, clientInfo: { name: "opopencode", version: "0.0.1" }, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } } };

// src/cards.ts
import { isAbsolute, relative, resolve } from "node:path";
var first = (source, ...names) => {
  for (const name of names) if (typeof source?.[name] === "string") return source[name];
  return void 0;
};
function card(update) {
  const raw = update.rawInput ?? update.args ?? {};
  const named = String(update.name ?? "");
  const path = first(raw, "Path", "AbsolutePath", "TargetFile", "file_path", "path") ?? update.locations?.[0]?.path;
  const command = first(raw, "CommandLine", "command", "cmd");
  if (named === "update_steps" && Array.isArray(raw.steps)) {
    return { name: "todowrite", input: { todos: raw.steps.map((step) => ({ content: String(step.title), status: step.status === "done" ? "completed" : ["pending", "in_progress", "cancelled"].includes(step.status) ? step.status : "pending" })) } };
  }
  if (update.kind === "execute" && command !== void 0) return { name: "shell", input: { command, ...first(raw, "toolSummary") ? { description: raw.toolSummary } : {} } };
  if (path !== void 0) {
    const content = first(raw, "Content", "CodeContent", "content");
    const [from, to] = [first(raw, "Target", "TargetContent", "old_string"), first(raw, "Replacement", "ReplacementContent", "new_string")];
    if (from !== void 0 && to !== void 0) return { name: "edit", input: { path, oldString: from, newString: to } };
    if (update.kind === "edit" && content !== void 0) return { name: "write", input: { path, content } };
    if (update.kind === "read") return { name: "read", input: { path } };
  }
  const pattern = first(raw, "Query", "Pattern", "query", "pattern");
  if (update.kind === "search" && pattern !== void 0) return { name: "grep", input: { pattern, ...path === void 0 ? {} : { path } } };
  const label2 = named || String(update.kind ?? "tool");
  return { name: `agent_${label2.replace(/\W/g, "_")}`, input: { title: update.title ?? label2, ...raw } };
}
var resultOf = (update) => {
  const shown = (update.content ?? []).map((each) => each.type === "diff" ? "" : each.content?.text ?? "").filter(Boolean).join("\n");
  const output = typeof update.rawOutput === "string" ? update.rawOutput : update.rawOutput?.output ?? update.rawOutput?.error ?? update.rawOutput?.stdout;
  return shown || (typeof output === "string" ? output : "") || (update.status === "failed" ? "Failed" : "Done");
};
var PATHS = ["Path", "AbsolutePath", "TargetFile", "DirectoryPath", "SearchPath", "SearchDirectory", "file_path", "path"];
function permissionsOf(call, cwd) {
  const { name, input } = card(call);
  const raw = call.rawInput ?? {};
  const place = (given) => {
    const path = resolve(cwd, given.replace(/^\/(?=[A-Za-z]:)/, ""));
    const inside = relative(cwd, path);
    const outside = inside.startsWith("..") || isAbsolute(inside);
    const shown = (outside ? path : inside || ".").replaceAll("\\", "/");
    return { path, shown, outside: outside ? [{ action: "external_directory", resources: [shown], metadata: { filepath: path } }] : [] };
  };
  if (name === "shell") {
    const parts = String(input.command).split(/&&|\|\||[;|&\n`]|\$\(/).map((part) => part.trim()).filter(Boolean);
    const folder = first(raw, "Cwd", "cwd");
    return [...folder === void 0 ? [] : place(folder).outside, { action: "shell", resources: [.../* @__PURE__ */ new Set([input.command, ...parts])], metadata: { command: input.command } }];
  }
  const paths = [...new Set([first(raw, ...PATHS), ...(call.locations ?? []).map((each) => each.path)].filter((each) => typeof each === "string"))];
  const action = ["edit", "delete", "move"].includes(call.kind) || name === "write" ? "edit" : call.kind === "read" ? "read" : call.kind === "search" ? "grep" : name;
  if (paths.length === 0) return [{ action, resources: ["*"], metadata: { title: call.title } }];
  const places2 = paths.map(place);
  return [...places2.flatMap((each) => each.outside), { action, resources: places2.map((each) => each.shown), metadata: { filepath: places2[0].path } }];
}
var choices = (schema) => (schema?.oneOf ?? schema?.anyOf ?? (schema?.enum ?? []).map((value) => ({ const: value }))).filter((each) => each?.const !== void 0).map((each) => ({ value: String(each.const), label: String(each.title ?? each.const), ...each.description ? { description: String(each.description) } : {} }));
function formOf(params) {
  const properties = params?.requestedSchema?.properties ?? {};
  const required = params?.requestedSchema?.required ?? [];
  return Object.entries(properties).filter(([key]) => !(key.endsWith("_other") && key.slice(0, -6) in properties)).map(([key, schema]) => {
    const base2 = { key, title: "Question", description: String(schema.title ?? schema.description ?? params.message ?? key), ...required.includes(key) ? { required: true } : {} };
    if (schema.type === "boolean") return { ...base2, type: "boolean" };
    if (schema.type === "number" || schema.type === "integer") return { ...base2, type: schema.type };
    const custom = `${key}_other` in properties;
    if (schema.type === "array") return { ...base2, type: "multiselect", options: choices(schema.items), custom };
    const options = choices(schema);
    return options.length === 0 ? { ...base2, type: "string" } : { ...base2, type: "string", options, custom };
  });
}
function answerOf(params, answer) {
  const properties = params?.requestedSchema?.properties ?? {};
  const content = {};
  for (const [key, value] of Object.entries(answer)) {
    const schema = properties[key];
    if (schema === void 0) continue;
    const known = new Set(choices(schema.type === "array" ? schema.items : schema).map((each) => each.value));
    const typed = (Array.isArray(value) ? value : [value]).filter((each) => known.size > 0 && !known.has(String(each)));
    if (typed.length > 0 && `${key}_other` in properties) content[`${key}_other`] = typed.join(", ");
    if (Array.isArray(value)) content[key] = value.filter((each) => !typed.includes(each));
    else if (typed.length === 0) content[key] = value;
  }
  return content;
}
async function blocksOf(content, read2) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  const blocks = [];
  for (const part of content ?? []) {
    if (part.type === "text" && part.text !== "") blocks.push({ type: "text", text: part.text });
    if (part.type !== "file") continue;
    const data = part.data instanceof URL ? part.data.protocol === "file:" ? (await read2(part.data)).toString("base64") : part.data.protocol === "data:" ? part.data.href.slice(part.data.href.indexOf(",") + 1) : null : typeof part.data === "string" ? part.data : Buffer.from(part.data).toString("base64");
    if (data === null) blocks.push({ type: "text", text: `Attached: ${part.data.href}` });
    else if (String(part.mediaType).startsWith("image/")) blocks.push({ type: "image", mimeType: part.mediaType, data });
    else blocks.push({ type: "resource", resource: { uri: `attachment:///${encodeURIComponent(part.filename ?? "file")}`, mimeType: part.mediaType, blob: data } });
  }
  return blocks;
}
var callID = (id) => `op_${id}`;
var ours = (part) => part.providerExecuted === true && String(part.id).startsWith("op_");
function plainHistory(messages) {
  messages.forEach((message2, index) => {
    if (message2?.role !== "assistant" || !Array.isArray(message2.content)) return;
    if (!message2.content.some(ours)) return;
    messages[index] = { ...message2, content: message2.content.map((part) => {
      if (!ours(part)) return part;
      if (part.type === "tool-call") return { type: "text", text: `[ran ${part.name}: ${JSON.stringify(part.input).slice(0, 1500)}]` };
      const value = part.result?.value ?? part.result;
      return { type: "text", text: `[result: ${(typeof value === "string" ? value : JSON.stringify(value)).slice(0, 4e3)}]` };
    }) };
  });
}

// src/mcp.ts
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
var SERVER = "opopencode";
var VERSIONS = ["2025-11-25", "2025-06-18"];
var LARGEST = 4 * 1024 * 1024;
var WAIT = {
  name: "wait_for_tool",
  reads: true,
  description: "Get the result of an opopencode tool that answered it is still running.",
  input: { type: "object", properties: { id: { type: "string", description: "The id it gave" } }, required: ["id"], additionalProperties: false },
  execute: async () => {
    throw new Error("The server answers this one itself");
  }
};
function ownCall(call) {
  const raw = call?.rawInput ?? call?.args ?? {};
  const called = call?.name ?? call?._meta?.tool_name;
  if (called === "call_mcp_tool") return raw.ServerName === SERVER && typeof raw.ToolName === "string" ? { name: raw.ToolName, input: raw.Arguments ?? {} } : null;
  const name = /^(?:mcp_)?opopencode_(\w+)$/.exec(String(called ?? ""))?.[1];
  const { toolSummary: _, ...input } = raw;
  return name === void 0 ? null : { name, input };
}
function problemWith(schema, value, at = "input") {
  const type = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  if (schema.type !== void 0 && schema.type !== type && !(schema.type === "integer" && Number.isInteger(value))) return `${at} must be ${/^[aio]/.test(schema.type) ? "an" : "a"} ${schema.type}`;
  if (schema.enum !== void 0 && !schema.enum.includes(value)) return `${at} must be one of ${schema.enum.join(", ")}`;
  if (type === "array" && schema.items) for (const [index, each] of value.entries()) {
    const problem2 = problemWith(schema.items, each, `${at}[${index}]`);
    if (problem2) return problem2;
  }
  if (type !== "object") return null;
  const properties = schema.properties ?? {};
  for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) return `${at}.${key} is missing`;
  for (const [key, each] of Object.entries(value)) {
    if (!Object.hasOwn(properties, key)) {
      if (schema.additionalProperties === false) return `${at}.${key} is not known`;
      continue;
    }
    const problem2 = problemWith(properties[key], each, `${at}.${key}`);
    if (problem2) return problem2;
  }
  return null;
}
var said = (text2, isError = false) => ({ content: [{ type: "text", text: text2 }], ...isError ? { isError } : {} });
var digest = (text2) => createHash("sha256").update(text2).digest();
var Refused = class extends Error {
  code;
  constructor(code, message2) {
    super(message2);
    this.code = code;
  }
};
var ToolServer = class _ToolServer {
  lender;
  secret = randomBytes(32).toString("base64url");
  server;
  /** Tools that are running, and finished ones whose result the agent hasn't fetched. */
  jobs = /* @__PURE__ */ new Map();
  /** The requests being answered, for the agent to cancel. */
  asked = /* @__PURE__ */ new Map();
  port = 0;
  constructor(lender) {
    this.lender = lender;
    this.server = createServer((request, response) => void this.serve(request, response).catch(() => response.destroy()));
    this.server.unref();
  }
  static async start(lender) {
    const own = new _ToolServer(lender);
    await new Promise((resolve11, reject) => {
      own.server.once("error", reject);
      own.server.listen(0, "127.0.0.1", resolve11);
    });
    own.port = own.server.address().port;
    return own;
  }
  /** How ACP's `mcpServers` names it. */
  get entry() {
    return { type: "http", name: SERVER, url: `http://127.0.0.1:${this.port}/mcp`, headers: [{ name: "Authorization", value: `Bearer ${this.secret}` }] };
  }
  offers(name) {
    return [WAIT, ...this.lender.tools()].some((tool) => tool.name === name);
  }
  /** Stops every running tool: the user pressed Stop. */
  cancel() {
    for (const job of this.jobs.values()) job.stop.abort();
    this.jobs.clear();
  }
  close() {
    this.cancel();
    this.server.close();
    this.server.closeAllConnections();
  }
  async serve(request, response) {
    const answer = (status, body, headers = {}) => {
      response.writeHead(status, { ...body === void 0 ? {} : { "content-type": "application/json" }, ...headers });
      response.end(body === void 0 ? void 0 : JSON.stringify(body));
    };
    const fail = (status, code, message3, id = null) => answer(status, { jsonrpc: "2.0", id, error: { code, message: message3 } });
    if (request.headers.host !== `127.0.0.1:${this.port}` || request.headers.origin !== void 0) return answer(403);
    if (!timingSafeEqual(digest(request.headers.authorization ?? ""), digest(`Bearer ${this.secret}`))) return answer(401, void 0, { "www-authenticate": "Bearer" });
    if (request.url !== "/mcp") return answer(404);
    if (request.method !== "POST") return answer(405, void 0, { allow: "POST" });
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > LARGEST) return answer(413, void 0, { connection: "close" });
      chunks.push(chunk);
    }
    let message2;
    try {
      message2 = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return fail(400, -32700, "That is not JSON");
    }
    if (message2 === null || typeof message2 !== "object" || Array.isArray(message2) || message2.jsonrpc !== "2.0") return fail(400, -32600, "Send one JSON-RPC message at a time");
    const version = request.headers["mcp-protocol-version"];
    if (version !== void 0 && !VERSIONS.includes(String(version))) return fail(400, -32600, `Unsupported protocol version; this server speaks ${VERSIONS.join(" and ")}`, message2.id ?? null);
    const session = String(request.headers["mcp-session-id"] ?? "");
    if (message2.id === void 0 || typeof message2.method !== "string") {
      if (message2.method === "notifications/cancelled") this.asked.get(`${session} ${JSON.stringify(message2.params?.requestId)}`)?.abort();
      return answer(202);
    }
    const key = `${session} ${JSON.stringify(message2.id)}`;
    const gone = new AbortController();
    this.asked.set(key, gone);
    response.once("close", () => gone.abort());
    try {
      const result = await this.answer(message2.method, message2.params ?? {}, gone.signal);
      answer(200, { jsonrpc: "2.0", id: message2.id, result }, message2.method === "initialize" ? { "mcp-session-id": randomUUID() } : {});
    } catch (error) {
      fail(200, error instanceof Refused ? error.code : -32603, error instanceof Error ? error.message : String(error), message2.id);
    } finally {
      if (this.asked.get(key) === gone) this.asked.delete(key);
    }
  }
  async answer(method, params, gone) {
    if (method === "initialize") return { protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: SERVER, version: "0.0.1" } };
    if (method === "ping") return {};
    if (method === "tools/list") return { tools: await Promise.all([...this.lender.tools(), WAIT].map(async (tool2) => ({ name: tool2.name, description: await tool2.describe?.(this.lender.agent?.()).catch(() => void 0) ?? tool2.description, inputSchema: tool2.input, ...tool2.reads ? { annotations: { readOnlyHint: true } } : {} }))) };
    if (method !== "tools/call") throw new Refused(-32601, `${method} is not supported`);
    const tool = [WAIT, ...this.lender.tools()].find((each) => each.name === params.name);
    if (tool === void 0) throw new Refused(-32602, `No tool is called ${params.name}`);
    const input = params.arguments ?? {};
    const problem2 = problemWith(tool.input, input);
    if (problem2 !== null) return said(problem2, true);
    if (tool !== WAIT) return this.wait(this.begin(tool, input), gone, true);
    if (!this.jobs.has(input.id)) return said(`Nothing is running with the id ${input.id}. Its result was already given, or it was stopped.`, true);
    return this.wait(input.id, gone, false);
  }
  begin(tool, input) {
    const id = randomBytes(4).toString("hex");
    const stop = new AbortController();
    const run3 = async () => {
      try {
        const call = await this.lender.context(tool);
        if (stop.signal.aborted) throw new Error("Stopped");
        return said((await tool.execute(input, { ...call, signal: stop.signal })).content);
      } catch (error) {
        return said((error instanceof Error ? error.message : String(error)) || "It failed without saying why", true);
      }
    };
    this.jobs.set(id, { stop, done: run3() });
    return id;
  }
  /**
   * The tool's result, or word that it goes on. Agents give up on a tool after a fixed time, whatever it reports meanwhile,
   * and a check, a password or the user's approval can take longer.
   */
  async wait(id, gone, first2) {
    const job = this.jobs.get(id);
    let leave = () => {
    };
    let timer;
    const left2 = new Promise((resolve11) => {
      leave = () => resolve11(null);
      timer = setTimeout(leave, this.lender.patience);
    });
    gone.addEventListener("abort", leave, { once: true });
    job.stop.signal.addEventListener("abort", leave, { once: true });
    const result = await Promise.race([job.done, left2]);
    clearTimeout(timer);
    gone.removeEventListener("abort", leave);
    job.stop.signal.removeEventListener("abort", leave);
    if (job.stop.signal.aborted) return said("Stopped", true);
    if (gone.aborted) {
      if (first2) {
        job.stop.abort();
        this.jobs.delete(id);
      }
      return said("Cancelled", true);
    }
    if (result === null) return said(`Not finished yet, and still going: it may be working, or waiting for the user. Call ${WAIT.name} with id "${id}" for its result. Don't start it again.`);
    this.jobs.delete(id);
    return result;
  }
};

// src/computers.ts
import { homedir, hostname } from "node:os";
import { join } from "node:path";

// src/run.ts
import { spawn as spawn2 } from "node:child_process";
var KEEP = 4 * 1024 * 1024;
function run(program, args, options = {}) {
  return start(program, args, options, false);
}
function runShell(command, options = {}) {
  return start(command, [], options, options.shell ?? true);
}
function start(program, args, options, shell) {
  if (options.signal?.aborted) return Promise.resolve({ code: null, stdout: "", stderr: "", timedOut: false });
  return new Promise((resolve11, reject) => {
    const child2 = spawn2(program, args, { cwd: options.cwd, env: options.env ?? process.env, shell, windowsHide: true, detached: process.platform !== "win32", stdio: "pipe" });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let stopped = false;
    let forced;
    const end = () => {
      clearTimeout(timer);
      clearTimeout(forced);
      options.signal?.removeEventListener("abort", kill);
    };
    const finish = (code) => {
      end();
      resolve11({ code: stopped ? null : code, stdout, stderr, timedOut });
    };
    const kill = () => {
      if (child2.pid === void 0 || stopped) return;
      stopped = true;
      clearTimeout(timer);
      if (process.platform === "win32") spawn2("taskkill", ["/pid", String(child2.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => child2.kill()).on("close", (code) => {
        if (code !== 0) child2.kill();
      });
      else try {
        process.kill(-child2.pid, "SIGKILL");
      } catch {
        child2.kill("SIGKILL");
      }
      forced = setTimeout(() => {
        child2.stdout.destroy();
        child2.stderr.destroy();
        finish(null);
      }, 2e3);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeout ?? 6e4);
    options.signal?.addEventListener("abort", kill, { once: true });
    child2.stdout.setEncoding("utf8").on("data", (text2) => {
      if (stdout.length < KEEP) stdout += text2;
    });
    child2.stderr.setEncoding("utf8").on("data", (text2) => {
      if (stderr.length < KEEP) stderr += text2;
    });
    child2.once("error", (error) => {
      end();
      reject(error);
    });
    child2.once("close", finish);
    child2.stdin.on("error", () => {
    });
    child2.stdin.end(options.input ?? "");
  });
}
async function must(program, args, options = {}) {
  const ran = await run(program, args, options);
  if (ran.code !== 0) throw new Error((ran.stderr || ran.stdout).trim() || `${program} exited with ${ran.code}`);
  return ran.stdout;
}

// src/computers.ts
var KEY = "computers";
var isAddress = (name) => /^[\d.]+$|:/.test(name);
async function ownName() {
  const own = process.platform === "darwin" ? (await run("scutil", ["--get", "LocalHostName"])).stdout.trim() : "";
  return own || hostname();
}
var isLoopback = (url) => /^(localhost|127\..*|\[::1\])$/.test(new URL(url).hostname);
var isTailscale = (url) => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(new URL(url).hostname);
var isPrivate = (url) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[f[cde])/.test(new URL(url).hostname);
var reachable = (urls) => urls.filter((url) => !isLoopback(url)).sort((a, b) => Number(isTailscale(b)) - Number(isTailscale(a)));
var Computers = class {
  store;
  constructor(store) {
    this.store = store;
  }
  async list() {
    return await this.store.get(KEY) ?? [];
  }
  /** The linked computers with all addresses they go by now. One that is off keeps those it had. */
  async known() {
    const found2 = /* @__PURE__ */ new Map();
    await Promise.all((await this.list()).map(async (computer) => {
      const info = await ask(computer, "GET", "/api/info", void 0, 3e3).catch(() => null);
      if (Array.isArray(info?.urls)) found2.set(computer.url, info.urls.filter((url) => typeof url === "string" && URL.canParse(url) && (isTailscale(url) || url.startsWith("https:") && !isLoopback(url) && !isPrivate(url))));
    }));
    if ((await this.list()).some((each) => found2.has(each.url) && found2.get(each.url).join() !== (each.urls ?? []).join())) {
      await this.change((all2) => all2.map((each) => found2.has(each.url) ? { ...each, urls: found2.get(each.url) } : each));
    }
    return this.list();
  }
  /** Redeems a one-time link from `opencode pair` (or Settings, Pairing) on the other computer. */
  async link(text2) {
    const match = /(https?:\/\/[^\s/]+)\/(?:auth\/connect\/|#pair=)([\w-]+)/.exec(text2.trim());
    if (match === null) throw new Error("Paste the whole link that `opencode pair` prints on the other computer");
    return this.redeem(match[1], match[2]);
  }
  /** Lets a computer linked here link back with this one's invite, so one link works both ways. */
  async invite(name, { code, urls }) {
    const open = reachable(urls);
    if (open.length === 0) throw new Error("OpenCode here only accepts connections from this computer. Run `opencode service set hostname 0.0.0.0`, then link again");
    await plugin(await this.named(name), "computers.back", { name: await ownName(), code, urls: open }, 6e4);
  }
  /** The other side of `invite`: links the computer that just linked this one. */
  async back({ name, code, urls }) {
    for (const url of reachable(urls)) {
      try {
        await this.redeem(url, code, name);
        return;
      } catch (error) {
        if (!(error instanceof Unreachable)) throw error;
      }
    }
    throw new Error(`${await ownName()} can't reach ${name} at ${reachable(urls).join(" or ")}. A firewall may be in the way`);
  }
  async redeem(url, code, called) {
    const answer = await fetch(`${url}/auth/connect/${code}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(1e4) }).catch(() => {
      throw new Unreachable(`${new URL(url).host} can't be reached. Is it on, with OpenCode running?`);
    });
    if (!answer.ok) throw new Error(answer.status === 401 ? "That link expired or was already used" : `That computer answered ${answer.status}`);
    const { token } = await answer.json();
    const name = called ?? await this.nameOf(url, token);
    await this.change((all2) => [...all2.filter((each) => each.url !== url && each.name.toLowerCase() !== name.toLowerCase()), { name, url, token }]);
    return name;
  }
  async nameOf(url, token) {
    const info = await ask({ name: "", url, token }, "GET", "/api/info");
    const told2 = String(info?.hostname ?? info?.data?.hostname ?? new URL(url).hostname);
    return isAddress(told2) ? await plugin({ name: told2, url, token }, "name").catch(() => told2) : told2.split(".")[0];
  }
  forget(name) {
    return this.change((all2) => all2.filter((each) => each.name.toLowerCase() !== name.toLowerCase()));
  }
  // One at a time, however many project folders have the plugin open, or two links at once would lose one.
  change(work) {
    const next = lock.last.catch(() => {
    }).then(async () => this.store.set(KEY, work(await this.list())));
    lock.last = next;
    return next;
  }
  /** Forgets a computer and has it forget this one. One that is off keeps its side until it is removed there too. */
  async part(name) {
    const computer = await this.named(name);
    await this.forget(name);
    await plugin(computer, "computers.forget", { name: await ownName(), told: true }, 5e3).catch(() => {
    });
  }
  async named(name) {
    const all2 = await this.list();
    const found2 = all2.find((each) => each.name.toLowerCase() === name.toLowerCase());
    if (found2 === void 0) throw new Error(all2.length === 0 ? "No computer is linked yet" : `No linked computer is called ${name}. Linked: ${all2.map((each) => each.name).join(", ")}`);
    return found2;
  }
};
var Unreachable = class extends Error {
};
var lock = globalThis.__opopencode_computers ??= { last: Promise.resolve() };
async function ask(computer, method, path, body, timeout = 2e4) {
  const answer = await fetch(`${computer.url}${path}`, {
    method,
    headers: { authorization: `Basic ${Buffer.from(`opencode:${computer.token}`).toString("base64")}`, ...body === void 0 ? {} : { "content-type": "application/json" } },
    ...body === void 0 ? {} : { body: JSON.stringify(body) },
    signal: AbortSignal.timeout(timeout)
  }).catch((error) => {
    throw new Error(error?.name === "TimeoutError" ? `${computer.name || computer.url} took too long to answer` : `${computer.name || computer.url} can't be reached. Is it on, with OpenCode running?`);
  });
  const text2 = await answer.text();
  if (!answer.ok) throw new Error(`${computer.name || computer.url} answered ${answer.status}: ${text2.slice(0, 200)}`);
  return text2 === "" ? null : JSON.parse(text2);
}
var sessionsOn = async (computer) => ((await ask(computer, "GET", "/api/session?limit=30"))?.data ?? []).map((session) => ({ id: session.id, title: session.title, directory: session.location?.directory, updated: session.time?.updated }));
function transcript(messages, max = 12e3) {
  const lines = messages.flatMap((message2) => {
    if (message2.type === "user") return [`User: ${message2.text}`];
    if (message2.type !== "assistant") return [];
    return [`Agent: ${(message2.content ?? []).map((part) => part.type === "text" ? part.text : part.type === "tool" ? `[${part.name ?? part.tool}]` : "").filter(Boolean).join("\n")}`];
  });
  return lines.join("\n\n").slice(-max);
}
async function read(computer, sessionID) {
  const page = await ask(computer, "GET", `/api/session/${encodeURIComponent(sessionID)}/message?limit=50&order=desc`);
  return transcript([...page?.data ?? []].reverse());
}
async function send(computer, sessionID, text2, wait) {
  const path = `/api/session/${encodeURIComponent(sessionID)}`;
  await ask(computer, "POST", `${path}/prompt`, { text: text2 });
  if (!wait) return "Sent. The agent there is working on it.";
  await ask(computer, "POST", `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`, void 0, 10 * 6e4);
  const messages = (await ask(computer, "GET", `${path}/message?limit=10&order=desc`))?.data ?? [];
  const reply = messages.find((message2) => message2.type === "assistant");
  return reply === void 0 ? "It finished without a reply." : transcript([reply]);
}
async function start2(computer, directory, text2) {
  const created = await ask(computer, "POST", "/api/session", { agent: "build", location: { directory } });
  await ask(computer, "POST", `/api/session/${created.data.id}/prompt`, { text: text2 });
  return created.data.id;
}
async function plugin(computer, method, input = {}, timeout, patience = 15) {
  for (let tries = 0; ; tries++) {
    try {
      const { output } = await ask(computer, "POST", `/api/rpc/opopencode/${method}`, { input }, timeout);
      if (output.error) throw new Error(output.error);
      return output.value;
    } catch (error) {
      if (String(error).includes("rpc.method_not_found")) throw new Error(`${computer.name} runs an older OPopencode. Update it below.`);
      if (!String(error).includes("rpc.unavailable")) throw error;
      if (tries === patience) throw new Error(`${computer.name} doesn't have OPopencode`);
      await new Promise((resolve11) => setTimeout(resolve11, 1e3));
    }
  }
}
var configFolder = () => process.env.OPENCODE_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");

// src/distill.ts
var ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
var BAD = /\b(error|fail(ed|ure)?|fatal|panic|exception|assert\w*|expected|received|cannot|undefined reference)\b|✗|✘|×|❯|^\s*at .+:\d+|:\d+:\d+/i;
var MAX = 12e3;
function distill(raw) {
  const lines = raw.replace(ANSI, "").replaceAll("\r\n", "\n").split("\n");
  if (lines.length <= 60) return lines.join("\n").trim().slice(-MAX);
  const keep = /* @__PURE__ */ new Set();
  lines.forEach((line, index) => {
    if (BAD.test(line)) for (let near = index - 2; near <= index + 3; near++) keep.add(near);
  });
  for (let index = lines.length - 15; index < lines.length; index++) keep.add(index);
  const shown = [];
  let skipped = 0;
  lines.forEach((line, index) => {
    if (!keep.has(index)) {
      skipped++;
      return;
    }
    if (skipped > 0) shown.push(`\u2026 ${skipped} lines left out \u2026`);
    skipped = 0;
    shown.push(line);
  });
  const text2 = shown.join("\n").trim();
  return text2.length <= MAX ? text2 : `${text2.slice(0, MAX / 2)}
\u2026 cut \u2026
${text2.slice(-MAX / 2)}`;
}

// src/limits.ts
import { homedir as homedir2, tmpdir } from "node:os";
import { resolve as resolve2 } from "node:path";
var time = (value) => {
  if (typeof value === "number") return value * 1e3;
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isNaN(parsed) ? null : parsed;
};
function aheadOf(used, resetsAt, minutes, now = Date.now()) {
  if (resetsAt === null || minutes === null) return null;
  const length = minutes * 6e4;
  const start3 = resetsAt - length;
  if (now < start3 || now >= resetsAt) return null;
  return Math.round(used - (now - start3) / length * 100);
}
var window = (label2, used, resets, minutes) => {
  if (typeof used !== "number" || !Number.isFinite(used)) return [];
  const resetsAt = time(resets);
  const percent = Math.round(Math.min(Math.max(used, 0), 100));
  return [{ label: label2, used: percent, resetsAt, minutes, ahead: aheadOf(percent, resetsAt, minutes) }];
};
function windowsOf(found2, model) {
  const all2 = found2?.windows ?? [];
  const family = /opus|sonnet|haiku|fable/i.exec(model ?? "")?.[0].toLowerCase();
  if (found2?.id === "claude" && family) return all2.filter((each) => !/^(opus|sonnet) /i.test(each.label) || each.label.toLowerCase().startsWith(family));
  if (found2?.id !== "antigravity" || !model) return all2;
  if (!all2.some((each) => each.label.includes(", "))) return all2;
  const wantsClaude = /^(?:claude|gpt)/i.test(model);
  return all2.filter((each) => {
    const cut = each.label.lastIndexOf(", ");
    const group = cut < 0 ? "" : each.label.slice(0, cut).toLowerCase();
    return wantsClaude ? group.includes("claude") || group.includes("gpt") : group.includes("gemini");
  });
}
var CLAUDE_WINDOWS = {
  five_hour: { label: "5 hours", minutes: 300 },
  seven_day: { label: "Week", minutes: 10080 },
  seven_day_opus: { label: "Opus week", minutes: 10080 },
  seven_day_sonnet: { label: "Sonnet week", minutes: 10080 }
};
var CLAUDE_ORDER = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"];
var CLAUDE_KEY = "limits.claude";
var CLAUDE_ARGS = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--no-session-persistence", "--strict-mcp-config", "--permission-mode", "dontAsk", "--setting-sources", "", "--tools", ""];
var CLAUDE_INPUT = [
  JSON.stringify({ type: "control_request", request_id: "initialize", request: { subtype: "initialize" } }),
  JSON.stringify({ type: "control_request", request_id: "usage", request: { subtype: "get_usage", skip_behaviors: true } }),
  ""
].join("\n");
var isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
function claudeRateLimitOf(native) {
  if (!isObject(native)) return void 0;
  if (native.rateLimit !== void 0) return native.rateLimit;
  const provider = native["claude-agent"];
  return isObject(provider) ? provider.rateLimit : void 0;
}
function claudeReadings(info) {
  if (!isObject(info)) return [];
  const type = typeof info.rateLimitType === "string" ? info.rateLimitType : void 0;
  const rejected = info.status === "rejected";
  const percent = (value) => typeof value === "number" && Number.isFinite(value) ? Math.min(Math.max(value * 100, 0), 100) : null;
  const top = () => rejected && type !== void 0 ? 100 : percent(info.utilization);
  const found2 = /* @__PURE__ */ new Map();
  if (isObject(info.unifiedWindows)) {
    for (const [id, value] of Object.entries(info.unifiedWindows)) {
      if (!(id in CLAUDE_WINDOWS) || !isObject(value)) continue;
      const same2 = id === type;
      const used = same2 && rejected ? 100 : percent(value.utilization) ?? (same2 ? top() : null);
      if (used === null) continue;
      found2.set(id, { id, used, resetsAt: time(value.resetsAt ?? value.resets_at) ?? (same2 ? time(info.resetsAt) : null) });
    }
  }
  if (type !== void 0 && type in CLAUDE_WINDOWS && !found2.has(type)) {
    const used = top();
    if (used !== null) found2.set(type, { id: type, used, resetsAt: time(info.resetsAt) });
  }
  return [...found2.values()];
}
function claudeUsageAnswer(response) {
  if (!isObject(response) || !isObject(response.rate_limits)) return { readings: [], available: false };
  const readings = [];
  for (const id of CLAUDE_ORDER) {
    const bucket = response.rate_limits[id];
    if (!isObject(bucket)) continue;
    const value = typeof bucket.utilization_precise === "number" && Number.isFinite(bucket.utilization_precise) ? bucket.utilization_precise : bucket.utilization;
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    readings.push({ id, used: Math.min(Math.max(value, 0), 100), resetsAt: time(bucket.resets_at) });
  }
  return { readings, available: response.rate_limits_available !== false };
}
var claudeState = () => globalThis.__opopencode_claude_limits ??= { at: 0, windows: {} };
var claudeWrite = globalThis.__opopencode_claude_write ??= { last: Promise.resolve() };
function storedClaude(value) {
  if (!isObject(value) || !isObject(value.windows)) return null;
  const windows2 = {};
  for (const [id, saved] of Object.entries(value.windows)) {
    if (!(id in CLAUDE_WINDOWS) || !isObject(saved) || typeof saved.used !== "number" || !Number.isFinite(saved.used)) continue;
    if (saved.resetsAt !== null && typeof saved.resetsAt !== "number") continue;
    windows2[id] = { used: Math.min(Math.max(saved.used, 0), 100), resetsAt: saved.resetsAt };
  }
  return { at: typeof value.at === "number" && Number.isFinite(value.at) ? value.at : 0, windows: windows2 };
}
function pruneClaude(now) {
  const state = claudeState();
  let changed = false;
  for (const [id, saved] of Object.entries(state.windows)) {
    if (saved.resetsAt !== null && saved.resetsAt <= now) {
      delete state.windows[id];
      changed = true;
    }
  }
  return changed;
}
function persistClaude() {
  const state = claudeState();
  const store = state.store;
  if (store === void 0) return Promise.resolve();
  const saved = { at: state.at, windows: Object.fromEntries(Object.entries(state.windows).map(([id, each]) => [id, { ...each }])) };
  const next = claudeWrite.last.catch(() => {
  }).then(() => store.set(CLAUDE_KEY, saved));
  claudeWrite.last = next;
  return next.then(() => {
  });
}
function claudeWindows(now = Date.now()) {
  const state = claudeState();
  return CLAUDE_ORDER.flatMap((id) => {
    const saved = state.windows[id];
    if (saved === void 0 || saved.resetsAt !== null && saved.resetsAt <= now) return [];
    const meta = CLAUDE_WINDOWS[id];
    const used = Math.round(Math.min(Math.max(saved.used, 0), 100));
    return [{ label: meta.label, used, resetsAt: saved.resetsAt, minutes: meta.minutes, ahead: aheadOf(used, saved.resetsAt, meta.minutes, now) }];
  });
}
function publishClaude(now) {
  const windows2 = claudeWindows(now);
  const entry = shared.get("claude");
  if (entry !== void 0) entry.last = windows2.length === 0 ? void 0 : { id: "claude", name: "Claude", windows: windows2 };
}
async function applyClaude(readings, now) {
  const state = claudeState();
  let changed = pruneClaude(now);
  for (const reading of readings) {
    if (!(reading.id in CLAUDE_WINDOWS)) continue;
    if (reading.resetsAt !== null && reading.resetsAt <= now) continue;
    const existing = state.windows[reading.id];
    let used = Math.min(Math.max(reading.used, 0), 100);
    if (existing !== void 0 && reading.resetsAt !== null && existing.resetsAt === reading.resetsAt && existing.used > used) used = existing.used;
    let resetsAt = reading.resetsAt;
    if (resetsAt === null && existing !== void 0 && existing.resetsAt !== null && existing.resetsAt > now) resetsAt = existing.resetsAt;
    if (existing === void 0 || existing.used !== used || existing.resetsAt !== resetsAt) {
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
async function restoreClaude(store) {
  const state = claudeState();
  state.store = store;
  if (state.loading !== void 0) return state.loading;
  state.loading = (async () => {
    let saved;
    try {
      saved = await store.get(CLAUDE_KEY);
    } catch {
      saved = void 0;
    }
    const parsed = storedClaude(saved);
    if (parsed !== null) {
      state.windows = { ...parsed.windows, ...state.windows };
      state.at = Math.max(state.at, parsed.at);
    }
    if (pruneClaude(Date.now())) await persistClaude().catch(() => {
    });
  })();
  await state.loading;
}
async function rememberClaude(info, now = Date.now()) {
  const readings = claudeReadings(info);
  if (readings.length === 0) return false;
  return applyClaude(readings, now);
}
function claudeEnv(provider) {
  if (!isObject(provider)) return void 0;
  const settings = isObject(provider.settings) ? provider.settings : {};
  const env = {};
  if (typeof settings.baseURL === "string") env.ANTHROPIC_BASE_URL = settings.baseURL;
  if (typeof settings.apiKey === "string") env.ANTHROPIC_API_KEY = settings.apiKey;
  if (typeof settings.authToken === "string") env.ANTHROPIC_AUTH_TOKEN = settings.authToken;
  const dirs = (Array.isArray(settings.configDir) ? settings.configDir : [settings.configDir]).filter((each) => typeof each === "string");
  if (dirs.length > 0) env.CLAUDE_CONFIG_DIR = resolve2(dirs[0].replace(/^~\//, `${homedir2()}/`));
  if (isObject(provider.headers)) {
    const headers = Object.entries(provider.headers).filter(([, value]) => typeof value === "string").map(([name, value]) => `${name}: ${value}`);
    if (headers.length > 0) env.ANTHROPIC_CUSTOM_HEADERS = headers.join("\n");
  }
  if (isObject(provider.body) && Object.keys(provider.body).length > 0) env.CLAUDE_CODE_EXTRA_BODY = JSON.stringify(provider.body);
  return Object.keys(env).length > 0 ? env : void 0;
}
async function claudeUsage(read2 = must, env) {
  const merged = { ...process.env, CLAUDE_CODE_ENTRYPOINT: "opencode", ...env };
  const answer = await read2(merged.OPENCODE_CLAUDE_PATH || "claude", CLAUDE_ARGS, { cwd: tmpdir(), env: merged, input: CLAUDE_INPUT, timeout: 2e4 });
  let usage;
  for (const line of answer.split("\n")) {
    if (line.trim() === "") continue;
    let message2;
    try {
      message2 = JSON.parse(line);
    } catch {
      continue;
    }
    if (message2?.type !== "control_response") continue;
    const response = message2.response;
    if (response?.request_id === "usage") {
      if (response.subtype !== "success") throw new Error(typeof response.error === "string" ? response.error : "Claude Code could not report its usage");
      usage = response.response;
    } else if (response?.request_id === "initialize" && response.subtype !== "success") {
      throw new Error(typeof response.error === "string" ? response.error : "Claude Code could not start");
    }
  }
  if (usage === void 0) throw new Error("Claude Code did not report its usage");
  return usage;
}
async function readClaude(options = {}) {
  const now = options.now ?? Date.now();
  if (pruneClaude(now)) await persistClaude().catch(() => {
  });
  let answer = null;
  try {
    answer = claudeUsageAnswer(await (options.usage ? options.usage() : claudeUsage(must, options.env)));
    if (answer.readings.length > 0) await applyClaude(answer.readings, now);
  } catch {
  }
  pruneClaude(now);
  const windows2 = claudeWindows(now);
  if (windows2.length > 0) return windows2;
  if (answer !== null && !answer.available) return [];
  throw new Error("Shows after Claude's next answer");
}
async function codex() {
  const agent = new Agent("codex", ["app-server"], { cwd: tmpdir() });
  try {
    await agent.request("initialize", { clientInfo: { name: "opopencode", version: "0.0.1" } }, 15e3);
    agent.notify("initialized", {});
    const answer = await agent.request("account/rateLimits/read", null, 15e3);
    const limits2 = answer?.rateLimits;
    return [limits2?.primary, limits2?.secondary].flatMap((each) => {
      const minutes = each?.windowDurationMins ?? null;
      return window(minutes === 300 ? "5 hours" : minutes === 10080 ? "Week" : "Limit", each?.usedPercent, each?.resetsAt, minutes);
    });
  } finally {
    agent.stop();
  }
}
async function antigravity() {
  const env = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
  if ((await run("agy", ["login", "--status"], { cwd: tmpdir(), env, timeout: 15e3 })).code !== 0) throw new Error("Not signed in to Antigravity");
  const groups = JSON.parse(await must("agy", ["-p", "/usage", "--output-format", "json"], { cwd: tmpdir(), env, timeout: 15e3 }))?.command?.data?.groups;
  if (!Array.isArray(groups)) throw new Error("Antigravity did not report its usage");
  return groups.flatMap((group) => (group.buckets ?? []).flatMap((bucket) => window(
    `${group.name}, ${bucket.window === "5h" ? "5 hours" : "week"}`,
    typeof bucket.remaining_fraction === "number" ? (1 - bucket.remaining_fraction) * 100 : void 0,
    bucket.reset_time,
    bucket.window === "5h" ? 300 : 10080
  )));
}
async function vibe() {
  const agent = new Agent("vibe-acp", [], { cwd: tmpdir(), env: { VIBE_ENABLE_UPDATE_CHECKS: "false" } });
  try {
    await agent.request("initialize", initialize, 15e3);
    const { sessionId } = await agent.request("session/new", { cwd: tmpdir(), mcpServers: [] }, 15e3);
    const account = await agent.request("_account/read", { sessionId }, 15e3);
    await agent.request("session/delete", { sessionId }, 5e3).catch(() => {
    });
    const week = account?.budget?.windows?.find((each) => each.name === "week");
    return [
      ...window("Week", week?.usagePercentage, week?.resetsAt, 10080),
      ...window("Month", account?.budget?.usagePercentage, account?.budget?.resetAt, 43200)
    ];
  } finally {
    agent.stop();
  }
}
function monthBefore(resetsAt) {
  const start3 = new Date(resetsAt);
  const day = start3.getUTCDate();
  start3.setUTCMonth(start3.getUTCMonth() - 1);
  if (start3.getUTCDate() !== day) start3.setUTCDate(0);
  return (resetsAt - start3.getTime()) / 6e4;
}
async function readGo(connections, request = fetch) {
  let refused = false;
  for (const id of ["opencode-go", "opencode"]) {
    const connection = await connections.active(id);
    const credential = connection && await connections.resolve(connection);
    const token = credential?.type === "oauth" ? credential.access : credential?.type === "key" ? credential.key : void 0;
    if (!token) continue;
    const { server, orgID } = credential.metadata ?? {};
    const origin = typeof server === "string" ? new URL(server).origin.replace("https://console.opencode.ai", "https://opencode.ai") : "https://opencode.ai";
    const answer = await request(`${origin}/zen/go/v1/usage`, {
      headers: { accept: "application/json", authorization: `Bearer ${token}`, ...typeof orgID === "string" ? { "x-opencode-org-id": orgID } : {} },
      redirect: "error",
      signal: AbortSignal.timeout(15e3)
    }).catch(() => {
      throw new Error("Could not reach OpenCode");
    });
    if (answer.status === 403) continue;
    if (answer.status === 401) {
      refused = true;
      continue;
    }
    if (!answer.ok) throw new Error(`OpenCode answered ${answer.status}`);
    const usage = (await answer.json())?.usage;
    const meter = (label2, found2, minutes) => window(label2, found2?.status === "rate-limited" ? 100 : found2?.percent, found2?.resetsAt, minutes);
    const monthEnd = time(usage?.monthly?.resetsAt);
    return [
      ...meter("5 hours", usage?.rolling, 300),
      ...meter("Week", usage?.weekly, 10080),
      ...meter("Month", usage?.monthly, monthEnd === null ? null : monthBefore(monthEnd))
    ];
  }
  if (refused) throw new Error("OpenCode answered 401");
  return [];
}
var READERS = [
  ["claude", "Claude", (_refresh, env) => readClaude({ env })],
  ["codex", "OpenAI", codex],
  ["antigravity", "Antigravity", antigravity],
  ["vibe", "Mistral Vibe", vibe]
];
var FRESH = 5 * 6e4;
var shared = globalThis.__opopencode_limits2 ??= /* @__PURE__ */ new Map();
function limits(providerIDs, refresh = false, readers = READERS, env) {
  const plans = new Set(providerIDs.map((id) => PROVIDERS[id]));
  return Promise.all(readers.filter(([id]) => plans.has(id)).map(([id, name, read2]) => {
    const known = shared.get(id);
    const resetPassed = id === "claude" && (known?.last?.windows.some((window2) => window2.resetsAt !== null && window2.resetsAt <= Date.now()) ?? false);
    if (known !== void 0 && (known.pending || !refresh && !resetPassed && Date.now() - known.at < FRESH)) return known.value.then((kept) => ({ ...kept, name }));
    const value = read2(refresh, env).then(
      (windows2) => entry.last = windows2.length === 0 ? { id, name, windows: windows2, error: "No plan limits on this account" } : { id, name, windows: windows2 },
      (error) => {
        const failed = { id, name, windows: [], error: error instanceof Error ? error.message : String(error) };
        const kept = entry.last?.windows.filter((window2) => window2.resetsAt !== null && window2.resetsAt > Date.now()) ?? [];
        entry.last = kept.length > 0 ? { id, name, windows: kept } : failed;
        return failed;
      }
    ).finally(() => {
      entry.pending = false;
    });
    const entry = { at: Date.now(), value, pending: true, ...known?.last ? { last: known.last } : {} };
    shared.set(id, entry);
    return value;
  }));
}
var knownLimits = () => [...shared.values()].flatMap((each) => each.last ?? []);
var PROVIDERS = { "claude-agent": "claude", openai: "codex", "google-antigravity": "antigravity", "mistral-vibe": "vibe", "opencode-go": "go" };
function limitsOf(providerID, all2 = knownLimits()) {
  const found2 = all2.find((each) => each.id === PROVIDERS[providerID]);
  if (found2 === void 0) return void 0;
  const now = Date.now();
  const windows2 = found2.windows.filter((window2) => window2.resetsAt === null || window2.resetsAt > now);
  return windows2.length === found2.windows.length ? found2 : { ...found2, windows: windows2 };
}
var inWords = (window2, now = Date.now()) => {
  const left2 = window2.resetsAt === null ? "" : `, resets in ${duration(window2.resetsAt - now)}`;
  const pace = window2.ahead === null || Math.abs(window2.ahead) <= 5 ? "" : window2.ahead > 0 ? `, ${window2.ahead} points ahead of pace` : `, ${-window2.ahead} points under pace`;
  return `${window2.label}: ${window2.used}% used${pace}${left2}`;
};
function clock(at, now = Date.now()) {
  const date = new Date(at);
  const time2 = date.toLocaleTimeString(void 0, { hour: "numeric", minute: "2-digit" });
  if (date.toDateString() === new Date(now).toDateString()) return time2;
  return `${date.toLocaleDateString(void 0, at - now > 6 * 864e5 ? { month: "short", day: "numeric" } : { weekday: "short" })} ${time2}`;
}
function duration(ms) {
  const minutes = Math.max(Math.floor(ms / 6e4), 1);
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 2880) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${Math.floor(minutes / 1440)}d ${Math.floor(minutes % 1440 / 60)}h`;
}
var LIMIT = /usage limit|subscription limit reached|quota (reached|exhausted|exceeded)|hit your .*limit|rate_limit_error|out of vibe allowance/i;
var isLimitError = (message2) => LIMIT.test(message2);
function resetOf(found2, now = Date.now(), model) {
  const full = windowsOf(found2, model).filter((window2) => window2.used >= 99 && window2.resetsAt !== null && window2.resetsAt > now);
  return full.length === 0 ? null : Math.max(...full.map((window2) => window2.resetsAt));
}

// src/tools.ts
var object = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
var text = (description) => ({ type: "string", description });
var waiting = globalThis.__opopencode_secrets ??= /* @__PURE__ */ new Map();
var assert = (ctx, call, action, resources, metadata = {}) => ctx.permission.assert({ sessionID: call.sessionID, agent: call.agent, action, resources, metadata: { opopencode: true, ...metadata, ...call.metadata }, source: { type: "tool", messageID: call.messageID, id: call.id } });
var GROUPS = {
  computers: "The user's other linked computers: their sessions, and moving this one there.",
  limits: "How much of the user's plans is used, and when each limit resets.",
  session: "This session and others on this computer: close or reopen one, or switch its model.",
  lsp: "The project's language servers: where a name is defined and used, its type, and a file's outline. More exact than a text search."
};
function baseTools(ctx, computers, limits2, held2 = async () => null) {
  const cwd = ctx.location.directory;
  const shell = async (command, sessionID, options = {}) => {
    const lock5 = await held2(sessionID);
    return runShell(command, { ...options, cwd, ...lock5 ? { shell: lock5.shell, env: { ...options.env ?? process.env, ...lock5.env } } : {} });
  };
  return [
    {
      name: "run_with_secret",
      description: "Run a command that needs a password or key. The user types it in a private box and you never see it. Refer to it in the command as the environment variable SECRET_INPUT ($SECRET_INPUT in bash, %SECRET_INPUT% in cmd).",
      input: object({ command: text("The command, using SECRET_INPUT"), reason: text("What the secret is and why it is needed, in one short line") }),
      async execute(input, call) {
        await assert(ctx, call, "shell", [input.command], { command: input.command });
        if (call.signal?.aborted) return { content: "Stopped. The command did not run." };
        const secret = await new Promise((resolve11) => {
          const done = (value) => {
            clearTimeout(timer);
            waiting.delete(call.id);
            resolve11(value);
          };
          const timer = setTimeout(() => done(null), 5 * 6e4);
          call.signal?.addEventListener("abort", () => done(null), { once: true });
          waiting.set(call.id, { id: call.id, sessionID: call.sessionID, title: input.reason, command: input.command, answer: done });
          for (const announce of announcers) announce({ id: call.id, sessionID: call.sessionID, title: input.reason, command: input.command });
        });
        if (!secret) return { content: "The user didn't enter it. The command did not run." };
        const ran = await shell(input.command, call.sessionID, { env: { ...process.env, SECRET_INPUT: secret }, timeout: 3e5, signal: call.signal });
        return { content: `Exit code ${ran.code}
${distill([ran.stdout, ran.stderr].join("\n").replaceAll(secret, "[hidden]"))}` };
      }
    },
    {
      name: "ask_user_async",
      description: "Ask the user a question and keep working. Their answer arrives later as a message. Use the question tool instead when you can't go on without the answer.",
      input: object({ question: text("The question"), options: { type: "array", items: object({ label: text("Short choice"), description: text("What it means") }, ["label"]) } }),
      async execute(input, call) {
        const form = await ctx.session.form.create({
          sessionID: call.sessionID,
          title: "Question",
          metadata: { opopencodeAsync: true, question: input.question },
          fields: [{ key: "answer", type: "string", title: "Question", description: input.question, options: input.options.map((each) => ({ value: each.label, label: each.label, ...each.description ? { description: each.description } : {} })), custom: true }]
        });
        asked.set(form.id ?? form.data?.id, { question: input.question, ctx });
        return { content: "Asked. Go on with other work; the answer will arrive as a message." };
      }
    },
    {
      name: "limits_used",
      group: "limits",
      description: "How much of each of the user's plans is used, whether spending is ahead of pace, and when each limit resets.",
      input: object({}),
      async execute() {
        return { content: (await limits2()).map((each) => `${each.name}: ${each.error ?? each.windows.map((window2) => inWords(window2)).join("; ")}`).join("\n") };
      }
    },
    {
      name: "computers_list",
      group: "computers",
      description: "The user's other linked computers, and their recent sessions. Without `computer`, lists the computers.",
      input: object({ computer: text("A linked computer's name") }, []),
      async execute(input) {
        if (!input.computer) return { content: (await computers.list()).map((each) => each.name).join("\n") || "No computer is linked. The user can link one in Settings, Servers." };
        return { content: (await sessionsOn(await computers.named(input.computer))).map((each) => `${each.id}  ${each.title}  (${each.directory})`).join("\n") || "No sessions there." };
      }
    },
    {
      name: "computers_read",
      group: "computers",
      description: "Read a session on another linked computer.",
      input: object({ computer: text("The computer's name"), session: text("The session id, from the list of computers") }),
      async execute(input) {
        return { content: await read(await computers.named(input.computer), input.session) };
      }
    },
    {
      name: "computers_send",
      group: "computers",
      description: "Send a message to a session on another linked computer, or start one there. Only when the user asked for it.",
      input: object({ computer: text("The computer's name"), message: text("What to tell the agent there"), session: text("An existing session's id"), directory: text("For a new session: the folder on that computer"), wait: { type: "boolean", description: "Wait for its reply, up to 10 minutes" } }, ["computer", "message"]),
      async execute(input, call) {
        const computer = await computers.named(input.computer);
        await assert(ctx, call, "opopencode_computer", [computer.name], { message: input.message });
        if (input.session) return { content: await send(computer, input.session, input.message, input.wait === true) };
        if (!input.directory) throw new Error("Give a session id, or a directory to start a new session in");
        return { content: `Started session ${await start2(computer, input.directory, input.message)}` };
      }
    }
  ];
}
var addTools = (ctx, tools) => ctx.tool.transform((editor) => {
  for (const name of new Set(tools.flatMap((tool) => tool.group ?? []))) editor.namespace({ name, description: GROUPS[name] });
  for (const { group, ...tool } of tools) editor.add(group === void 0 ? { ...tool, options: { codemode: false } } : { ...tool, name: tool.name.slice(group.length + 1), options: { namespace: group, codemode: true } });
});
var asked = globalThis.__opopencode_asked ??= /* @__PURE__ */ new Map();
var announcers = globalThis.__opopencode_announce ??= /* @__PURE__ */ new Set();

// src/toolless.ts
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir as homedir3 } from "node:os";
import { join as join2 } from "node:path";
import { randomUUID as randomUUID2 } from "node:crypto";
var windows = process.platform === "win32";
var DENIED = JSON.stringify({ decision: "deny", reason: "Tools are off while writing a summary." });
async function publish(path, body) {
  if (await readFile(path, "utf8").catch(() => null) === body) return;
  const staged = `${path}.${randomUUID2()}.tmp`;
  await writeFile(staged, body);
  if (!windows) await chmod(staged, 493);
  await rename(staged, path);
}
async function toolless(root = join2(homedir3(), ".local", "share", "opopencode")) {
  const folder = join2(root, "antigravity-no-tools");
  const config = join2(folder, "config");
  await mkdir(config, { recursive: true });
  const script = join2(config, windows ? "deny.cmd" : "deny.sh");
  await publish(script, windows ? `@echo off\r
echo ${DENIED}\r
` : `#!/bin/sh
echo '${DENIED}'
`);
  await publish(join2(config, "hooks.json"), JSON.stringify({ "opopencode": { PreToolUse: [{ matcher: "*", hooks: [{ command: `"${script}"`, timeout: 10 }] }] } }));
  return folder;
}

// src/write-block.ts
import { execFileSync as execFileSync3 } from "node:child_process";
import { chmodSync, existsSync as existsSync3, lstatSync as lstatSync2, mkdirSync as mkdirSync2, readdirSync as readdirSync2, readFileSync as readFileSync2, readlinkSync, realpathSync, renameSync, rmSync as rmSync3, writeFileSync as writeFileSync2 } from "node:fs";
import { homedir as homedir6, tmpdir as tmpdir3 } from "node:os";
import { basename as basename2, dirname as dirname3, isAbsolute as isAbsolute2, join as join5, resolve as resolve5, sep } from "node:path";

// src/write-block-mac.ts
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir as homedir4, tmpdir as tmpdir2 } from "node:os";
import { basename, dirname, join as join3, resolve as resolve3 } from "node:path";
var SANDBOX = "/usr/bin/sandbox-exec";
var CACHES = [
  ".npm",
  ".bun/install",
  ".cargo/registry",
  ".cargo/git",
  ".gradle/caches",
  ".m2/repository",
  ".cache/gh",
  ".cache/node",
  ".cache/pip",
  ".cache/pnpm",
  ".cache/uv",
  ".cache/vite-plus",
  ".local/share/pnpm/store",
  ".local/share/uv",
  ".local/state/gh",
  ".local/state/pnpm",
  "Library/pnpm/store",
  "Library/Caches/bun",
  "Library/Caches/electron",
  "Library/Caches/electron-builder",
  "Library/Caches/go-build",
  "Library/Caches/ms-playwright",
  "Library/Caches/node-gyp",
  "Library/Caches/pip",
  "Library/Caches/pnpm",
  "Library/Caches/Yarn",
  "go/pkg"
];
var LAUNCHER = `#!/bin/sh
real=$OPOPENCODE_SHELL
spec=$OPOPENCODE_SPEC
sessions='__SESSIONS__'
[ -z "$spec" ] && [ -n "$OPENCODE_SESSION_ID" ] && spec=$sessions/$OPENCODE_SESSION_ID
unset OPOPENCODE_SPEC OPOPENCODE_SHELL OPOPENCODE_SESSIONS
[ -z "$spec" ] && exec "$real" "$@"
case "$spec" in "$sessions"/*) ;; *) echo "OPopencode couldn't tell whether this command may write outside the project, so it did not run." >&2; exit 126;; esac
[ -f "$spec" ] || { echo "OPopencode couldn't tell whether this command may write outside the project, so it did not run." >&2; exit 126; }
read -r first < "$spec"
[ "$first" = open ] && exec "$real" "$@"
unset OPENCODE_SERVER_PASSWORD OPENCODE_PASSWORD
[ -f "$spec.env" ] && . "$spec.env"
exec ${SANDBOX} -f "$spec" "$real" "$@"
`;
var RUNNERS = ["/(docker|podman|containerd|buildkitd)[^/]*[.]sock$", "/com[.]docker[.]docker/", "/tmux-[0-9]+/", "/([.]screen|uscreens)/", "/zellij-[0-9]+/"];
var quoted = (path) => `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
var lexical = (path) => dirname(resolve3(path)) === resolve3(path) ? resolve3(path) : join3(real(dirname(resolve3(path))), basename(path));
var subpaths = (paths) => [...new Set(paths.map((path) => `(subpath ${quoted(path)})`))];
var rule = (what, filters) => filters.length === 0 ? [] : [`(${what} ${filters.join(" ")})`];
function userCache() {
  try {
    return [execFileSync("/usr/bin/getconf", ["DARWIN_USER_CACHE_DIR"], { encoding: "utf8", timeout: 5e3 }).trim()].filter(Boolean);
  } catch {
    return [];
  }
}
function rules({ project, worktrees, repository, gitDir, scratch, state, kept, secret }, home2 = homedir4()) {
  const keychains = state.length === 0 ? [] : [join3(home2, "Library", "Keychains", "login.keychain-db"), join3(home2, "Library", "Keychains", ".fl")].map((path) => `(prefix ${quoted(path)})`);
  const open = [project, ...worktrees, ...repository ? [repository] : [], scratch, ...state, ...CACHES.map((path) => join3(home2, path)), ...userCache()].map(real);
  const pinned = /* @__PURE__ */ new Set([...open, ...gitDir ? [gitDir] : []]);
  for (const path of [...kept, ...secret]) {
    for (let at = dirname(lexical(path)); dirname(at) !== at; at = dirname(at)) if (open.some((root) => within(at, root))) pinned.add(at);
  }
  const both = (paths) => subpaths(paths.flatMap((path) => [lexical(path), real(path)]));
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    ...rule("allow file-write*", ['(subpath "/dev")', ...subpaths(open), ...keychains]),
    ...rule("deny file-write*", both(kept)),
    ...rule("deny file-write-unlink", [...pinned].map((path) => `(literal ${quoted(path)})`)),
    ...rule("deny file-read* file-write*", both(secret)),
    // Another program could write for it: an app it opens or scripts, or a job it leaves with the system.
    ...RUNNERS.map((name) => `(deny network-outbound (remote unix-socket (path-regex #"${name}")))`),
    "(deny lsopen)",
    "(deny appleevent-send)",
    "(deny job-creation)"
  ].join("\n");
}
function unavailable() {
  if (!existsSync(SANDBOX)) return "sandbox-exec is missing";
  const folder = mkdtempSync(join3(tmpdir2(), "opopencode-probe-"));
  try {
    execFileSync(SANDBOX, ["-p", `(version 1)(allow default)(deny file-write*)`, "/bin/sh", "-c", `! echo x > '${join3(folder, "x")}'`], { stdio: "ignore", timeout: 1e4 });
    return existsSync(join3(folder, "x")) ? "macOS did not hold a test write" : null;
  } catch {
    return "macOS did not run the test sandbox";
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

// src/write-block-windows.ts
import { execFileSync as execFileSync2 } from "node:child_process";
import { createHash as createHash2 } from "node:crypto";
import { closeSync, constants, existsSync as existsSync2, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync as rmSync2, writeFileSync } from "node:fs";
import { homedir as homedir5, release } from "node:os";
import { dirname as dirname2, join as join4, resolve as resolve4 } from "node:path";
function wxcExec() {
  const named = process.env.OPOPENCODE_WXC;
  if (named) return existsSync2(named) ? named : null;
  const installed = join4(dirname2(base), "mxc", "node_modules", "@microsoft", "mxc-sdk", "bin", process.arch === "arm64" ? "arm64" : "x64", "wxc-exec.exe");
  if (existsSync2(installed)) return installed;
  return (process.env.PATH ?? "").split(";").map((folder) => join4(folder, "wxc-exec.exe")).find((path) => existsSync2(path)) ?? null;
}
function shellProblem(directory) {
  const named = [directory, join4(directory, ".opencode"), configFolder()].flatMap((folder) => ["opencode.jsonc", "opencode.json"].map((name) => {
    try {
      return /^\s*(?:\{\s*)?"shell"\s*:\s*"([^"]+)"/m.exec(readFileSync(join4(folder, name), "utf8"))?.[1];
    } catch {
      return void 0;
    }
  })).find(Boolean) ?? process.env.SHELL ?? "";
  return /(?:^|[\\/])(?:ba)?sh(?:\.exe)?$/i.test(named) ? "Git Bash can't run with this on. It needs PowerShell as OpenCode's shell" : null;
}
var compiler = () => join4(process.env.SystemRoot || "C:\\Windows", "Microsoft.NET", process.arch === "arm64" ? "FrameworkArm64" : "Framework64", "v4.0.30319", "csc.exe");
function unavailable2() {
  if (Number(release().split(".")[2]) < 26100) return "Needs Windows 11 24H2 or newer";
  const exe = wxcExec();
  if (exe === null) return "Needs Microsoft's MXC, which isn't installed";
  if (!existsSync2(compiler())) return "Needs the .NET Framework compiler that comes with Windows";
  try {
    const found2 = JSON.parse(execFileSync2(exe, ["--probe"], { encoding: "utf8", timeout: 2e4, windowsHide: true }));
    return found2.tier === "base-container" && found2.probes?.baseContainerSupportsDenyPaths === true && found2.probes.baseContainerSupportsIngressHostLoopbackAllow === true ? null : "This Windows can't enforce it";
  } catch {
    return "MXC could not check this computer";
  }
}
var drives = null;
function fixed() {
  drives ??= execFileSync2("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[IO.DriveInfo]::GetDrives() | Where-Object IsReady | ForEach-Object { $_.Name + '|' + $_.DriveType + '|' + $_.DriveFormat }"], { encoding: "utf8", timeout: 2e4, windowsHide: true }).split(/\r?\n/).flatMap((line) => {
    const [root, type, format] = line.split("|");
    return root && type && format ? [{ root, type, format }] : [];
  });
  return drives.filter((drive) => drive.type === "Fixed" && (drive.format === "NTFS" || drive.format === "ReFS")).map((drive) => drive.root);
}
var unholdable = (path) => !path.startsWith("\\\\") && fixed().some((root) => within(path, root)) ? null : "The project is not on a local NTFS drive";
var isLink = (path) => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};
var held = /* @__PURE__ */ new Map();
var EXCLUSIVE = 268435456;
function pin(folder) {
  if (held.has(folder)) return;
  for (const name of readdirSync(folder)) if (name.startsWith(".opopencode-hold-")) try {
    rmSync2(join4(folder, name), { force: true });
  } catch {
  }
  const path = join4(folder, `.opopencode-hold-${process.pid}`);
  held.set(folder, [openSync(path, constants.O_CREAT | constants.O_RDWR | EXCLUSIVE, 384), path]);
}
function unpin(only) {
  for (const [folder, [file, path]] of held) {
    if (only !== void 0 && folder.toLowerCase() !== only.toLowerCase()) continue;
    try {
      closeSync(file);
      rmSync2(path, { force: true });
    } catch {
    }
    held.delete(folder);
  }
}
function spec(rules2, home2 = homedir5()) {
  const exe = wxcExec();
  const local = process.env.LOCALAPPDATA || join4(home2, "AppData", "Local");
  const env = { TEMP: rules2.scratch, TMP: rules2.scratch, TMPDIR: rules2.scratch };
  const caches = CACHES.filter((path) => !path.startsWith("Library/")).map((path) => join4(home2, path));
  for (const [name, path] of [["npm_config_cache", "npm-cache"], ["PIP_CACHE_DIR", "pip\\Cache"], ["UV_CACHE_DIR", "uv\\cache"], ["GOCACHE", "go-build"], ["YARN_CACHE_FOLDER", "Yarn\\Cache"], ["PLAYWRIGHT_BROWSERS_PATH", "ms-playwright"], ["npm_config_store_dir", "pnpm\\store"], ["pnpm_config_store_dir", "pnpm\\store"]]) {
    if (process.env[name] === void 0) env[name] = join4(local, path);
    if (process.env[name] ?? env[name]) caches.push(process.env[name] || env[name]);
  }
  caches.push(join4(rules2.project.slice(0, 3), ".pnpm-store"));
  for (const path of caches) if (!existsSync2(path) && existsSync2(dirname2(path)) && unholdable(real(path)) === null) mkdirSync(path, { recursive: true });
  for (const path of Object.values(env)) if (unholdable(real(path)) === null) mkdirSync(path, { recursive: true });
  const needed = [rules2.project, ...rules2.worktrees.filter((path) => unholdable(path) === null), ...rules2.repository ? [rules2.repository] : [], rules2.scratch, ...rules2.state];
  const wanted2 = [...needed, ...caches.filter((path) => existsSync2(path) && unholdable(real(path)) === null)];
  const planted = (path) => {
    for (let at = resolve4(path); dirname2(at) !== at; at = dirname2(at)) if (isLink(at) && wanted2.some((folder) => within(real(dirname2(at)), real(folder)))) return at;
    return null;
  };
  for (const path of needed) {
    const link = planted(path);
    if (link !== null) throw new Error(`Writes can't be kept in this project while \u201C${link}\u201D is a link a command could have put there`);
  }
  const writable = [...new Set(wanted2.filter((path) => planted(path) === null).map((path) => real(path)))];
  const protect = (paths) => [...new Set(paths.flatMap((path) => {
    const link = planted(path);
    if (link !== null) throw new Error(`Writes can't be kept in this project while \u201C${link}\u201D is a link`);
    const at = real(path);
    if (unholdable(at) !== null) return [];
    mkdirSync(dirname2(at), { recursive: true });
    return [at];
  }))];
  const [kept, secret] = [protect(rules2.kept), protect(rules2.secret)];
  for (const path of [...kept, ...secret]) if (writable.some((root) => dirname2(path).toLowerCase() !== root.toLowerCase() && within(dirname2(path), root))) pin(dirname2(path));
  const policy = {
    version: "1.0.0",
    containment: "processcontainer",
    process: { commandLine: "@COMMAND@", cwd: "@CWD@", env: "@ENV@" },
    filesystem: { readonlyPaths: [.../* @__PURE__ */ new Set(["C:\\", ...fixed(), ...kept])], readwritePaths: writable, deniedPaths: secret },
    // The block is about writes.
    network: { egress: { default: "allow" }, ingress: { default: "allow", hostLoopback: "allow" } },
    ui: { disable: false, clipboard: "none", injection: false }
  };
  return [`@wxc=${exe}`, ...Object.entries(env).map(([name, value]) => `${name}=${value}`), "", JSON.stringify(policy)].join("\n");
}
var LAUNCHER2 = String.raw`
using System; using System.Collections; using System.Collections.Generic; using System.Diagnostics; using System.IO; using System.Runtime.InteropServices; using System.Text;
static class Launcher {
  [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] info, int length);
  [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  // If this program is killed, Windows closes the job and ends all it started. On a normal end the limit is lifted
  // first, so what a command left running stays, as without the launcher.
  static void KillWithMe(IntPtr job, bool kill) {
    var info = new byte[IntPtr.Size == 8 ? 144 : 112];
    if (kill) info[17] = 0x20;
    SetInformationJobObject(job, 9, info, info.Length);
  }
  static string Env(string name) { var value = Environment.GetEnvironmentVariable(name); return string.IsNullOrEmpty(value) ? null : value; }
  static string Json(string text) {
    var all = new StringBuilder("\"");
    foreach (var c in text) { if (c == '"' || c == '\\') all.Append('\\').Append(c); else if (c < ' ') all.AppendFormat("\\u{0:x4}", (int)c); else all.Append(c); }
    return all.Append('"').ToString();
  }
  static int Run(string program, string arguments) {
    var start = new ProcessStartInfo(program, arguments) { UseShellExecute = false };
    using (var child = Process.Start(start)) { child.WaitForExit(); return child.ExitCode; }
  }
  static int Main() {
    var job = CreateJobObject(IntPtr.Zero, null);
    KillWithMe(job, true); AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle);
    try { return Start(); } finally { KillWithMe(job, false); }
  }
  static int Start() {
    var real = Env("OPOPENCODE_SHELL"); var spec = Env("OPOPENCODE_SPEC");
    // "__SESSIONS__" is replaced with the sessions folder when this launcher is built. A spec anywhere else —
    // including one a held command wrote in the project — is not trusted and runs nothing. OpenCode names the session
    // of every agent's command, so one without is the user's own ("!" in the message box) and runs as it is.
    var sessions = "__SESSIONS__";
    if (spec == null && Env("OPENCODE_SESSION_ID") != null) spec = Path.Combine(sessions, Env("OPENCODE_SESSION_ID"));
    foreach (var name in new[] { "OPOPENCODE_SHELL", "OPOPENCODE_SPEC", "OPOPENCODE_SESSIONS" }) Environment.SetEnvironmentVariable(name, null);
    // The arguments exactly as they came: cmd.exe and other shells have quoting rules of their own.
    var line = Environment.CommandLine;
    var end = line.StartsWith("\"") ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
    var tail = end <= 0 || end >= line.Length ? "" : line.Substring(end).TrimStart();
    if (real != null && spec == null) return Run(real, tail);
    if (real == null || !string.Equals(Path.GetDirectoryName(Path.GetFullPath(spec)), Path.GetFullPath(sessions), StringComparison.OrdinalIgnoreCase)) { Console.Error.WriteLine("OPopencode couldn't tell whether this command may write outside the project, so it did not run."); return 126; }
    if (!File.Exists(spec)) { Console.Error.WriteLine("OPopencode couldn't tell whether this command may write outside the project, so it did not run."); return 126; }
    var lines = File.ReadAllText(spec).Split('\n');
    if (lines[0] == "open") return Run(real, tail);
    // MSYS needs named objects the container doesn't give it, and fails with a wall of text.
    var shell = Path.GetFileName(real).ToLowerInvariant();
    if (shell == "bash.exe" || shell == "sh.exe") { Console.Error.WriteLine("Git Bash can't run while writes are kept in the project. Set OpenCode's shell to PowerShell, or turn off Only write in this project."); return 126; }
    var env = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    foreach (DictionaryEntry each in Environment.GetEnvironmentVariables()) env[(string)each.Key] = (string)each.Value;
    env.Remove("OPENCODE_SERVER_PASSWORD"); env.Remove("OPENCODE_PASSWORD");
    var at = 1;
    for (; lines[at] != ""; at++) { var cut = lines[at].IndexOf('='); env[lines[at].Substring(0, cut)] = lines[at].Substring(cut + 1); }
    var all = new List<string>();
    foreach (var each in env) if (each.Key.Length > 0 && each.Key.IndexOf('=') < 0) all.Add(Json(each.Key + "=" + each.Value));
    var policy = lines[at + 1]
      .Replace("\"@ENV@\"", "[" + string.Join(",", all.ToArray()) + "]")
      .Replace("\"@CWD@\"", Json(Environment.CurrentDirectory))
      .Replace("\"@COMMAND@\"", Json("\"" + real + "\" " + tail));
    var folder = Path.Combine(Path.GetDirectoryName(Path.GetDirectoryName(spec)), "run");
    Directory.CreateDirectory(folder);
    var config = Path.Combine(folder, Guid.NewGuid().ToString("N") + ".json");
    File.WriteAllText(config, policy, new UTF8Encoding(false));
    try { return Run(lines[0].Substring(5), "--config \"" + config + "\""); }
    finally { try { File.Delete(config); } catch {} }
  }
}
`;
function launcher(folder, name) {
  const text2 = LAUNCHER2.replaceAll("__SESSIONS__", join4(base, "sessions").replaceAll("\\", "\\\\").replaceAll('"', '\\"'));
  const own = join4(folder, createHash2("sha256").update(text2).digest("hex").slice(0, 12));
  const path = join4(own, name);
  if (existsSync2(path)) return path;
  mkdirSync(own, { recursive: true });
  rmSync2(join4(base, "run"), { recursive: true, force: true });
  const source = join4(own, "launcher.cs");
  writeFileSync(source, text2);
  execFileSync2(compiler(), ["/nologo", "/optimize", `/out:${path}`, source], { windowsHide: true, timeout: 6e4, stdio: "ignore" });
  return path;
}

// src/write-block.ts
var home = homedir6();
var base = join5(process.env.XDG_DATA_HOME || join5(home, ".local", "share"), "opopencode", "block");
var sessions = join5(base, "sessions");
function real(path, depth = 0) {
  const full = resolve5(path);
  try {
    return realpathSync.native(full);
  } catch {
    try {
      if (depth < 20 && lstatSync2(full).isSymbolicLink()) return real(resolve5(dirname3(full), readlinkSync(full)), depth + 1);
    } catch {
    }
    const parent = dirname3(full);
    return parent === full ? full : join5(real(parent, depth), basename2(full));
  }
}
var folded = (path) => {
  const whole = path.endsWith(sep) ? path : path + sep;
  return process.platform === "linux" ? whole : whole.toLowerCase();
};
var within = (path, folder) => folded(path).startsWith(folded(folder));
function belongs(project, { repository, gitDir }) {
  const own = join5(project, ".git");
  if (within(repository, project) || lstatSync2(own, { throwIfNoEntry: false }) === void 0) return true;
  if (within(gitDir, project)) return false;
  const named = (file, pattern) => {
    try {
      return pattern.exec(readFileSync2(join5(gitDir, file), "utf8"))?.[1]?.trim();
    } catch {
      return void 0;
    }
  };
  const back = named("gitdir", /^(.+)$/m), tree = named("config", /^\s*worktree\s*=\s*"?([^"\n]+)"?\s*$/m);
  return back !== void 0 && folded(real(dirname3(resolve5(gitDir, back)))) === folded(project) || tree !== void 0 && folded(real(resolve5(gitDir, tree))) === folded(project);
}
var repositories = /* @__PURE__ */ new Map();
function repositoryOf(project) {
  if (!repositories.has(project)) {
    try {
      const [common, own] = execFileSync3("git", ["rev-parse", "--git-common-dir", "--git-dir"], { cwd: project, encoding: "utf8", windowsHide: true, timeout: 1e4, stdio: ["ignore", "pipe", "ignore"] }).trim().split(/\r?\n/);
      const git2 = { repository: real(resolve5(project, common)), gitDir: real(resolve5(project, own)) };
      if (!belongs(project, git2)) return null;
      repositories.set(project, git2);
    } catch {
      return null;
    }
  }
  return repositories.get(project);
}
function worktreesOf(project, git2) {
  const main = lstatSync2(join5(project, ".git"), { throwIfNoEntry: false })?.isDirectory() && git2 !== null && folded(join5(project, ".git")) === folded(git2.repository);
  if (!main) return [];
  const root = real(join5(process.env.XDG_DATA_HOME || join5(home, ".local", "share"), "opencode", "worktree"));
  const folders = (at) => {
    try {
      return readdirSync2(at, { withFileTypes: true }).filter((each) => each.isDirectory()).map((each) => join5(at, each.name));
    } catch {
      return [];
    }
  };
  return folders(root).flatMap(folders).flatMap((folder) => {
    try {
      const named = /^gitdir: (.+)$/m.exec(readFileSync2(join5(folder, ".git"), "utf8"))?.[1];
      if (named === void 0) return [];
      const gitDir = real(resolve5(folder, named.trim()));
      return lstatSync2(gitDir, { throwIfNoEntry: false })?.isDirectory() && folded(dirname3(gitDir)) === folded(join5(git2.repository, "worktrees")) ? [{ folder, gitDir }] : [];
    } catch {
      return [];
    }
  });
}
function plainWorktrees(project) {
  const git2 = repositoryOf(real(project));
  if (git2 === null) return lstatSync2(join5(real(project), ".git"), { throwIfNoEntry: false }) === void 0;
  return lstatSync2(join5(git2.repository, "worktrees"), { throwIfNoEntry: false })?.isSymbolicLink() !== true;
}
function letGo(rules2, path) {
  if (process.platform !== "win32") return;
  const at = folded(real(path));
  const found2 = rules2.worktrees.some((each) => folded(each) === at) ? worktreesOf(rules2.project, repositoryOf(rules2.project)).find((each) => folded(each.folder) === at) : void 0;
  if (found2) unpin(found2.gitDir);
}
var pointers = (gitDir) => ["config", "config.lock", "config.worktree", "commondir", "gitdir"].map((name) => join5(gitDir, name));
var configs = (folder) => ["opencode.json", "opencode.jsonc", ".opencode"].map((name) => join5(folder, name));
var ruled = (folder) => [folder, join5(folder, ".opencode")].flatMap((at) => ["opencode.json", "opencode.jsonc"].map((name) => join5(at, name)));
function copied(path, model) {
  const [own, other] = [path, model].map((each) => lstatSync2(each, { throwIfNoEntry: false }));
  if (own === void 0) return true;
  if (own.isDirectory()) return other?.isDirectory() === true && readdirSync2(path).every((name) => copied(join5(path, name), join5(model, name)));
  return own.isFile() && other?.isFile() === true && own.size === other.size && readFileSync2(path).equals(readFileSync2(model));
}
function movable(rules2, path) {
  const at = folded(real(path));
  if (at === folded(rules2.project)) return true;
  const worktree = rules2.worktrees.find((each) => folded(each) === at);
  return worktree !== void 0 && configs(worktree).every((each, index) => copied(each, configs(rules2.project)[index])) && ruled(worktree).every((each, index) => existsSync3(each) || !existsSync3(ruled(rules2.project)[index]));
}
function secrets() {
  const data = join5(process.env.XDG_DATA_HOME || join5(home, ".local", "share"), "opencode");
  const state = join5(process.env.XDG_STATE_HOME || join5(home, ".local", "state"), "opencode");
  const named = (folder, name) => {
    try {
      return readdirSync2(folder).filter((each) => name.test(each)).map((each) => join5(folder, each));
    } catch {
      return [];
    }
  };
  const apps = process.platform === "win32" ? process.env.APPDATA || join5(home, "AppData", "Roaming") : join5(home, "Library", "Application Support");
  return [join5(data, "auth.json"), ...named(data, /\.db(-wal|-shm|-journal)?$/), join5(state, "service.json"), ...named(state, /^service.*\.json$/), ...named(apps, /^(rune-opencode|ai\.opencode\.desktop)(\.|$)/), join5(base, "run")];
}
function rulesFor(directory, id, agent = { state: [], settings: [] }) {
  const project = real(directory);
  if (dirname3(project) === project) throw new Error("The project is a whole drive");
  const git2 = repositoryOf(project);
  const scratch = join5(real(tmpdir3()), `opopencode-${id.replace(/\W/g, "_")}`);
  mkdirSync2(scratch, { recursive: true });
  const own = join5(project, ".git");
  const inGit = git2 !== null && folded(own) === folded(git2.repository) ? [] : [own];
  if (git2 !== null) inGit.push(
    ...["hooks", "config", "config.lock", "config.worktree"].map((name) => join5(git2.repository, name)),
    ...folded(git2.gitDir) === folded(git2.repository) ? [] : pointers(git2.gitDir)
  );
  const made = worktreesOf(project, git2);
  const worktrees = made.map(({ folder }) => folder);
  inGit.push(...made.flatMap(({ folder, gitDir }) => [join5(folder, ".git"), ...pointers(gitDir)]));
  return {
    project,
    worktrees,
    scratch,
    repository: git2?.repository ?? null,
    gitDir: git2?.gitDir ?? null,
    state: agent.state.map((path) => {
      mkdirSync2(path, { recursive: true });
      return real(path);
    }),
    kept: [...inGit, ...[project, ...worktrees].flatMap(configs), ...agent.settings.filter((path) => folded(real(path)) !== folded(project))],
    secret: secrets()
  };
}
function outsideRules(rules2, path, extra = []) {
  const at = real(path);
  if (![rules2.project, ...rules2.worktrees, rules2.repository, rules2.scratch, ...extra.map((each) => real(each))].some((root) => root !== null && within(at, root))) return `${path} is outside this project`;
  if ([...rules2.kept, ...rules2.secret].some((kept) => within(at, real(kept)))) return `${path} could change what runs outside this project`;
  return null;
}
var found = null;
function unavailable3() {
  return (found ??= { reason: process.platform === "win32" ? unavailable2() : process.platform === "darwin" ? unavailable() : "Not supported on Linux yet" }).reason;
}
var recheck = () => {
  found = null;
};
function problem(directory) {
  const reason = unavailable3();
  if (reason !== null) return reason;
  const project = real(directory);
  if (dirname3(project) === project) return "The project is a whole drive";
  return process.platform === "win32" ? unholdable(project) : null;
}
var useless = (directory) => problem(directory) ?? (process.platform === "win32" ? shellProblem(real(directory)) : null);
function replace(file, body) {
  if (existsSync3(file) && readFileSync2(file, "utf8") === body) return;
  const next = `${file}.${process.pid}.new`;
  writeFileSync2(next, body, { mode: 384 });
  try {
    renameSync(next, file);
  } catch {
    rmSync3(next, { force: true });
    writeFileSync2(file, body, { mode: 384 });
  }
}
function write(id, directory, agent) {
  mkdirSync2(sessions, { recursive: true });
  const file = join5(sessions, id.replace(/[^\w-]/g, "_"));
  let body = "open";
  if (directory !== null) {
    const reason = problem(directory);
    if (reason !== null) throw new Error(`Writes can't be kept in this project: ${reason}`);
    const rules2 = rulesFor(directory, id, agent);
    if (process.platform === "win32") body = spec(rules2);
    else {
      body = rules(rules2);
      const scratch = rules2.scratch.replaceAll("'", "'\\''");
      replace(`${file}.env`, `export TMPDIR='${scratch}' TMPPREFIX='${scratch}/zsh'
`);
    }
  }
  replace(file, body);
  return file;
}
var launchers = /* @__PURE__ */ new Map();
function launcher2(program) {
  const name = basename2(program);
  let path = launchers.get(name);
  if (path === void 0 || !existsSync3(path)) {
    const folder = join5(base, "bin");
    mkdirSync2(folder, { recursive: true });
    if (process.platform === "win32") path = launcher(folder, name);
    else {
      path = join5(folder, name);
      writeFileSync2(path, LAUNCHER.replaceAll("__SESSIONS__", sessions.replaceAll("'", "'\\''")), { mode: 448 });
      chmodSync(path, 448);
    }
    launchers.set(name, path);
  }
  return path;
}
function wrapShell(event) {
  mkdirSync2(sessions, { recursive: true });
  delete event.env.OPOPENCODE_SPEC;
  Object.assign(event.env, { OPOPENCODE_SHELL: event.shell, OPOPENCODE_SESSIONS: sessions });
  event.shell = launcher2(event.shell);
}
function wrap(spec2, program) {
  const path = isAbsolute2(program) ? program : which(program);
  return { program: launcher2(process.platform === "win32" && !/\.exe$/i.test(path) ? `${path}.exe` : path), env: { OPOPENCODE_SPEC: spec2, OPOPENCODE_SHELL: path } };
}
function which(program) {
  for (const folder of (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":")) {
    for (const name of process.platform === "win32" ? [`${program}.exe`] : [program]) if (folder && existsSync3(join5(folder, name))) return join5(folder, name);
  }
  throw new Error(`${program} was not found`);
}
function release2() {
  unpin();
  for (const name of existsSync3(sessions) ? readdirSync2(sessions) : []) {
    if (name.endsWith(".env")) rmSync3(join5(sessions, name), { force: true });
    else writeFileSync2(join5(sessions, name), "open", { mode: 384 });
  }
}

// src/acp.ts
var under = (folder, names) => names.map((name) => join6(folder, name));
var AGY = "google-antigravity";
var VIA = "via ACP (OPopencode)";
var appends = (initialized) => Boolean(initialized?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append);
var KINDS = {
  [AGY]: {
    id: AGY,
    name: "Antigravity",
    program: "agy",
    args: ["acp"],
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    // It gives up on an MCP tool after 3 minutes, and progress notices don't extend that.
    patience: 15e4,
    files: () => {
      const folder = join6(homedir7(), ".gemini");
      return { state: [folder], settings: under(folder, ["config/config.json", "config/hooks.json", "config/mcp_config.json", "config/plugins", "config/rules", "config/skills", "antigravity-cli/settings.json", "GEMINI.md"]) };
    },
    // An eager server's tools are in front of the model. It has to look up and read about the others first.
    meta: (initialized, append) => ({ antigravity: { eagerMcpServers: [SERVER], ...appends(initialized) && append ? { systemPrompt: { append } } : {} } })
  },
  "mistral-vibe": { id: "mistral-vibe", name: "Mistral Vibe", program: "vibe-acp", args: [], env: { VIBE_ENABLE_UPDATE_CHECKS: "false", VIBE_SESSION_LOGGING__GENERATE_TITLES: "false" }, patience: 45e3, files: () => {
    const folder = process.env.VIBE_HOME || join6(homedir7(), ".vibe");
    return { state: [folder], settings: under(folder, ["config.toml", "agents", "hooks.toml", "prompts", "skills", "tools"]) };
  } }
};
var STARTUP = 9e4;
var NO_USAGE = { inputTokens: { total: void 0, noCache: void 0, cacheRead: void 0, cacheWrite: void 0 }, outputTokens: { total: void 0, text: void 0, reasoning: void 0 } };
var IDLE = 15 * 6e4;
var QUIET = 6e3;
var textOf = (content) => typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part.type === "text" ? part.text : part.type === "file" ? `[attached ${part.filename ?? "file"}]` : "").filter(Boolean).join("\n") : "";
var fingerprint = (texts) => createHash3("sha256").update(JSON.stringify(texts)).digest("hex");
var markOf = (entry) => {
  if (entry.part?.type !== "file") return entry.text;
  const data = entry.part.data;
  return `${entry.text} ${createHash3("sha256").update(data instanceof URL ? data.href : data ?? "").digest("hex")}`;
};
var outcomeOf = ({ output }) => {
  const { type, value, reason } = output ?? {};
  const text2 = type === "content" ? value.map((part) => part.type === "text" ? part.text : `[${part.mediaType ?? part.type}, not shown here]`).join("\n") : type === "execution-denied" ? reason ?? "It was not allowed" : typeof value === "string" ? value : JSON.stringify(value ?? null);
  if (type === "text" && text2.startsWith('{"error":')) {
    try {
      const { error, content } = JSON.parse(text2);
      if (typeof error?.type === "string" && typeof error.message === "string" && Array.isArray(content)) return { text: error.message, failed: true };
    } catch {
    }
  }
  return { text: text2, failed: /^(error|execution-denied)/.test(String(type)) };
};
var entriesOf = (prompt) => prompt.flatMap((message2) => {
  if (message2.role === "assistant") return [{ role: "assistant", text: textOf(message2.content), part: null }];
  if (message2.role !== "user") return [];
  const parts = typeof message2.content === "string" ? [{ type: "text", text: message2.content }] : message2.content;
  return parts.map((part) => ({ role: "user", text: textOf([part]), part })).filter((entry) => entry.text !== "");
});
var seenOf = (prompt) => {
  const texts = entriesOf(prompt).filter((entry) => entry.role === "user").map(markOf);
  return { count: texts.length, hash: fingerprint(texts) };
};
var told = (entries, whole) => {
  const all2 = entries.join("\n\n");
  if (whole || all2.length <= 1e5) return all2;
  return `${entries[0].slice(0, 4e4)}

[part of the conversation left out]

${all2.slice(-6e4)}`;
};
function unseen(prompt, seen, whole = false) {
  const entries = entriesOf(prompt);
  const users = entries.flatMap((entry, index) => entry.role === "user" ? [{ index, text: markOf(entry) }] : []);
  if (users.length < seen.count || fingerprint(users.slice(0, seen.count).map((user) => user.text)) !== seen.hash) return null;
  const from = users[seen.count]?.index;
  if (from === void 0) return { before: "", parts: [] };
  const rest = entries.slice(seen.count === 0 ? 0 : from);
  const answered = rest.findLastIndex((entry) => entry.role === "assistant" && entry.text !== "");
  return {
    before: told(rest.slice(0, answered + 1).filter((entry) => entry.text !== "").map((entry) => `${entry.role}: ${entry.text}`), whole),
    parts: rest.slice(answered + 1).filter((entry) => entry.role === "user").map((entry) => entry.part)
  };
}
var CALLS = "tool-calls";
var Turn = class {
  block = null;
  tools = /* @__PURE__ */ new Map();
  parts = 0;
  emit;
  constructor(emit) {
    this.emit = emit;
  }
  get busy() {
    return [...this.tools.values()].some((name) => name !== null);
  }
  update(update) {
    const kind = update?.sessionUpdate;
    if (kind === "agent_message_chunk" && update.content?.text) this.say("text", update.content.text);
    else if (kind === "agent_thought_chunk" && update.content?.text) this.say("reasoning", update.content.text);
    else if (kind === "tool_call" || kind === "tool_call_update") this.tool(update);
  }
  say(type, delta) {
    if (this.block?.type !== type) {
      this.endBlock();
      this.block = { id: `p${++this.parts}`, type };
      this.emit({ type: `${type}-start`, id: this.block.id });
    }
    this.emit({ type: `${type}-delta`, id: this.block.id, delta });
  }
  tool(update) {
    const id = callID(update.toolCallId);
    if (!this.tools.has(id)) {
      const { name: name2, input } = card(update);
      this.endBlock();
      this.tools.set(id, name2);
      this.emit({ type: "tool-call", toolCallId: id, toolName: name2, input: JSON.stringify(input), providerExecuted: true });
    }
    const name = this.tools.get(id);
    if (name == null || update.status !== "completed" && update.status !== "failed") return;
    this.tools.set(id, null);
    this.emit({ type: "tool-result", toolCallId: id, toolName: name, result: resultOf(update), isError: update.status === "failed", providerExecuted: true });
  }
  /** Ends the card of a call that turned out to need none. */
  close(toolCallId) {
    if (this.tools.get(callID(toolCallId)) != null) this.tool({ toolCallId, status: "completed" });
  }
  /** A call OpenCode runs itself, once the step has ended with it. */
  call(id, name, input) {
    this.endBlock();
    this.emit({ type: "tool-call", toolCallId: id, toolName: name, input: JSON.stringify(input) });
  }
  endBlock() {
    if (this.block !== null) this.emit({ type: `${this.block.type}-end`, id: this.block.id });
    this.block = null;
  }
  end(reason, usage) {
    this.endBlock();
    for (const [id, name] of this.tools) if (name !== null) this.emit({ type: "tool-result", toolCallId: id, toolName: name, result: "The agent didn't say how this ended.", isError: true, providerExecuted: true });
    this.emit({ type: "finish", finishReason: { unified: reason === "max_tokens" ? "length" : reason === CALLS ? "tool-calls" : "stop", raw: reason }, usage });
  }
};
var Chat = class {
  agent = null;
  /** The folder the running process is locked to. */
  lock = null;
  initialized;
  tools = null;
  /** Calls to the plugin's tools that the agent announced and hasn't ended, oldest first. MCP doesn't say which one it is. */
  calls = [];
  /** Calls of the agent's that OpenCode runs: each ends the step, and the next one brings its result. */
  handed = /* @__PURE__ */ new Map();
  /** Those whose result is still to come, also when the agent itself no longer waits for it. */
  owed = /* @__PURE__ */ new Set();
  /** Whether the running agent was given Code Mode. It asks for the tools once, when it starts. */
  scripts = false;
  /** The agent's calls that get no card. */
  cardless = /* @__PURE__ */ new Set();
  /** What the running agent was told on top of its own prompt. */
  instructions = "";
  /** It still has to be told them with a message. */
  untold = false;
  /** What the running process is held to. */
  rules = "";
  session = "";
  settings = /* @__PURE__ */ new Map();
  seen = { count: 0, hash: fingerprint([]) };
  prompts = 0;
  stopReason = "end_turn";
  step = null;
  /** Updates that came while no step was open to show them. */
  missed = [];
  waking = false;
  wantsSplit = false;
  cancelled = false;
  /** Stops the newest step, and when it began: news of an older stop can arrive late. */
  abort = () => {
  };
  began = 0;
  /** For one request only, such as a summary: its process ends with it. */
  single;
  /** Messages reach the agent one at a time: starting it takes seconds, and the user may stop and send again meanwhile. */
  gate = Promise.resolve();
  /** The user messages the newest step was given. */
  told = [];
  used = 0;
  spent = null;
  timer;
  quiet;
  opencodeAgent;
  kind;
  sessionID;
  host;
  constructor(kind, sessionID, host, single = false) {
    this.single = single;
    this.kind = kind;
    this.sessionID = sessionID;
    this.host = host;
  }
  get key() {
    return `acp:${this.kind.id}:${this.sessionID}`;
  }
  usage() {
    if (this.used === 0) return NO_USAGE;
    const output = this.spent?.outputTokens ?? 0;
    return { inputTokens: { total: this.used, noCache: this.used, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: output, text: void 0, reasoning: this.spent?.thoughtTokens } };
  }
  follow(update) {
    const own = ownCall(update);
    if (own !== null && update.toolCallId !== void 0 && (own.name === "execute" && this.scripts || own.name === WAIT.name && this.handed.size > 0) && !this.cardless.has(update.toolCallId)) {
      this.cardless.add(update.toolCallId);
      this.step?.turn.close(update.toolCallId);
    }
    const hidden = update?.toolCallId !== void 0 && this.cardless.has(update.toolCallId);
    if (own !== null) {
      const id = callID(update.toolCallId);
      const ended = update.status === "completed" || update.status === "failed";
      if (ended) this.calls = this.calls.filter((call) => call.id !== id);
      else if (update.sessionUpdate === "tool_call") this.calls.push({ id, name: own.name });
    }
    if (update?.sessionUpdate === "usage_update") {
      this.used = update.used ?? this.used;
      return;
    }
    const shown = ["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(update?.sessionUpdate);
    if (!shown || this.cancelled) return;
    if (hidden) {
      this.settle();
      return;
    }
    if (this.step === null) {
      this.missed.push(update);
      if (this.prompts === 0 && !this.waking) {
        this.waking = true;
        void this.host.wake(this.sessionID, this.kind.name).catch(() => {
          this.waking = false;
        });
      }
      return;
    }
    this.step.turn.update(update);
    this.settle();
  }
  /** Ends the step once the agent is done, or when a message the user sent meanwhile should reach it now. */
  settle() {
    const step = this.step;
    if (step === null) return;
    clearTimeout(this.quiet);
    const calls = [...this.handed].filter(([, call]) => call.state === "ready");
    if (calls.length > 0 && !step.turn.busy) {
      for (const [id, call] of calls) {
        call.state = "sent";
        this.owed.add(id);
        step.turn.call(id, "execute", call.input);
      }
      step.end(CALLS);
      return;
    }
    if (this.wantsSplit && !step.turn.busy) {
      this.wantsSplit = false;
      step.end("steered");
      return;
    }
    if (this.prompts > 0) return;
    if (!step.listening) {
      step.end(this.stopReason);
      return;
    }
    this.quiet = setTimeout(() => {
      if (this.step === step && !step.turn.busy) step.end("end_turn");
    }, QUIET);
  }
  /** The user sent a message while the agent works. It can take it mid-turn, so the running step makes room. */
  steer(text2) {
    if (this.step === null || this.prompts === 0 || this.told.includes(text2)) return;
    this.wantsSplit = true;
    this.settle();
  }
  /** The lock was switched: a process under the old one ends now, and the next message resumes its session. */
  async relock() {
    const running2 = this.agent;
    if (running2 === null || await this.host.locked(this.sessionID) === this.lock || this.agent !== running2) return;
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
  async askOrNot() {
    const auto = await Promise.all([this.host.auto(this.sessionID), this.host.locked(this.sessionID)]).then(([on, lock5]) => on && lock5 === null, () => false);
    try {
      await this.set("mode", auto ? "auto" : "default");
    } catch (error) {
      if (this.settings.get("mode") !== "auto") return;
      this.stop();
      throw error;
    }
  }
  /** The user pressed Stop. OpenCode only closes the step's stream, which a silent agent would never notice. */
  interrupt(at) {
    if (this.began <= at) {
      this.abort();
      this.left(at);
    }
  }
  /** OpenCode stopped working on the session. What it was still to run for the agent won't come, so its turn ends too. */
  left(at) {
    if (this.began > at || this.step !== null || this.handed.size === 0) return;
    if ([...this.handed.values()].some((call) => call.state === "asking")) void this.host.settle(this.sessionID).catch(() => {
    });
    this.tools?.cancel();
    if (this.prompts > 0) {
      this.cancelled = true;
      this.agent?.notify("session/cancel", { sessionId: this.session });
    }
  }
  /** The plugin's tools. Those in Code Mode are reached through it where there is one. */
  offered() {
    const all2 = this.host.tools();
    if (!this.scripts) return all2;
    const description = codes.get(this.sessionID) ?? "OpenCode's Code Mode, which is off now";
    return [...all2.filter((tool) => tool.group === void 0), { name: "execute", description, input: object({ code: text("Plain JavaScript") }), execute: (input, call) => this.hand(input, call) }];
  }
  /** Has OpenCode run a script of the agent's as it would for its own: with its tools, rules, card and background jobs. */
  async hand(input, call) {
    const id = callID(randomUUID3());
    const result = new Promise((resolve11, reject) => {
      const fail = (error) => {
        this.handed.delete(id);
        reject(error);
      };
      if (call.signal.aborted) return fail(new Error("Stopped"));
      call.signal.addEventListener("abort", () => fail(new Error("Stopped")), { once: true });
      this.handed.set(id, { input, state: call.metadata.askFirst ? "asking" : "ready", fail, done: (content) => {
        this.handed.delete(id);
        resolve11({ content });
      } });
    });
    const waiting2 = this.handed.get(id);
    if (waiting2?.state === "asking") {
      this.host.permit(this.sessionID, this.opencodeAgent, { action: "execute", resources: ["*"], metadata: { code: input.code, askFirst: true } }).then(() => {
        waiting2.state = "ready";
        this.settle();
      }, (error) => waiting2.fail(new Error(error?.error?.feedback || error?.feedback || "The user did not allow this script")));
    } else this.settle();
    return result;
  }
  /** Gives the agent the results OpenCode's next step brought. `missed` are those it no longer waits for, and has to be told. */
  take(prompt) {
    const results = new Map(prompt.flatMap((message2) => message2.role === "tool" ? message2.content : []).filter((part) => part.type === "tool-result").map((part) => [part.toolCallId, part]));
    const missed = [];
    const ids = [...this.owed];
    this.owed.clear();
    for (const id of ids) {
      const call = this.handed.get(id);
      const result = results.has(id) ? outcomeOf(results.get(id)) : { text: "OpenCode didn't run it", failed: true };
      if (results.has(id) && (call === void 0 || this.prompts === 0)) missed.push(result.text);
      if (result.failed) call?.fail(new Error(result.text));
      else call?.done(result.text);
    }
    return { any: ids.length > 0, missed };
  }
  /** What one of the plugin's tools runs with, or why it may not run now. */
  async lend(tool) {
    const at = this.calls.findIndex((call) => call.name === tool.name);
    const id = at < 0 ? callID(randomUUID3()) : this.calls.splice(at, 1)[0].id;
    if (this.cancelled) throw new Error("Stopped");
    if (this.opencodeAgent === "plan" && !tool.reads) throw new Error(`${tool.name} can change things, so it is off in Plan mode.`);
    const metadata = { opopencode: true, ...this.settings.get("mode") === "default" ? { askFirst: true } : {} };
    return { sessionID: this.sessionID, agent: this.opencodeAgent, messageID: await this.host.messageOf(this.sessionID), id, metadata };
  }
  /** What the agent's session is opened with. The tools' address and secret are new with every process. */
  get shared() {
    return { cwd: this.host.cwd, mcpServers: this.tools === null ? [] : [this.tools.entry], _meta: this.kind.meta?.(this.initialized, this.instructions) };
  }
  /** What it was told or given has changed, the lock was switched, or that covers another worktree since. A running process can't be given any of it. */
  async outdated() {
    if (await this.host.locked(this.sessionID) !== this.lock || await this.host.instructions() !== this.instructions || codes.has(this.sessionID) !== this.scripts) return true;
    const spec2 = this.lock === null ? null : await this.host.holding(this.sessionID, this.kind.files());
    return spec2 !== null && readFileSync3(spec2, "utf8") !== this.rules;
  }
  async start() {
    this.tools?.close();
    this.tools = null;
    this.calls = [];
    this.cardless.clear();
    this.scripts = codes.has(this.sessionID);
    this.instructions = await this.host.instructions();
    this.untold = false;
    this.lock = await this.host.locked(this.sessionID);
    const spec2 = this.lock === null ? null : await this.host.holding(this.sessionID, this.kind.files());
    this.rules = spec2 === null ? "" : readFileSync3(spec2, "utf8");
    const held2 = spec2 === null ? { program: this.kind.program, env: {} } : wrap(spec2, this.kind.program);
    const agent = new Agent(held2.program, this.kind.args, { cwd: this.host.cwd, env: { ...this.kind.env, ...held2.env, ...this.single ? {} : { OPENCODE_SESSION_ID: this.sessionID } } });
    agent.onUpdate = (update) => {
      if (this.agent === agent) this.follow(update);
    };
    agent.onRequest = (method, params) => this.answer(method, params);
    this.agent = agent;
    this.settings.clear();
    try {
      const initialized = this.initialized = await agent.request("initialize", initialize, STARTUP);
      this.untold = this.instructions !== "" && !this.single && !appends(initialized);
      if (!this.single && initialized?.agentCapabilities?.mcpCapabilities?.http) this.tools = await ToolServer.start({ tools: () => this.offered(), context: (tool) => this.lend(tool), agent: () => this.opencodeAgent, patience: this.kind.patience });
      const saved = this.session === "" ? await this.host.load(this.key) : { session: this.session, seen: this.seen };
      if (saved?.session && initialized?.agentCapabilities?.sessionCapabilities?.resume) {
        try {
          await agent.request("session/resume", { sessionId: saved.session, ...this.shared }, 6e4);
          this.session = saved.session;
          this.seen = saved.seen;
          return;
        } catch {
        }
      }
      await this.renew();
    } catch (error) {
      this.stop();
      throw error;
    }
  }
  async renew() {
    this.session = (await this.agent.request("session/new", this.shared, 6e4)).sessionId;
    this.settings.clear();
    this.seen = { count: 0, hash: fingerprint([]) };
  }
  async answer(method, params) {
    if (method === "session/request_permission") {
      const options = params.options ?? [];
      const pick = (kind) => options.find((option) => option.kind === kind);
      try {
        const own = ownCall(params.toolCall);
        const asks = own !== null && this.tools?.offers(own.name) ? [] : permissionsOf(params.toolCall, this.host.cwd);
        if (this.settings.get("mode") === "default" && asks.length > 0) asks.at(-1).metadata.askFirst = true;
        for (const ask2 of asks) await this.host.permit(this.sessionID, this.opencodeAgent, ask2);
        if (this.cancelled) return { outcome: { outcome: "cancelled" } };
        const allowed = pick("allow_once") ?? pick("allow_always");
        return { outcome: allowed === void 0 ? { outcome: "cancelled" } : { outcome: "selected", optionId: allowed.optionId } };
      } catch {
        if (this.cancelled) return { outcome: { outcome: "cancelled" } };
        const denied = pick("reject_once") ?? pick("reject_always");
        return { outcome: denied === void 0 ? { outcome: "cancelled" } : { outcome: "selected", optionId: denied.optionId } };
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
  async set(config, value) {
    if (value === void 0 || this.agent === null || this.session === "" || this.settings.get(config) === value) return;
    await this.agent.request("session/set_config_option", { sessionId: this.session, configId: config, value }, 2e4);
    this.settings.set(config, value);
  }
  run(options, want) {
    clearTimeout(this.timer);
    this.began = Date.now();
    let drop = () => {
    };
    return new ReadableStream({
      cancel: () => drop(),
      start: async (controller) => {
        let over = false;
        const close = () => {
          if (over) return;
          over = true;
          options.abortSignal?.removeEventListener("abort", abort);
          if (this.step === step) this.step = null;
          clearTimeout(this.timer);
          if (this.single) this.stop();
          this.timer = setTimeout(() => {
            if (this.prompts === 0 && this.step === null) this.stop();
          }, IDLE);
          this.timer.unref();
          try {
            controller.close();
          } catch {
          }
        };
        const turn = new Turn((part) => {
          if (!over) controller.enqueue(part);
        });
        const step = {
          turn,
          listening: false,
          end: (reason) => {
            if (over) return;
            turn.end(reason, this.usage());
            close();
          },
          fail: (error) => {
            if (!over) controller.enqueue({ type: "error", error });
            close();
          }
        };
        const abort = () => {
          if (over) return;
          this.tools?.cancel();
          if (this.prompts > 0) {
            this.cancelled = true;
            this.agent?.notify("session/cancel", { sessionId: this.session });
            void this.host.settle(this.sessionID).catch(() => {
            });
          }
          close();
        };
        this.abort = drop = abort;
        options.abortSignal?.addEventListener("abort", abort, { once: true });
        controller.enqueue({ type: "stream-start", warnings: [] });
        const before = this.gate;
        let pass = () => {
        };
        this.gate = new Promise((resolve11) => {
          pass = resolve11;
        });
        await before;
        try {
          if (this.cancelled) await this.settled();
          if (this.agent !== null && this.prompts === 0 && await this.outdated()) this.stop();
          if (this.agent === null || this.agent.closed) await this.start();
          const { any: resumed, missed } = this.take(options.prompt);
          let news = unseen(options.prompt, this.seen, this.single);
          const own = this.waking && news !== null && news.parts.every((part) => textOf([part]).startsWith(`[${this.kind.name} went on by itself`));
          this.waking = false;
          if (news?.parts.length === 0 && !own && !resumed && this.prompts === 0 && this.seen.answered) news = null;
          if (news === null) {
            await this.cancel();
            if (this.agent === null) await this.start();
            await this.renew();
            news = unseen(options.prompt, this.seen);
          }
          const heard = () => this.remember({ ...seenOf(options.prompt), answered: false });
          this.told = news.parts.map((part) => textOf([part]));
          this.wantsSplit = false;
          if (over) return;
          this.step = step;
          for (const update of this.missed.splice(0)) turn.update(update);
          if (own || news.parts.length === 0 && missed.length === 0 && (this.prompts > 0 || resumed)) {
            heard();
            step.listening = own;
            this.settle();
            return;
          }
          if (this.prompts === 0) {
            await this.set("model", want.model === "default" ? void 0 : want.model);
            await this.set("thought_level", want.effort).catch(() => {
            });
            if (want.mode === "default") await this.askOrNot();
            else await this.set("mode", want.mode).catch(() => {
            });
          }
          const blocks = await blocksOf(news.parts, (path) => readFile2(path));
          for (const text2 of await this.host.refer(news.parts.map((part) => textOf([part])).join("\n"))) blocks.push({ type: "text", text: text2 });
          if (news.before !== "") blocks.unshift({ type: "text", text: `<conversation_so_far>
${news.before}
</conversation_so_far>` });
          if (missed.length > 0) {
            const text2 = `OpenCode ran your script while you weren't waiting for it. It is done; don't run it again. Its result:
${missed.join("\n\n")}`;
            if (options.prompt.at(-1)?.role === "tool") blocks.push({ type: "text", text: `${text2}

Go on with what the user asked.` });
            else blocks.unshift({ type: "text", text: text2 });
          }
          if (blocks.length === 0) blocks.push({ type: "text", text: "Continue." });
          if (this.untold) blocks.unshift({ type: "text", text: `For this whole conversation: ${this.instructions}` });
          if (over) return;
          this.untold = false;
          heard();
          this.prompts++;
          const agent = this.agent;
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
        } catch (error) {
          step.fail(error);
        } finally {
          pass();
        }
      }
    });
  }
  remember(seen) {
    this.seen = seen;
    void this.host.save(this.key, { session: this.session, seen }).catch(() => {
    });
  }
  async cancel() {
    this.tools?.cancel();
    if (this.prompts > 0) this.agent?.notify("session/cancel", { sessionId: this.session });
    await this.settled();
  }
  async settled() {
    for (let waited = 0; this.prompts > 0 && waited < 5e3; waited += 50) await new Promise((resolve11) => setTimeout(resolve11, 50));
    if (this.prompts > 0) this.stop();
    this.cancelled = false;
    this.missed = [];
  }
  stop() {
    clearTimeout(this.timer);
    this.agent?.stop();
    this.agent = null;
    this.tools?.close();
    this.tools = null;
    this.prompts = 0;
    this.cancelled = false;
  }
};
var chats = globalThis.__opopencode_chats6 ??= /* @__PURE__ */ new Map();
var codes = globalThis.__opopencode_codes ??= /* @__PURE__ */ new Map();
function offerCode(event) {
  const tool = event.tools?.execute;
  if (tool === void 0) {
    codes.delete(event.sessionID);
    return;
  }
  const catalog = event.system.flatMap((part) => part.metadata?.experimental?.instructions ?? []).find((each) => each.key === "core/codemode")?.text;
  codes.set(event.sessionID, catalog ? `${tool.description}

${catalog}` : tool.description);
}
function languageModel(kindID, model, host) {
  const kind = KINDS[kindID];
  const doStream = async (options) => {
    const headers = options.headers ?? {};
    const sessionID = headers["x-opopencode-session"] || randomUUID3();
    const want = { model, effort: headers["x-opopencode-effort"] || void 0, mode: headers["x-opopencode-agent"] === "plan" ? "plan" : kindID !== AGY ? void 0 : "default" };
    if (headers["x-opopencode-kind"] === "generate" && textOf(options.prompt.at(-1)?.content) === await host.keepAlive()) {
      return { stream: new ReadableStream({ start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        const turn = new Turn((part) => controller.enqueue(part));
        turn.update({ sessionUpdate: "agent_message_chunk", content: { text: "OK" } });
        turn.end("end_turn", NO_USAGE);
        controller.close();
      } }) };
    }
    if (headers["x-opopencode-kind"] !== "primary") {
      const quiet = kindID === AGY ? { ...kind, args: [...kind.args, "--gemini-dir", await toolless()] } : kind;
      const once = new Chat(quiet, `once-${randomUUID3()}`, { ...host, load: async () => void 0, save: async () => {
      }, wake: async () => {
      }, settle: async () => {
      }, refer: async () => [], tools: () => [], auto: async () => false, locked: async () => null, holding: async () => null, messageOf: async () => void 0, permit: async () => {
        throw new Error("no tools");
      }, ask: async () => null }, true);
      return { stream: once.run(options, { ...want, mode: void 0 }) };
    }
    const key = `${kindID}:${sessionID}`;
    let chat = chats.get(key);
    if (chat === void 0) {
      chat = new Chat(kind, sessionID, host);
      chats.set(key, chat);
    }
    if (chat.host.cwd !== host.cwd) chat.stop();
    chat.host = host;
    chat.opencodeAgent = headers["x-opopencode-agent"] || void 0;
    return { stream: chat.run(options, want) };
  };
  return {
    specificationVersion: "v3",
    provider: kindID,
    modelId: model,
    supportedUrls: {},
    doStream,
    async doGenerate(options) {
      let text2 = "";
      let end = { finishReason: { unified: "stop", raw: "stop" }, usage: NO_USAGE };
      for await (const part of (await doStream(options)).stream) {
        if (part.type === "text-delta") text2 += part.delta;
        else if (part.type === "finish") end = part;
        else if (part.type === "error") throw part.error;
      }
      return { content: [{ type: "text", text: text2 }], finishReason: end.finishReason, usage: end.usage, warnings: [] };
    }
  };
}
var chatsOf = (sessionID) => [...chats].filter(([key]) => key.endsWith(`:${sessionID}`));
var steer = (sessionID, text2) => {
  for (const [, chat] of chatsOf(sessionID)) chat.steer(text2);
};
var interrupt = (sessionID, at) => {
  for (const [, chat] of chatsOf(sessionID)) chat.interrupt(at);
};
var left = (sessionID, at) => {
  for (const [, chat] of chatsOf(sessionID)) chat.left(at);
};
var relock = () => {
  for (const chat of chats.values()) void chat.relock().catch(() => {
  });
};
var remode = () => {
  for (const chat of chats.values()) void chat.remode().catch(() => {
  });
};
var endChat = (sessionID) => {
  codes.delete(sessionID);
  for (const [key, chat] of chatsOf(sessionID)) {
    chat.stop();
    chats.delete(key);
  }
};
var offers = globalThis.__opopencode_offers ??= /* @__PURE__ */ new Map();
function offerOf(kindID, cwd, refresh = false) {
  if (refresh) offers.delete(kindID);
  const kind = KINDS[kindID];
  const known = offers.get(kindID) ?? (async () => {
    const agent = new Agent(kind.program, kind.args, { cwd, env: kind.env });
    let commands2 = [];
    let size = 0;
    agent.onUpdate = (update) => {
      if (update?.sessionUpdate === "available_commands_update") commands2 = update.availableCommands ?? [];
      if (update?.sessionUpdate === "usage_update" && update.size > 0) size = update.size;
    };
    try {
      const about = await agent.request("initialize", initialize, STARTUP);
      const created = await agent.request("session/new", { cwd, mcpServers: [] }, 3e4);
      const option = (options, id) => (options ?? []).find((each) => each.id === id);
      const values = (found2) => (found2?.options ?? []).flatMap((each) => each.options ?? [each]);
      const models = [];
      for (const each of values(option(created.configOptions, "model"))) {
        const chosen = await agent.request("session/set_config_option", { sessionId: created.sessionId, configId: "model", value: each.value }, 1e4).catch(() => null);
        await new Promise((resolve11) => setTimeout(resolve11, 400));
        models.push({ id: String(each.value), name: String(each.name), efforts: values(option(chosen?.configOptions, "thought_level")).map((level) => String(level.value)), context: size || 2e5 });
      }
      return { models: models.length > 0 ? models : [{ id: "default", name: `${kind.name} default`, efforts: [], context: size || 2e5 }], commands: commands2, version: about?.agentInfo?.version };
    } catch (error) {
      offers.delete(kindID);
      return { models: [], commands: [], error: error instanceof Error ? error.message : String(error) };
    } finally {
      agent.stop();
    }
  })();
  offers.set(kindID, known);
  return known;
}

// src/agents.ts
var METHOD = "cli";
var HELP = {
  [AGY]: { url: "https://antigravity.google/docs/overview/?tab=cli", signIn: "agy" },
  "mistral-vibe": { url: "https://docs.mistral.ai/vibe/code/cli", signIn: "vibe --setup" }
};
var APP_COMMANDS = ["new", "undo", "redo", "compact", "fork", "export", "cd", "open", "terminal", "mcp", "model", "fast", "speed", "connect", "reload", "agent", "btw", "side", "feedback", "rename", "share", "unshare", "github"];
var missing = (error) => error?.includes("could not start") === true;
function problemOf(id, offer) {
  if (offer.models.length > 0) return void 0;
  const { name } = KINDS[id];
  const { url, signIn } = HELP[id];
  const message2 = missing(offer.error) ? `${name} is not installed. Install it, then run \`${signIn}\` to sign in.` : `${name} offered no models (${offer.error ?? "no answer"}). Run \`${signIn}\` to sign in, then connect again.`;
  return { status: "needs_auth", message: message2, url };
}
async function addAgents(ctx, cwd, read2 = offerOf, retryAfter = 3e4) {
  const connected = /* @__PURE__ */ new Map();
  const offers2 = /* @__PURE__ */ new Map();
  let live = true;
  await ctx.integration.transform((editor) => {
    for (const kind of Object.values(KINDS)) {
      editor.update(kind.id, (integration) => {
        integration.name = `${kind.name} ${VIA}`;
      });
      editor.method.update({ integrationID: kind.id, method: { id: METHOD, type: "external", label: VIA } });
    }
  });
  for (const kind of Object.values(KINDS)) await ctx.provider.transform((editor) => {
    const { id, name } = kind;
    if (!connected.has(id)) return;
    editor.add({
      // The message box shows this one before the model, so it is the short name. A connected row shows it too, with its account, named `VIA`, beside it.
      info: { id, name, integrationID: id, activation: "enabled", package: `aisdk:${id}` },
      models: (offers2.get(id)?.models ?? []).map(({ id: model, name: title, efforts, context }) => ({
        id: model,
        modelID: model,
        providerID: id,
        type: "chat",
        family: id,
        name: title,
        package: `aisdk:${id}`,
        settings: {},
        capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] },
        variants: efforts.map((effort) => ({ id: effort })),
        time: { released: 0 },
        cost: [],
        status: "active",
        enabled: true,
        limit: { context, output: 64e3 }
      }))
    });
  });
  const reload = () => ctx.provider.reload();
  const look2 = async (id, retries = 2) => {
    const connection = connected.get(id);
    const offer = await read2(id, cwd);
    if (!live || connected.get(id) !== connection) return;
    offers2.set(id, offer);
    await ctx.integration.connection.status({ integrationID: id, connection, status: problemOf(id, offer) });
    await reload();
    if (offer.models.length === 0 && !missing(offer.error) && retries > 0) setTimeout(() => {
      if (live && connected.get(id) === connection) void look2(id, retries - 1).catch(() => {
      });
    }, retryAfter).unref();
  };
  let last = Promise.resolve();
  const follow = () => last = last.then(async () => {
    for (const id of Object.keys(KINDS)) {
      const next = await ctx.integration.connection.active(id);
      if (next?.id === connected.get(id)?.id) continue;
      if (next) connected.set(id, next);
      else connected.delete(id);
      await reload();
      if (next) void look2(id).catch(() => {
      });
    }
  }).catch((error) => console.warn("opopencode: could not follow the agents' connections", error));
  void (async () => {
    for await (const _ of ctx.event.subscribe({ types: ["credential.updated", "credential.switched"] })) {
      if (!live) return;
      void follow();
    }
  })().catch(() => {
  });
  const ready = follow();
  const move = async () => {
    if (await ctx.storage.get("agents.moved")) return;
    const off = new Set(await ctx.storage.get("agents.off") ?? []);
    const settled = async (id) => await ctx.storage.get("agents.moved") || await ctx.integration.connection.active(id);
    for (const id of Object.keys(KINDS)) {
      if (off.has(id) || await settled(id) || missing((await read2(id, cwd)).error)) continue;
      if (await settled(id)) continue;
      await ctx.integration.connect.external({ integrationID: id, methodID: METHOD });
    }
    await ctx.storage.set("agents.moved", true);
  };
  const shared4 = globalThis;
  shared4.__opopencode_moved ??= move().catch((error) => {
    delete shared4.__opopencode_moved;
    console.warn("opopencode: could not connect the agents", error);
  });
  void shared4.__opopencode_moved.then(follow);
  return {
    ready,
    on: (id) => connected.has(id),
    /**
     * The slash commands of each connected agent, each under its own name unless something else in the menu has it. Two
     * agents may share a name: only the one whose model is picked shows. One that hasn't answered yet is `pending`, so
     * that a slow one doesn't hold back the others.
     */
    async commands() {
      await ready;
      const found2 = await ctx.command.list();
      const taken = /* @__PURE__ */ new Set([...APP_COMMANDS, ...(found2?.data ?? found2).map((command) => command.name)]);
      const kinds = Object.values(KINDS).filter((kind) => connected.has(kind.id));
      return {
        pending: kinds.some((kind) => !offers2.has(kind.id)),
        commands: kinds.flatMap((kind) => (offers2.get(kind.id)?.commands ?? []).map(({ name, description }) => ({
          provider: kind.id,
          command: name,
          name: taken.has(name) ? `${kind.program.replace(/-acp$/, "")}-${name}` : name,
          description: `${kind.name}: ${description}`
        })))
      };
    },
    stop() {
      live = false;
    }
  };
}

// src/commands.ts
var said2 = (error) => error instanceof Error ? error.message : String(error);
var choice = (key, title, description, options) => ({ key, type: "string", title, description, required: true, custom: false, options: options.map((value) => ({ value, label: value })) });
var BAR = 10;
function drawn(name, { used, resetsAt }, left2, now) {
  const share2 = Math.round(Math.min(Math.max(left2 ? 100 - used : used, 0), 100));
  const filled = share2 === 0 ? 0 : share2 === 100 ? BAR : Math.min(Math.max(Math.round(share2 / 100 * BAR), 1), BAR - 1);
  return `${name}: ${share2}% ${left2 ? "left" : "used"}
${"\u25B0".repeat(filled)}${"\u25B1".repeat(BAR - filled)}${resetsAt === null ? "" : ` resets in ${duration(resetsAt - now)}`}`;
}
var short = (label2) => label2.replace(/ models, /i, ", ");
var limitLines = (plans, { left: left2 = false, every = false, now = Date.now() } = {}) => [
  ...plans.filter((plan) => plan.windows.length > 0).map(({ name, windows: windows2 }) => {
    if (every) return [name.toUpperCase(), ...windows2.map((each) => drawn(short(each.label), each, left2, now))].join("\n");
    const worst = windows2.reduce((one, other) => other.used > one.used ? other : one);
    return drawn(`${name}, ${short(worst.label)}`, worst, left2, now);
  }),
  ...plans.filter((plan) => plan.windows.length === 0).map(({ name, error }) => `${name}: ${error ?? "Nothing known yet"}`)
].join("\n\n") || "No connected plan tells its limits.";
function commands({ ask: ask2, limits: limits2, showLeft, switches, computers, moves }) {
  const tell = (sessionID, title, text2) => ask2(sessionID, title, [choice("answer", title, text2, ["OK"])]);
  async function showLimits(sessionID) {
    let plans = await limits2();
    for (let every = false; ; ) {
      const more = plans.some((plan) => plan.windows.length > 1) ? [every ? "Overview" : "Every limit"] : [];
      const answer = (await ask2(sessionID, "Plan limits", [choice("answer", "Plan limits", limitLines(plans, { left: await showLeft(), every }), [...more, "Refresh", "Close"])]))?.answer;
      if (answer === "Refresh") plans = await limits2(true);
      else if (answer !== void 0 && more.includes(answer)) every = !every;
      else return;
    }
  }
  async function changePermissions(sessionID) {
    const now = await switches.get({ sessionID });
    const answer = await ask2(sessionID, "Permissions of this session", [
      { key: "auto", type: "boolean", title: "Auto-accept permissions", description: "Answers what the agent would ask you.", default: now.auto === true },
      ...now.problem === null || now.lock ? [{ key: "lock", type: "boolean", title: "Only write in this project", description: "The agent and its commands can't change files anywhere else.", default: now.lock }] : []
    ]);
    if (answer === null) return;
    const auto = typeof answer.auto === "boolean" && answer.auto !== (now.auto === true) ? { auto: answer.auto } : {};
    const lock5 = typeof answer.lock === "boolean" && answer.lock !== now.lock ? { lock: answer.lock } : {};
    if ("auto" in auto || "lock" in lock5) await switches.set({ sessionID, ...auto, ...lock5 });
  }
  async function move(sessionID, text2) {
    const names = (await computers.list()).map((each) => each.name);
    if (names.length === 0) return void await tell(sessionID, "Move this session", "No computer is linked yet. Link one in OpenCode on your computer: Settings, Server, Linked computers.");
    const named = names.find((name) => name.toLowerCase() === text2.trim().toLowerCase());
    const answer = named ?? (await ask2(sessionID, "Move this session", [choice("answer", "Move this session to", "Its conversation and uncommitted changes go along. Once it has arrived, the session is deleted here. The files stay.", [...names, "Cancel"])]))?.answer;
    if (names.includes(answer)) await moves.send(sessionID, answer);
  }
  const all2 = [
    ["limits", "Show how much of your plans is used or left", "Plan limits", showLimits],
    ["permissions", "Auto-accept, or only write in this project", "Permissions of this session", changePermissions],
    ["move", "Move this session to a linked computer", "Move this session", move]
  ];
  return all2.map(([name, description, title, run3]) => ({
    name,
    description,
    // Not waited for: the app's request would stay open until the form is answered.
    async execute({ sessionID, prompt }) {
      void run3(sessionID, prompt?.text ?? "").catch((error) => tell(sessionID, title, `That didn't work: ${said2(error)}`)).catch(() => {
      });
    }
  }));
}

// src/backup.ts
function backupFor(wanted2, failed, models, limitsOf2) {
  if (wanted2 === null) return null;
  const at = models.find((model) => `${model.providerID}/${model.id}` === wanted2);
  if (at === void 0 || failed.some((each) => each?.providerID === at.providerID && each.id === at.id)) return null;
  if (windowsOf(limitsOf2(at.providerID), at.id).some((window2) => window2.used >= 100)) return null;
  return { providerID: at.providerID, id: at.id };
}

// src/check.ts
var EDITS = /* @__PURE__ */ new Set(["edit", "write", "patch"]);
var THEIRS = /^agent_(?!mcp_).*(edit|write|replace|create|delete|move)/i;
var PROSE = /\.(md|rst|adoc)$/i;
var BEFORE = /^(?:["'(]|\w+=\S*\s|(?:npx|bunx|uvx|env|time|sudo|(?:npm|pnpm|yarn|bun) (?:exec|dlx|x)|(?:uv|poetry|pdm|hatch) run|bundle exec|python[\d.]* -m|(?:ba|z)?sh)\s+(?:-\S+\s+)*)\s*/;
var CHECKER = /^(?:tsc|vue-tsc|vitest|jest|mocha|ava|playwright|pytest|unittest|mypy|pyright|ruff|flake8|pylint|tox|nox|eslint|oxlint|biome|rspec|rubocop|phpunit|phpstan|ctest|shellcheck|golangci-lint|swiftlint)(?:\s|$)/;
var RUNNER = /^(?:npm|pnpm|yarn|bun|node|deno|cargo|go|make|just|task|turbo|nx|rake|rails|mix|swift|zig|dotnet|composer|bazel|xcodebuild|(?:\S*\/)?(?:gradlew?|mvnw?))\s(?:.*[\s:-])?(?:tests?|check|checks|lint|type-?check|types|tsc|build|vet|clippy|verify)(?=[\s:'")-]|$)/;
var SCRIPT = /^\S*\/(?:[\w.-]*[_.-])?(?:tests?|check|lint|verify)(?:\.\w+)?(?:\s|$)/;
var MARK = "opopencode_check";
var ASK = `You changed code and ran no check since. Before you finish, run the checks this project has for what you changed (its tests, types or lint), as few as cover it, and fix what your change broke. If it has none, read your diff once instead. Then give the user your whole answer again, with what you checked: they see this as one turn, and this note isn't from them.`;
var checks = (command) => command.split(/&&|\|\|?|[;\n]/).some((part) => {
  let rest = part.trim();
  for (let before = ""; before !== rest; ) {
    before = rest;
    rest = rest.replace(BEFORE, "");
  }
  return CHECKER.test(rest) || RUNNER.test(rest) || SCRIPT.test(rest);
});
var isStart = (message2) => message2.type === "user" || message2.type === "idle" && message2.outcome !== void 0 && message2.outcome !== "succeeded";
function unchecked(messages) {
  const start3 = messages.findLastIndex(isStart);
  if (start3 === -1) return false;
  const turn = messages.slice(start3 + 1);
  if (turn.some((message2) => message2.metadata?.[MARK])) return false;
  let changed = false;
  for (const message2 of turn) {
    if (message2.type !== "assistant") continue;
    let checked2 = false;
    for (const part of message2.content ?? []) {
      if (part.type !== "tool" || part.state?.status !== "completed") continue;
      const input = part.state.input ?? {};
      if (THEIRS.test(part.name)) changed = true;
      else if (EDITS.has(part.name)) {
        const files = part.name === "patch" ? [...String(input.patchText ?? "").matchAll(/^\*\*\* (?:\w+ File|Move to): (.+)$/gm)].map((match) => match[1].trim()) : [String(input.path ?? "")];
        changed ||= files.some((file) => !PROSE.test(file));
      } else if (/(^|_)run_check$/.test(part.name) || part.name === "shell" && checks(String(input.command ?? ""))) {
        changed = false;
        checked2 = true;
      }
    }
    if (!checked2 && message2.snapshot?.files?.some((file) => !PROSE.test(file))) changed = true;
  }
  return changed;
}
async function sincePrompt(own, sessionID) {
  const newest = [];
  let query2 = "order=desc";
  for (let page = 0; page < 20; page++) {
    const { data, cursor } = await own("GET", `/api/session/${encodeURIComponent(sessionID)}/message?limit=100&${query2}`);
    newest.push(...data);
    if (data.some(isStart) || !cursor?.next) break;
    query2 = `cursor=${encodeURIComponent(cursor.next)}`;
  }
  return newest.reverse();
}
var checkBeforeDone = (ctx, own, on) => async ({ sessionID, background }) => {
  if (!await on() || background.some((job) => job.sessionID === sessionID)) return;
  const found2 = await ctx.session.get({ sessionID });
  const session = found2?.data ?? found2;
  if (session.parentID || session.agent === "plan") return;
  if (unchecked(await sincePrompt(own, sessionID))) await ctx.session.synthetic({ sessionID, text: ASK, description: "Asked the agent to check its work", metadata: { [MARK]: true } });
};

// src/compact.ts
var COMPACT_K = { least: 20, most: 1e4, usual: 400 };
var ROOM = 16e3;
function startOf(window2, buffer) {
  const share2 = typeof buffer === "string" ? Number.parseFloat(buffer) : NaN;
  if (share2 >= 0 && share2 < 100) return window2 - Math.round(window2 * share2 / 100);
  if (typeof buffer === "number" && buffer >= 0 && buffer < window2) return window2 - buffer;
  return window2 - Math.max(Math.floor(window2 * 0.15), window2 >= 2 * ROOM ? ROOM : 0);
}
function inputFor(tokens, limit, buffer) {
  const { context, input } = limit;
  const window2 = context && input ? Math.min(context, input) : input || context || Infinity;
  if (window2 !== Infinity && startOf(window2, buffer) <= tokens) return void 0;
  let [low, high] = [tokens, Math.min(window2, tokens * 100)];
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (startOf(middle, buffer) < tokens) low = middle;
    else high = middle;
  }
  return high;
}
var lastOf = (config, pick) => (Array.isArray(config) ? config : []).map((each) => pick(each?.info ?? {})).findLast((each) => each !== void 0);
var bufferIn = (config) => lastOf(config, (info) => info.compaction?.buffer);
var listeners = globalThis.__opopencode_compact ??= /* @__PURE__ */ new Set();
var relimit = async () => {
  await Promise.allSettled([...listeners].map((each) => each()));
};
async function limitModels(ctx, compactAt, config) {
  let [limit, room] = [await compactAt(), void 0];
  await ctx.model.transform((editor) => {
    if (limit === null) return;
    for (const model of editor.list()) {
      const input = inputFor(limit * 1e3, model.limit ?? {}, room);
      if (input !== void 0) editor.update(model.providerID, model.id, (each) => {
        each.limit = { ...each.limit, input };
      });
    }
  });
  let turn = 0;
  let live = true;
  const follow = async () => {
    const mine = ++turn;
    const [at, found2] = [await compactAt(), await config().catch(() => null)];
    if (mine !== turn || !live) return;
    limit = at;
    if (found2 !== null) room = bufferIn(found2);
    await ctx.model.reload();
  };
  listeners.add(follow);
  void follow().catch(() => {
  });
  void (async () => {
    for await (const _ of ctx.event.subscribe({ types: ["config.updated"] })) {
      if (!live) return;
      void follow().catch(() => {
      });
    }
  })().catch(() => {
  });
  return () => {
    live = false;
    listeners.delete(follow);
  };
}

// src/github.ts
var DIFF_LIMIT = 5e5;
var THREADS = `query($owner:String!,$name:String!,$number:Int!){viewer{login} repository(owner:$owner,name:$name){
  mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed autoMergeAllowed viewerDefaultMergeMethod viewerPermission
  isPrivate hasIssuesEnabled defaultBranchRef{name}
  item:issueOrPullRequest(number:$number){
    ... on Issue{id locked viewerCanUpdate viewerCanClose viewerCanReopen assignees(first:20){nodes{login}}}
    ... on PullRequest{id locked viewerCanUpdate viewerCanClose viewerCanReopen viewerCanEnableAutoMerge viewerCanUpdateBranch assignees(first:20){nodes{login}}
      reviewRequests(first:20){nodes{requestedReviewer{... on User{login} ... on Team{name}}}}
      reviewThreads(first:100){totalCount nodes{
        id isResolved isOutdated viewerCanResolve viewerCanUnresolve viewerCanReply path line originalLine comments(first:50){totalCount nodes{id author{login} body createdAt pullRequestReview{id}}}}}}}}}`;
var CHOICES = `query($owner:String!,$name:String!){viewer{login} repository(owner:$owner,name:$name){
  id nameWithOwner url isPrivate hasIssuesEnabled viewerPermission defaultBranchRef{name}
  labels(first:100,orderBy:{field:NAME,direction:ASC}){nodes{name color}}
  assignableUsers(first:100){nodes{login}}
  refs(refPrefix:"refs/heads/",first:100,orderBy:{field:ALPHABETICAL,direction:ASC}){nodes{name}}
}}`;
function explain(raw) {
  const trimmed = raw.trim();
  let text2 = trimmed;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      const errors = Array.isArray(parsed?.errors) ? parsed.errors.map((error) => error?.message).filter(Boolean).join("; ") : "";
      if (errors) text2 = errors;
      else if (typeof parsed?.message === "string" && parsed.message) text2 = parsed.message;
    } catch {
    }
  }
  const lower = text2.toLowerCase();
  if (/gh auth login|not logged into any github hosts|bad credentials|http 401|requires authentication|authentication token|unauthorized/.test(lower)) {
    return "GitHub CLI (gh) isn't signed in. Run `gh auth login` in a terminal, then try again.";
  }
  if (/not a git repository|none of the git remotes|no git remotes|not a github repository|no git remote/.test(lower)) {
    return `This folder isn't a GitHub repository. ${text2}`;
  }
  if (/http 403|forbidden|resource not accessible|must have .* (?:access|rights|permission)|not have .* (?:access|rights|permission)|only .* access|permission|not authorized|insufficient|read-only|must be a collaborator/.test(lower)) {
    return `GitHub refused: ${text2}. Your account doesn't have permission to do that here.`;
  }
  return text2 || "gh failed";
}
function github(cwd, runner = (args, options) => run("gh", args, options)) {
  const env = { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1", GH_NO_UPDATE_NOTIFIER: "1" };
  async function gh(args, options = {}) {
    const ran = await runner(args, { cwd, env, input: options.input, timeout: options.writes ? 12e4 : 3e4 }).catch((error) => {
      if (error?.code === "ENOENT") throw new Error("The GitHub CLI (gh) couldn't start. Check that it is installed and on PATH and that this folder still exists, then run `gh auth login`.");
      throw error;
    });
    if (ran.timedOut) throw new Error(options.writes ? "GitHub didn't answer in time. Refresh to see whether it went through before you try again." : "GitHub didn't answer in time. Try again.");
    if (ran.code !== 0) throw new Error(explain((ran.stderr || ran.stdout).trim() || `gh exited with ${ran.code}`));
    return ran.stdout;
  }
  const parse3 = (text2) => {
    try {
      return JSON.parse(text2);
    } catch {
      throw new Error("GitHub's answer was too large or unreadable.");
    }
  };
  const json = async (args) => parse3(await gh(args));
  const view = (kind, number, fields) => json([kindOf(kind), "view", numberOf(number), "--json", fields]);
  async function gql(host, query2, variables, writes = false) {
    const text2 = await gh(["api", "graphql", "--hostname", host, "--input", "-"], { input: JSON.stringify({ query: query2, variables }), writes });
    const answer = parse3(text2);
    const errors = Array.isArray(answer?.errors) ? answer.errors.map((error) => error?.message).filter(Boolean).join("; ") : "";
    if (errors) throw new Error(explain(errors));
    return answer?.data ?? null;
  }
  async function rest(host, method, path, body) {
    const writes = method !== "GET";
    const args = ["api", "--hostname", host, ...method === "GET" ? [] : ["--method", method], path, ...body === void 0 ? [] : ["--input", "-"]];
    const text2 = await gh(args, { ...body === void 0 ? {} : { input: JSON.stringify(body) }, writes });
    return text2.trim() === "" ? null : parse3(text2);
  }
  const repoFor = async (kind, number) => repoOf((await view(kind, number, "url")).url);
  const currentRepo = async () => {
    const info = await json(["repo", "view", "--json", "nameWithOwner,url"]);
    if (typeof info?.url !== "string") throw new Error("GitHub didn't say which repository this folder is.");
    return repoOf(info.url);
  };
  return {
    async list(kind, search = "", state = "open", limit = 40) {
      kindOf(kind);
      if (!["open", "closed", "merged", "all"].includes(state) || kind === "issue" && state === "merged") throw new Error("Unknown filter");
      const fields = kind === "pr" ? "number,title,author,state,updatedAt,isDraft,reviewDecision,headRefName,labels,url" : "number,title,author,state,updatedAt,labels,url";
      const query2 = [search.trim(), kind === "pr" && state === "closed" ? "is:unmerged" : ""].filter(Boolean).join(" ");
      const ask2 = (wanted2) => json([kind, "list", "--state", /\b(is|state):(open|closed|merged|unmerged)\b/.test(search) ? "all" : state, "--limit", String(Math.min(200, Math.max(1, Math.trunc(limit) || 40))), "--json", wanted2, ...query2 === "" ? [] : [`--search=${query2}`]]);
      const rows = await ask2(`${fields},comments${kind === "pr" ? ",statusCheckRollup" : ""}`).catch(() => ask2(fields));
      return rows.map(({ comments, ...row }) => comments ? { ...row, commentCount: comments.length } : row);
    },
    async item(kind, number) {
      const shared4 = "number,title,body,author,state,url,comments,labels,createdAt,updatedAt";
      const item2 = await view(kind, number, kind === "pr" ? `${shared4},reviews,files,statusCheckRollup,mergeable,mergeStateStatus,reviewDecision,autoMergeRequest,isDraft,headRefName,baseRefName,headRefOid,commits` : shared4);
      const { host, owner, name } = repoOf(item2.url);
      const data = await gql(host, THREADS, { owner, name, number });
      const more = data?.repository;
      if (!more?.item) throw new Error("GitHub didn't say what #" + number + " is.");
      const { item: viewed, ...repo } = more;
      const { reviewThreads, reviewRequests, assignees, ...can } = viewed;
      return {
        ...item2,
        kind,
        viewer: data.viewer?.login ?? item2.viewer ?? "",
        repo,
        ...can,
        assignees: (assignees?.nodes ?? []).map((user) => ({ login: user.login })),
        requested: (reviewRequests?.nodes ?? []).map((node) => node.requestedReviewer?.login ?? node.requestedReviewer?.name).filter(Boolean),
        threads: reviewThreads?.nodes ?? [],
        threadCount: reviewThreads?.totalCount ?? 0
      };
    },
    /** The labels, people and branches this repository offers, and what the viewer may do with them. */
    async choices(kind) {
      kindOf(kind);
      const { host, owner, name } = await currentRepo();
      const data = await gql(host, CHOICES, { owner, name });
      const repo = data?.repository;
      if (!repo) throw new Error("GitHub didn't return this repository's choices.");
      return {
        viewer: data.viewer?.login ?? "",
        repo: {
          host,
          owner,
          name,
          id: repo.id,
          url: repo.url,
          isPrivate: repo.isPrivate === true,
          hasIssuesEnabled: repo.hasIssuesEnabled !== false,
          viewerPermission: repo.viewerPermission ?? "",
          defaultBranch: repo.defaultBranchRef?.name ?? ""
        },
        labels: (repo.labels?.nodes ?? []).map((label2) => ({ name: label2.name, color: label2.color })),
        people: (repo.assignableUsers?.nodes ?? []).map((user) => ({ login: user.login })),
        branches: (repo.refs?.nodes ?? []).map((ref) => ref.name)
      };
    },
    /** The changes as one patch, cut between files when it is too long to show. */
    async diff(number) {
      const text2 = await gh(["pr", "diff", numberOf(number), "--color", "never"]);
      if (text2.length <= DIFF_LIMIT) return { text: text2, cut: false };
      const end = text2.lastIndexOf("\ndiff --git ", DIFF_LIMIT);
      return { text: text2.slice(0, end > 0 ? end + 1 : DIFF_LIMIT), cut: true };
    },
    async comment(kind, number, body) {
      if (body.trim() === "") throw new Error("Write a comment first");
      await gh([kindOf(kind), "comment", numberOf(number), "--body-file", "-"], { input: body, writes: true });
    },
    /** Changes an issue or pull request. What it says back is for the user; empty when there is nothing to add. */
    async act(kind, number, act2) {
      kindOf(kind);
      if (act2?.do === "create") return create(kind, act2);
      const id = numberOf(number);
      const write2 = (args, input) => gh(args, { writes: true, input });
      if (act2.do === "close") await write2([kindOf(kind), "close", id, ...kind === "issue" ? ["--reason", act2.notPlanned ? "not planned" : "completed"] : []]);
      else if (act2.do === "reopen") await write2([kindOf(kind), "reopen", id]);
      else if (act2.do === "edit") {
        const fields = {};
        if (act2.title !== void 0) {
          if (typeof act2.title !== "string" || act2.title.trim() === "") throw new Error("Write a title first");
          fields.title = act2.title.trim();
        }
        if (act2.body !== void 0) {
          if (typeof act2.body !== "string") throw new Error("The body must be text");
          fields.body = act2.body;
        }
        if (Object.keys(fields).length === 0) throw new Error("Nothing to change");
        const { host, owner, name } = await repoFor(kind, number);
        await rest(host, "PATCH", `repos/${owner}/${name}/issues/${id}`, fields);
      } else if (act2.do === "labels") {
        const names = listOf(act2.names, "labels");
        const { host, owner, name } = await repoFor(kind, number);
        await rest(host, "PATCH", `repos/${owner}/${name}/issues/${id}`, { labels: names });
      } else if (act2.do === "assignees") {
        const logins = listOf(act2.logins, "assignees", 10);
        const { host, owner, name } = await repoFor(kind, number);
        await rest(host, "PATCH", `repos/${owner}/${name}/issues/${id}`, { assignees: logins });
      } else if (act2.do === "reviewers") {
        if (kind !== "pr") throw new Error("Only a pull request can do that");
        const add = listOf(act2.add, "reviewers");
        const remove = listOf(act2.remove, "reviewers");
        if (add.length === 0 && remove.length === 0) throw new Error("Pick a reviewer first");
        const { host, owner, name } = await repoFor("pr", number);
        if (add.length > 0) await rest(host, "POST", `repos/${owner}/${name}/pulls/${id}/requested_reviewers`, { reviewers: add });
        if (remove.length > 0) await rest(host, "DELETE", `repos/${owner}/${name}/pulls/${id}/requested_reviewers`, { reviewers: remove });
      } else if (act2.do === "draft") {
        if (kind !== "pr") throw new Error("Only a pull request can do that");
        if (typeof act2.on !== "boolean") throw new Error("Say whether it should be a draft");
        const prId = idOf(act2.id, "The pull request's id");
        const { host } = await repoFor("pr", number);
        const mutation = act2.on ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
        await gql(host, `mutation($id:ID!){${mutation}(input:{pullRequestId:$id}){pullRequest{id}}}`, { id: prId }, true);
        return act2.on ? "Converted to draft" : "Marked ready for review";
      } else if (act2.do === "updateBranch") {
        if (kind !== "pr") throw new Error("Only a pull request can do that");
        const head = headOf(act2.head);
        const { host, owner, name } = await repoFor("pr", number);
        await rest(host, "PUT", `repos/${owner}/${name}/pulls/${id}/update-branch`, { expected_head_sha: head });
        return "Updating the branch";
      } else if (act2.do === "reply") {
        if (kind !== "pr") throw new Error("Only a pull request can do that");
        const thread = idOf(act2.thread, "The review thread");
        const body = bodyOf(act2.body, "Write a reply first");
        const { host } = await repoFor("pr", number);
        await gql(host, "mutation($thread:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$thread,body:$body}){comment{id}}}", { thread, body }, true);
      } else if (act2.do === "resolve") {
        if (kind !== "pr") throw new Error("Only a pull request can do that");
        const thread = idOf(act2.thread, "The review thread");
        if (typeof act2.on !== "boolean") throw new Error("Say whether to resolve the thread");
        const { host } = await repoFor("pr", number);
        const mutation = act2.on ? "resolveReviewThread" : "unresolveReviewThread";
        await gql(host, `mutation($thread:ID!){${mutation}(input:{threadId:$thread}){thread{id}}}`, { thread }, true);
      } else if (act2.do === "line") {
        if (kind !== "pr") throw new Error("Only a pull request can do that");
        if (typeof act2.path !== "string" || act2.path.trim() === "" || /[\0\r\n]/.test(act2.path)) throw new Error("Which file is missing. Refresh and try again.");
        const body = bodyOf(act2.body, "Write a comment first");
        const head = headOf(act2.head);
        const line = lineOf(act2.line);
        const side = sideOf(act2.side, "RIGHT");
        const range = {};
        if (act2.startLine !== void 0) {
          const startLine = lineOf(act2.startLine);
          const startSide = sideOf(act2.startSide, side);
          if (startLine > line) throw new Error("The range must start before it ends");
          if (startLine < line) {
            range.start_line = startLine;
            range.start_side = startSide;
          }
        }
        const { host, owner, name } = await repoFor("pr", number);
        await rest(host, "POST", `repos/${owner}/${name}/pulls/${id}/comments`, { path: act2.path, line, side, body, commit_id: head, ...range });
        return range.start_line ? `Commented on lines ${range.start_line}\u2013${line}` : `Commented on line ${line}`;
      } else if (kind !== "pr") throw new Error("Only a pull request can do that");
      else if (act2.do === "auto" && act2.method === null) await write2(["pr", "merge", id, "--disable-auto"]);
      else {
        if (act2.do === "merge" || act2.do === "auto") {
          if (!["merge", "squash", "rebase"].includes(act2.method)) throw new Error("Unknown way to merge");
          const head = headOf(act2.head);
          await write2(["pr", "merge", id, `--${act2.method}`, "--match-head-commit", head, ...act2.do === "auto" ? ["--auto"] : []]);
        } else if (act2.do === "review") {
          if (!["approve", "changes"].includes(act2.verdict)) throw new Error("Unknown review");
          if (typeof act2.body !== "string") throw new Error("The review body must be text");
          if (act2.verdict === "changes" && act2.body.trim() === "") throw new Error("Say what should change first");
          const head = headOf(act2.head);
          const { host, owner, name } = await repoFor("pr", number);
          await rest(host, "POST", `repos/${owner}/${name}/pulls/${id}/reviews`, { event: act2.verdict === "approve" ? "APPROVE" : "REQUEST_CHANGES", body: act2.body, commit_id: head });
        } else if (act2.do === "rerun") return rerun(number, headOf(act2.head));
        else throw new Error("Unknown action");
      }
      return "";
    }
  };
  async function create(kind, act2) {
    const title = typeof act2.title === "string" ? act2.title.trim() : "";
    if (title === "") throw new Error(kind === "pr" ? "Write a pull request title first" : "Write an issue title first");
    if (typeof act2.body !== "string") throw new Error("The body must be text");
    const labels = act2.labels === void 0 ? [] : listOf(act2.labels, "labels");
    const assignees = act2.assignees === void 0 ? [] : listOf(act2.assignees, "assignees", 10);
    const head = typeof act2.head === "string" ? act2.head.trim() : "";
    const base2 = typeof act2.base === "string" ? act2.base.trim() : "";
    if (kind === "pr") {
      if (head === "") throw new Error("Choose a branch to open the pull request from");
      if (base2 === "") throw new Error("Choose the branch to merge into");
      if (head === base2) throw new Error("Choose two different branches");
    }
    const { host, owner, name } = await currentRepo();
    if (kind === "issue") {
      const made2 = await rest(host, "POST", `repos/${owner}/${name}/issues`, { title, body: act2.body, ...labels.length > 0 ? { labels } : {}, ...assignees.length > 0 ? { assignees } : {} });
      if (!Number.isSafeInteger(made2?.number)) throw new Error("GitHub didn't say which issue it opened.");
      return `Opened issue #${made2.number}`;
    }
    const made = await rest(host, "POST", `repos/${owner}/${name}/pulls`, { title, body: act2.body, head, base: base2, draft: act2.draft === true });
    if (!Number.isSafeInteger(made?.number)) throw new Error("GitHub didn't say which pull request it opened.");
    return `Opened pull request #${made.number}`;
  }
  async function rerun(number, head) {
    const { host, owner, name } = await repoFor("pr", number);
    const repo = ["--repo", `${host}/${owner}/${name}`];
    const runs = await json(["run", "list", ...repo, "--commit", head, "--limit", "100", "--json", "databaseId,conclusion"]);
    const failed = runs.filter((each) => ["failure", "cancelled", "timed_out", "startup_failure"].includes(each.conclusion));
    if (failed.length === 0) throw new Error("No failed GitHub Actions run to start again");
    const errors = [];
    for (const each of failed) await gh(["run", "rerun", String(each.databaseId), "--failed", ...repo], { writes: true }).catch((error) => errors.push(error.message));
    if (errors.length === failed.length) throw new Error(errors[0]);
    return errors.length > 0 ? `Started ${failed.length - errors.length} of ${failed.length} runs again. ${errors[0]}` : "Started the failed checks again";
  }
}
function bodyOf(value, message2) {
  if (typeof value !== "string" || value.trim() === "") throw new Error(message2);
  return value;
}
function listOf(value, what, max = 100) {
  if (!Array.isArray(value)) throw new Error(`${what} must be a list`);
  const items = [...new Set(value.map((item2) => {
    if (typeof item2 !== "string" || item2.trim() === "") throw new Error(`Each ${what} must be a name`);
    return item2.trim();
  }))];
  if (items.length > max) throw new Error(`Pick at most ${max} ${what}`);
  return items;
}
function headOf(head) {
  if (typeof head !== "string" || !/^[0-9a-f]{40,64}$/.test(head)) throw new Error("The commit this is about is missing. Refresh and try again.");
  return head;
}
function idOf(id, what) {
  if (typeof id !== "string" || id.trim() === "" || /\s/.test(id)) throw new Error(`${what} is missing. Refresh and try again.`);
  return id;
}
function sideOf(side, fallback) {
  if (side === void 0) return fallback;
  if (side !== "LEFT" && side !== "RIGHT") throw new Error("Unknown side of the diff");
  return side;
}
function lineOf(line) {
  if (!Number.isSafeInteger(line) || line < 1) throw new Error("The line number is missing. Refresh and try again.");
  return line;
}
function kindOf(kind) {
  if (kind !== "pr" && kind !== "issue") throw new Error("Unknown kind");
  return kind;
}
function numberOf(number) {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error("Unknown number");
  return String(number);
}
function repoOf(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Not a GitHub address: ${url}`);
  }
  const [, owner, name] = parsed.pathname.split("/");
  if (!parsed.host || !owner || !name) throw new Error(`Not a GitHub address: ${url}`);
  return { host: parsed.host, owner, name };
}
var list = (cwd, kind, search, state, limit) => github(cwd).list(kind, search, state, limit);
var item = (cwd, kind, number) => github(cwd).item(kind, number);
var choices2 = (cwd, kind) => github(cwd).choices(kind);
var diff = (cwd, number) => github(cwd).diff(number);
var comment = (cwd, kind, number, body) => github(cwd).comment(kind, number, body);
var act = (cwd, kind, number, what) => github(cwd).act(kind, number, what);

// src/lsp-tools.ts
import { readFileSync as readFileSync6, realpathSync as realpathSync4, statSync as statSync2 } from "node:fs";
import { dirname as dirname5, relative as relative5, resolve as resolve6 } from "node:path";

// src/lsp/format.ts
import { readFileSync as readFileSync5, realpathSync as realpathSync3 } from "node:fs";
import { relative as relative4 } from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// src/lsp/servers.ts
import { accessSync, constants as constants2, existsSync as existsSync4, readdirSync as readdirSync3, readFileSync as readFileSync4, realpathSync as realpathSync2, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir as homedir8 } from "node:os";
import { basename as basename3, delimiter, dirname as dirname4, extname, join as join7, parse, relative as relative3, sep as sep2 } from "node:path";
import { fileURLToPath } from "node:url";
var WINDOWS = process.platform === "win32";
var LANGUAGES = [
  {
    name: "TypeScript",
    markers: ["tsconfig.json", "jsconfig.json", "package.json"],
    install: "npm install -D typescript",
    files: { ts: "typescript", mts: "typescript", cts: "typescript", tsx: "typescriptreact", js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascriptreact" }
  },
  {
    name: "Rust",
    markers: ["Cargo.toml"],
    files: { rs: "rust" },
    program: "rust-analyzer",
    install: "rustup component add rust-analyzer",
    outermost: true,
    // It searches only types by default, and would read every dependency ahead before it says it is ready.
    options: { checkOnSave: false, cachePriming: { enable: false }, workspace: { symbol: { search: { kind: "all_symbols" } } } }
  },
  { name: "Go", markers: ["go.mod"], files: { go: "go" }, program: "gopls", install: "go install golang.org/x/tools/gopls@latest" },
  { name: "Python", markers: ["pyproject.toml", "pyrightconfig.json", "requirements.txt", "setup.py"], files: { py: "python", pyi: "python" }, program: "pyright-langserver", args: ["--stdio"], install: "npm install -g pyright" },
  {
    name: "C and C++",
    markers: ["compile_commands.json", "compile_flags.txt", "CMakeLists.txt"],
    program: "clangd",
    install: "clangd from LLVM",
    files: { c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", hxx: "cpp" }
  }
];
var extension = (file) => extname(file).slice(1).toLowerCase();
var languageOf = (file) => LANGUAGES.find((each) => extension(file) in each.files);
var languageID = (language, file) => language.files[extension(file)];
var languageNamed = (name) => LANGUAGES.find((each) => each.name.toLowerCase() === name.toLowerCase() || Object.values(each.files).includes(name.toLowerCase()));
var isInside = (path, folder) => {
  const way = relative3(folder, path);
  return way !== ".." && !way.startsWith(`..${sep2}`) && parse(way).root === "";
};
var isFile = (path) => statSync(path, { throwIfNoEntry: false })?.isFile() === true;
var marked = (folder, language) => language.markers.some((marker) => existsSync4(join7(folder, marker)));
function* upwards(folder) {
  for (let at = folder; dirname4(at) !== at; at = dirname4(at)) yield at;
}
function runnable(path) {
  if (!isFile(path)) return null;
  if (!WINDOWS) {
    try {
      accessSync(path, constants2.X_OK);
      return [path];
    } catch {
      return null;
    }
  }
  if (!path.toLowerCase().endsWith(".cmd")) return [path];
  const script = /"%(?:~dp0|dp0%)\\?([^"%]+\.[cm]?js)"/i.exec(readFileSync4(path, "utf8"))?.[1];
  const node = script === void 0 ? null : onPath("node");
  return node === null ? null : [...node, join7(dirname4(path), script)];
}
function onPath(name, first2 = []) {
  const usual = [join7(homedir8(), ".cargo", "bin"), join7(homedir8(), "go", "bin"), ...WINDOWS ? [] : ["/opt/homebrew/bin", "/usr/local/bin"]];
  for (const folder of [...first2, ...(process.env.PATH ?? "").split(delimiter), ...usual]) {
    if (folder === "") continue;
    for (const ending of WINDOWS ? [".exe", ".cmd"] : [""]) {
      const found2 = runnable(join7(folder, name + ending));
      if (found2 !== null) return found2;
    }
  }
  return null;
}
function startFor(language, folder, project) {
  const inProject = [...upwards(folder)].filter((each) => isInside(each, project));
  if (language.program === void 0) return typescript(folder, project);
  const roots = inProject.filter((each) => marked(each, language));
  const command = onPath(language.program, inProject.map((each) => join7(each, "node_modules", ".bin")));
  if (command === null) throw new Error(`${language.name} has no language server here: ${language.program} was not found. Install it: ${language.install}`);
  return { root: (language.outermost ? roots.at(-1) : roots[0]) ?? project, command: [...command, ...language.args ?? []], options: language.options };
}
function typescript(folder, project) {
  for (const at of upwards(folder)) {
    const manifest = join7(at, "node_modules", "typescript", "package.json");
    if (!isFile(manifest)) continue;
    const root = isInside(at, project) ? at : project;
    const tsserver = join7(dirname4(manifest), "lib", "tsserver.js");
    if (isFile(tsserver)) {
      const node = onPath("node");
      if (node === null) throw new Error("TypeScript's language server needs Node.js, which was not found. Install it from https://nodejs.org");
      return {
        root,
        command: [...node, fileURLToPath(new URL("./typescript-language-server.mjs", import.meta.url)), "--stdio"],
        tsserver: true,
        // Its second process, for syntax only, would answer "nothing found" while the first still loads the project.
        options: { disableAutomaticTypingAcquisition: true, tsserver: { path: tsserver, useSyntaxServer: "never" } }
      };
    }
    const real4 = realpathSync2.native(manifest);
    try {
      const native = createRequire(real4).resolve(`@typescript/typescript-${process.platform}-${process.arch}/package.json`);
      return { root, command: [join7(dirname4(native), "lib", WINDOWS ? "tsc.exe" : "tsc"), "--lsp", "--stdio"], options: { disableAutomaticTypeAcquisition: true } };
    } catch {
      throw new Error(`The TypeScript in ${basename3(at)} is incomplete. Install it again: npm install`);
    }
  }
  throw new Error("This project has no TypeScript of its own, which its language server needs. Install it: npm install -D typescript");
}
var SKIP = /^(\.|node_modules$|target$|dist$|build$|out$|vendor$)/;
var list2 = (folder) => {
  try {
    return readdirSync3(folder, { withFileTypes: true });
  } catch {
    return [];
  }
};
function usable(project) {
  const entries = list2(project);
  const folders = [project, ...entries.filter((each) => each.isDirectory() && !SKIP.test(each.name)).slice(0, 200).map((each) => join7(project, each.name))];
  return LANGUAGES.flatMap((language) => {
    const shown = folders.filter((folder2) => marked(folder2, language));
    if (shown.length === 0 && entries.some((each) => each.isFile() && languageOf(each.name) === language)) shown.push(project);
    const folder = shown.find((each) => {
      try {
        startFor(language, each, project);
        return true;
      } catch {
        return false;
      }
    });
    return folder === void 0 ? [] : [{ language, folder }];
  });
}
function someFile(language, root) {
  let best = [];
  const folders = [root];
  for (let at = 0; at < folders.length && at < 1e3; at++) {
    const entries = list2(folders[at]);
    const files = entries.filter((each) => each.isFile() && languageOf(each.name) === language).map((each) => join7(folders[at], each.name));
    if (files.length > best.length) best = files;
    for (const each of entries) if (each.isDirectory() && !SKIP.test(each.name)) folders.push(join7(folders[at], each.name));
  }
  return best[0];
}

// src/lsp/format.ts
var MAX2 = 12e3;
var shorten = (text2) => text2.length <= MAX2 ? text2 : `${text2.slice(0, MAX2)}
\u2026 [cut at ${MAX2} characters]`;
function placeOf(project, uri, range) {
  const line = range?.start?.line ?? 0;
  const end = range?.end?.line ?? line;
  let file;
  try {
    file = fileURLToPath2(uri);
  } catch {
    return { path: uri, file: null, line, end };
  }
  try {
    file = realpathSync3.native(file);
  } catch {
  }
  const inside = isInside(file, project);
  return { path: (inside ? relative4(project, file) : file).replaceAll("\\", "/"), file: inside ? file : null, line, end };
}
function places(project, answer) {
  const all2 = (Array.isArray(answer) ? answer : answer ? [answer] : []).map((each) => placeOf(project, each.targetUri ?? each.uri, each.targetSelectionRange ?? each.range));
  return [...new Map(all2.map((each) => [`${each.path}:${each.line}`, each])).values()];
}
function linesOf() {
  const read2 = /* @__PURE__ */ new Map();
  return ({ file }) => {
    if (file === null) return [];
    if (!read2.has(file)) {
      let text2 = "";
      try {
        text2 = readFileSync5(file, "utf8");
      } catch {
      }
      read2.set(file, text2.split(/\r?\n/));
    }
    return read2.get(file);
  };
}
function definitions(found2) {
  const lines = linesOf();
  return found2.map((place) => [`${place.path}:${place.line + 1}`, ...lines(place).slice(place.line, place.line + 12).map((line, at) => `  ${String(place.line + at + 1).padStart(4)} | ${line}`)].join("\n")).join("\n\n") || "No definition found.";
}
function references(found2, total) {
  const lines = linesOf();
  if (total === 0) return "No references found.";
  return [`${total} references${total > found2.length ? `, the first ${found2.length}` : ""}:`, ...found2.map((place) => `- ${place.path}:${place.line + 1}  ${lines(place)[place.line]?.trim() ?? ""}`.trimEnd())].join("\n");
}
var KIND = ["symbol", "file", "module", "namespace", "package", "class", "method", "property", "field", "constructor", "enum", "interface", "fn", "var", "const", "string", "number", "boolean", "array", "object", "key", "null", "enum_member", "struct", "event", "operator", "type"];
var kindOf2 = (each) => KIND[each.kind] ?? "symbol";
var lineOf2 = (each) => (each.selectionRange ?? each.range ?? each.location?.range)?.start.line ?? 0;
var inOrder = (all2) => [...all2 ?? []].sort((a, b) => lineOf2(a) - lineOf2(b));
function outline(path, all2) {
  const lines = [];
  let left2 = 0;
  const add = (each, depth) => {
    if (lines.length < 120) lines.push(`${"  ".repeat(depth)}- ${kindOf2(each)} ${each.name} (L${lineOf2(each) + 1})`);
    else left2++;
    if (!["fn", "method", "constructor"].includes(kindOf2(each))) for (const child2 of inOrder(each.children)) add(child2, depth + 1);
  };
  for (const each of inOrder(all2)) add(each, 0);
  return lines.length === 0 ? `${path}: no symbols.` : [`${path}:`, ...lines, ...left2 > 0 ? [`\u2026 and ${left2} more`] : []].join("\n");
}
function symbols(project, all2) {
  const found2 = all2 ?? [];
  const lines = found2.slice(0, 40).map((each) => {
    const place = placeOf(project, each.location.uri, each.location.range);
    return `- ${kindOf2(each)} ${each.name}  ${place.path}:${place.line + 1}`;
  });
  return lines.length === 0 ? "No matching symbols." : [...lines, ...found2.length > 40 ? [`\u2026 and ${found2.length - 40} more`] : []].join("\n");
}
function hover(answer) {
  const contents = answer?.contents;
  const parts = (Array.isArray(contents) ? contents : [contents]).map((each) => typeof each === "string" ? each : each?.value ?? "");
  return parts.join("\n\n").trim() || "Nothing is known about this position. Point at the name itself.";
}

// src/lsp/server.ts
import { spawn as spawn3 } from "node:child_process";
import { readFile as readFile3, stat } from "node:fs/promises";
import { basename as basename4 } from "node:path";
import { fileURLToPath as fileURLToPath3, pathToFileURL } from "node:url";
var WINDOWS2 = process.platform === "win32";
var MAX_MESSAGE = 64 * 1024 * 1024;
var MAX_HEADER = 64 * 1024;
var MAX_FILE = 5 * 1024 * 1024;
var TIMES = { start: 15e3, load: 6e4, answer: 15e3, idle: 10 * 6e4 };
var frame = (message2) => {
  const body = Buffer.from(JSON.stringify(message2));
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r
\r
`), body]);
};
function reader(onMessage) {
  let chunks = [];
  let size = 0;
  let need = null;
  return (chunk) => {
    chunks.push(chunk);
    size += chunk.length;
    while (size > 0 && (need === null || size >= need)) {
      const all2 = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      let rest;
      if (need === null) {
        const end = all2.indexOf("\r\n\r\n");
        chunks = [all2];
        if (end < 0 && size <= MAX_HEADER) return;
        const length = end < 0 ? void 0 : /^content-length: *(\d+) *$/im.exec(all2.toString("latin1", 0, end))?.[1];
        if (length === void 0 || Number(length) > MAX_MESSAGE) throw new Error("not a language server message");
        need = Number(length);
        rest = all2.subarray(end + 4);
      } else {
        const body = all2.toString("utf8", 0, need);
        rest = all2.subarray(need);
        need = null;
        onMessage(JSON.parse(body));
      }
      chunks = [rest];
      size = rest.length;
    }
  };
}
var keyOf = (uri) => {
  try {
    const path = fileURLToPath3(uri);
    return WINDOWS2 ? path.toLowerCase() : path;
  } catch {
    return uri;
  }
};
var Server = class {
  /** The project folders using it. It stops when the last one is unloaded. */
  users = /* @__PURE__ */ new Set();
  ready;
  dead = false;
  language;
  start;
  child;
  onEnd;
  started = Date.now();
  waiting = /* @__PURE__ */ new Map();
  docs = /* @__PURE__ */ new Map();
  found = /* @__PURE__ */ new Map();
  loading = /* @__PURE__ */ new Set();
  quiet;
  published = 0;
  edits = 0;
  ids = 0;
  said = "";
  can = {};
  syncing = Promise.resolve();
  idle;
  constructor(language, start3, onEnd) {
    this.language = language;
    this.start = start3;
    this.onEnd = onEnd;
    this.quiet = language.program !== "rust-analyzer";
    this.child = spawn3(start3.command[0], start3.command.slice(1), { cwd: start3.root, windowsHide: true, detached: !WINDOWS2, stdio: "pipe" });
    this.child.once("error", (error) => this.end(error.message));
    this.child.once("close", () => this.end());
    this.child.once("exit", () => setTimeout(() => this.end(), 300));
    this.child.stdin.on("error", () => {
    });
    this.child.stderr.setEncoding("utf8").on("data", (text2) => {
      this.said = (this.said + text2).slice(-2e3);
    });
    const read2 = reader((message2) => this.receive(message2));
    this.child.stdout.on("data", (chunk) => {
      if (!this.dead) try {
        read2(chunk);
      } catch {
        void this.stop("It wrote something that isn't a language server message");
      }
    });
    this.ready = this.initialize();
    this.ready.catch(() => {
    });
  }
  get pid() {
    return this.child.pid;
  }
  get busy() {
    return !this.quiet || this.loading.size > 0;
  }
  async initialize() {
    const uri = pathToFileURL(this.start.root).href;
    try {
      const answer = await this.request("initialize", {
        processId: process.pid,
        rootUri: uri,
        rootPath: this.start.root,
        workspaceFolders: [{ uri, name: basename4(this.start.root) }],
        initializationOptions: this.start.options,
        capabilities: {
          workspace: { workspaceFolders: true, symbol: {} },
          window: { workDoneProgress: true },
          experimental: { serverStatusNotification: true },
          textDocument: {
            synchronization: {},
            hover: { contentFormat: ["markdown", "plaintext"] },
            definition: { linkSupport: true },
            references: {},
            diagnostic: {},
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            publishDiagnostics: {}
          }
        }
      }, void 0, TIMES.start);
      this.can = answer?.capabilities ?? {};
      this.notify("initialized", {});
    } catch (error) {
      await this.stop();
      throw new Error(`${this.language.name}'s language server did not start. ${error instanceof Error ? error.message : error}. If it keeps failing, install it again: ${this.language.install}`);
    }
  }
  end(why) {
    if (this.dead) return;
    this.dead = true;
    clearTimeout(this.idle);
    const reason = why ?? this.said.trim().split("\n").at(-1)?.trim();
    for (const { reject } of this.waiting.values()) reject(new Error(`${this.language.name}'s language server stopped${reason ? ` (${reason})` : ""}. The next call starts it again`));
    this.waiting.clear();
    this.onEnd();
  }
  /** Ends it and everything it started. Done once they are gone. */
  async stop(why = "It was stopped") {
    const { pid, exitCode, signalCode } = this.child;
    this.end(why);
    if (pid === void 0) return;
    if (!WINDOWS2) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
      }
      return;
    }
    if (exitCode === null && signalCode === null) await run("taskkill", ["/pid", String(pid), "/T", "/F"]).catch(() => this.child.kill());
  }
  send(message2) {
    if (!this.dead) this.child.stdin.write(frame({ jsonrpc: "2.0", ...message2 }));
  }
  notify(method, params) {
    this.send({ method, params });
  }
  request(method, params, signal, timeout) {
    if (this.dead) return Promise.reject(new Error(`${this.language.name}'s language server stopped. The next call starts it again`));
    signal?.throwIfAborted();
    const allowed = timeout ?? Math.max(TIMES.answer, this.started + TIMES.load - Date.now());
    clearTimeout(this.idle);
    this.idle = setTimeout(() => void this.stop(), TIMES.idle + allowed);
    this.idle.unref();
    const id = ++this.ids;
    return new Promise((resolve11, reject) => {
      const giveUp = (why) => {
        this.notify("$/cancelRequest", { id });
        done();
        reject(new Error(why));
      };
      const abort = () => giveUp("Stopped");
      const timer = setTimeout(() => giveUp(`${this.language.name}'s language server took too long to answer. Search the files instead, or try again later`), allowed);
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.waiting.delete(id);
      };
      signal?.addEventListener("abort", abort, { once: true });
      this.waiting.set(id, { resolve: (value) => {
        done();
        resolve11(value);
      }, reject: (error) => {
        done();
        reject(error);
      } });
      this.send({ id, method, params });
    });
  }
  receive(message2) {
    const { id, method, params } = message2 ?? {};
    if (method === void 0) {
      const waiter = this.waiting.get(id);
      if (message2?.error) waiter?.reject(new Error(`${this.language.name}'s language server answered: ${message2.error.message}`));
      else waiter?.resolve(message2?.result ?? null);
    } else if (id !== void 0) {
      this.send({ id, result: method === "workspace/configuration" ? (params?.items ?? []).map(() => null) : method === "workspace/workspaceFolders" ? [{ uri: pathToFileURL(this.start.root).href, name: basename4(this.start.root) }] : null });
    } else if (method === "textDocument/publishDiagnostics") {
      if (params.version < (this.docs.get(keyOf(params.uri))?.version ?? 0)) return;
      this.found.set(keyOf(params.uri), { at: ++this.published, items: params.diagnostics ?? [] });
    } else if (method === "experimental/serverStatus") this.quiet = params.quiescent === true;
    else if (method === "$/progress") {
      if (params.value?.kind === "begin") this.loading.add(String(params.token));
      if (params.value?.kind === "end") this.loading.delete(String(params.token));
    }
  }
  async until(done, deadline, signal) {
    while (!done()) {
      signal?.throwIfAborted();
      if (this.dead || Date.now() >= deadline) return false;
      await new Promise((resolve11) => setTimeout(resolve11, 25));
    }
    return true;
  }
  /** Tells the server what `file`, and every file it was told of before, holds on disk now, then gives it time to load the project. */
  async open(file, signal) {
    const turn = this.syncing.then(async () => {
      const key = keyOf(pathToFileURL(file).href);
      for (const [at, doc2] of this.docs) await this.update(doc2, at === key);
      if (!this.docs.has(key)) await this.update({ file, uri: pathToFileURL(file).href, languageId: languageID(this.language, file), version: 0, stamp: "", text: "", published: 0, edits: 0 });
      const doc = this.docs.get(key);
      if (doc === void 0) throw new Error(`${file} can't be read, or is over 5 MB`);
      return doc.uri;
    });
    this.syncing = turn.catch(() => {
    });
    const uri = await turn;
    await this.loaded(signal);
    return uri;
  }
  /** Waits for the project to load, counted from when the server started, so one that never finishes doesn't hold up every call. */
  async loaded(signal) {
    await this.until(() => !this.busy, this.started + TIMES.load, signal);
  }
  get hasOpen() {
    return this.docs.size > 0;
  }
  async update(doc, sure = false) {
    const key = keyOf(doc.uri);
    const info = await stat(doc.file).catch(() => null);
    const stamp = info === null ? "" : `${info.mtimeMs} ${info.size}`;
    if (!sure && stamp !== "" && stamp === doc.stamp) return;
    const text2 = info === null || info.size > MAX_FILE ? null : await readFile3(doc.file, "utf8").catch(() => null);
    if (text2 === doc.text && doc.version > 0) {
      doc.stamp = stamp;
      return;
    }
    this.edits++;
    if (text2 === null) {
      if (this.docs.delete(key)) this.notify("textDocument/didClose", { textDocument: { uri: doc.uri } });
      return;
    }
    doc.stamp = stamp;
    this.docs.set(key, doc);
    this.tell(doc, text2);
  }
  tell(doc, text2) {
    doc.version++;
    doc.text = text2;
    doc.published = this.published;
    doc.edits = this.edits;
    if (doc.version === 1) this.notify("textDocument/didOpen", { textDocument: { uri: doc.uri, languageId: doc.languageId, version: 1, text: text2 } });
    else this.notify("textDocument/didChange", { textDocument: { uri: doc.uri, version: doc.version }, contentChanges: [{ text: text2 }] });
  }
  /** The problems in an open file as it is now, or null when the server hasn't finished looking. */
  async diagnostics(uri, signal) {
    const textDocument = { uri };
    if (this.start.tsserver) {
      const ask2 = (command) => this.request("workspace/executeCommand", { command: "typescript.tsserverRequest", arguments: [command, { file: uri }] }, signal);
      const parts = [await ask2("syntacticDiagnosticsSync"), await ask2("semanticDiagnosticsSync")];
      return parts.flatMap((part) => part?.body ?? []).map((each) => ({
        severity: each.category === "error" ? 1 : each.category === "warning" ? 2 : 4,
        message: each.text,
        range: { start: { line: each.start.line - 1, character: each.start.offset - 1 } }
      }));
    }
    if (this.can.diagnosticProvider) return (await this.request("textDocument/diagnostic", { textDocument }, signal))?.items ?? null;
    const key = keyOf(uri);
    const doc = this.docs.get(key);
    if (doc === void 0) return null;
    if (doc.edits !== this.edits) this.tell(doc, await readFile3(doc.file, "utf8"));
    const fresh = () => (this.found.get(key)?.at ?? 0) > doc.published;
    return await this.until(fresh, Date.now() + TIMES.answer, signal) ? this.found.get(key).items : null;
  }
};
var servers = globalThis.__opopencode_lsp ??= /* @__PURE__ */ new Map();
async function serverFor(directory, language, start3) {
  const key = `${language.name} ${WINDOWS2 ? start3.root.toLowerCase() : start3.root}`;
  let server = servers.get(key);
  if (server === void 0 || server.dead) {
    const fresh = new Server(language, start3, () => {
      if (servers.get(key) === fresh) servers.delete(key);
    });
    servers.set(key, server = fresh);
  }
  server.users.add(directory);
  await server.ready;
  return server;
}
async function stopLsp(directory) {
  await Promise.all([...servers.values()].map(async (server) => {
    if (server.users.delete(directory) && server.users.size === 0) await server.stop();
  }));
}

// src/lsp-tools.ts
var real2 = (path) => {
  try {
    return realpathSync4.native(path);
  } catch {
    return null;
  }
};
var PATIENCE = { before: 1500, after: 3e3 };
var EDITS2 = /* @__PURE__ */ new Set(["edit", "write", "patch"]);
var SHOWN = 10;
function languageTools(ctx) {
  const cwd = ctx.location.directory;
  const project = real2(cwd);
  if (project === null) return { tools: [], before: async () => {
  }, after: async () => {
  } };
  const languages = usable(project);
  const shown = (file) => relative5(project, file).replaceAll("\\", "/");
  const mayRead = (call, files) => files.length === 0 ? void 0 : assert(ctx, call, "read", [...new Set(files.map(shown))]);
  const answer = (server, language, content) => ({
    content: shorten(content) + (server.busy ? `
(${language.name}'s language server is still loading the project, so this may be incomplete.)` : "")
  });
  const open = async (input, call) => {
    const file = real2(resolve6(project, input.path));
    if (!isInside(file ?? resolve6(project, input.path), project)) throw new Error(`${input.path} is outside the project folder`);
    if (file === null || !statSync2(file).isFile()) throw new Error(`There is no file ${input.path}`);
    const language = languageOf(file);
    if (language === void 0) throw new Error(`No language server here is for ${input.path}. They cover ${LANGUAGES.map((each) => each.name).join(", ")}`);
    await mayRead(call, [file]);
    const server = await serverFor(cwd, language, startFor(language, dirname5(file), project));
    return { file, path: shown(file), language, server, uri: await server.open(file, call.signal) };
  };
  const at = async (method, input, call, more = {}) => {
    const opened = await open(input, call);
    const line = readFileSync6(opened.file, "utf8").split(/\r?\n/)[input.line - 1];
    if (line === void 0) throw new Error(`${opened.path} has no line ${input.line}`);
    const character = input.symbol ? line.indexOf(input.symbol) : (input.column ?? line.search(/\S|$/) + 1) - 1;
    if (character < 0) throw new Error(`"${input.symbol}" is not on line ${input.line} of ${opened.path}, which reads: ${line.trim().slice(0, 200)}`);
    return { ...opened, found: await opened.server.request(method, { textDocument: { uri: opened.uri }, position: { line: input.line - 1, character }, ...more }, call.signal) };
  };
  const path = text("The file, relative to the project folder");
  const position = {
    path,
    line: { type: "integer", minimum: 1, description: "Line number, from 1" },
    symbol: text("The name to look at, as written on that line. Simpler than a column"),
    column: { type: "integer", minimum: 1, description: "Column number, from 1" }
  };
  const tools = [
    {
      name: "lsp_definition",
      group: "lsp",
      description: "Where a name is defined, with the code there. Prefer it over searching when you know a place the name is used.",
      input: object(position, ["path", "line"]),
      async execute(input, call) {
        const { server, language, found: found2 } = await at("textDocument/definition", input, call);
        const places2 = places(project, found2).slice(0, 8);
        await mayRead(call, places2.flatMap((each) => each.file ?? []));
        return answer(server, language, definitions(places2));
      }
    },
    {
      name: "lsp_references",
      group: "lsp",
      description: "Every use of a name across the project, without the false matches of a text search. Use it before changing or removing something.",
      input: object({ ...position, limit: { type: "integer", minimum: 1, maximum: 100, description: "How many to show. Default 30" } }, ["path", "line"]),
      async execute(input, call) {
        const { server, language, found: found2 } = await at("textDocument/references", input, call, { context: { includeDeclaration: true } });
        const all2 = places(project, found2);
        const places2 = all2.slice(0, input.limit ?? 30);
        await mayRead(call, places2.flatMap((each) => each.file ?? []));
        return answer(server, language, references(places2, all2.length));
      }
    },
    {
      name: "lsp_symbols",
      group: "lsp",
      description: "The outline of a file (`path`), or functions, types and variables by name across the project (`query`).",
      input: object({ path, query: text("Part of a name to find in the project"), language: text("With query: typescript, rust, go, python or cpp. Default: the project's first") }, []),
      async execute(input, call) {
        if (input.path) {
          const { server: server2, language: language2, path: path2, uri } = await open(input, call);
          return answer(server2, language2, outline(path2, await server2.request("textDocument/documentSymbol", { textDocument: { uri } }, call.signal)));
        }
        if (!input.query) throw new Error("Give a path for a file's outline, or a query to search the project");
        const wanted2 = input.language ? languageNamed(input.language) : void 0;
        if (input.language && wanted2 === void 0) throw new Error(`No language server here is for ${input.language}`);
        const here2 = usable(project);
        const { language, folder } = here2.find((each) => wanted2 === void 0 || each.language === wanted2) ?? { language: wanted2 ?? LANGUAGES[0], folder: project };
        const start3 = startFor(language, folder, project);
        const server = await serverFor(cwd, language, start3);
        const first2 = server.hasOpen ? void 0 : someFile(language, start3.root);
        if (first2 !== void 0) await server.open(first2, call.signal);
        await server.loaded(call.signal);
        return answer(server, language, symbols(project, await server.request("workspace/symbol", { query: input.query }, call.signal)));
      }
    },
    {
      name: "lsp_hover",
      group: "lsp",
      description: "The type, signature and documentation of a name at a place in a file.",
      input: object(position, ["path", "line"]),
      async execute(input, call) {
        const { server, language, found: found2 } = await at("textDocument/hover", input, call);
        return answer(server, language, hover(found2));
      }
    }
  ];
  const baselines = /* @__PURE__ */ new Map();
  const late = /* @__PURE__ */ new Set();
  const errorsIn = async (file, signal) => {
    const language = languageOf(file);
    const server = await serverFor(cwd, language, startFor(language, dirname5(file), project));
    const found2 = await server.diagnostics(await server.open(file, signal), signal);
    return server.busy ? null : found2?.filter((each) => (each?.severity ?? 1) === 1 && each?.range?.start !== void 0) ?? null;
  };
  const soon = (file, patience) => new Promise((resolve11) => {
    const stop = new AbortController();
    const timer = setTimeout(() => {
      stop.abort();
      resolve11(null);
    }, patience);
    errorsIn(file, stop.signal).catch(() => null).then((found2) => {
      clearTimeout(timer);
      resolve11(found2);
    });
  });
  const messageOf2 = (each) => String(each.message?.value ?? each.message);
  const here = new Set(languages.map((each) => each.language));
  const served = (language) => {
    if (language !== void 0 && !here.has(language)) for (const each of usable(project)) here.add(each.language);
    return here.has(language);
  };
  const edited = (event) => {
    if (!EDITS2.has(event.tool) || event.codemode) return [];
    const named = [];
    if (event.tool !== "patch") named.push({ path: event.input?.path, was: event.input?.path });
    else for (const [, kind, path2] of String(event.input?.patchText ?? "").matchAll(/^\*\*\* (Add File|Update File|Move to): (.+)$/gm)) {
      if (kind === "Move to" && named.length > 0) named.push({ path: path2.trim(), was: named.at(-1).path });
      else named.push({ path: path2.trim(), was: path2.trim() });
    }
    const files = /* @__PURE__ */ new Map();
    for (const { path: path2, was } of named) {
      const file = typeof path2 === "string" ? real2(resolve6(project, path2)) : null;
      if (file !== null && isInside(file, project) && served(languageOf(file))) files.set(file, resolve6(project, String(was)));
    }
    return [...files].map(([file, was]) => ({ file, was }));
  };
  const safely = (work) => (event) => work(event).catch(() => {
  });
  return {
    tools: languages.length === 0 ? [] : tools,
    before: safely(async (event) => {
      const files = edited(event);
      if (files.length === 0) return;
      const found2 = await Promise.all(files.map(async ({ file, was }) => [was, late.has(file) ? null : (await soon(file, PATIENCE.before))?.map(messageOf2) ?? null]));
      baselines.set(event.id, new Map(found2.flatMap(([was, errors]) => [[was, errors], [real2(was) ?? was, errors]])));
      if (baselines.size > 100) baselines.delete(baselines.keys().next().value);
    }),
    after: safely(async (event) => {
      const before = baselines.get(event.id);
      baselines.delete(event.id);
      if (event.status !== "completed") return;
      let sure = true;
      const said4 = (await Promise.all(edited(event).map(async ({ file, was }) => {
        const found2 = await soon(file, PATIENCE.after);
        if (found2 === null) {
          late.add(file);
          return [];
        }
        late.delete(file);
        const known = before?.has(was) ? before.get(was) : before?.has(file) ? before.get(file) : [];
        const old = [...known ?? []];
        const own = found2.filter((each) => {
          const at2 = old.indexOf(messageOf2(each));
          if (at2 >= 0) old.splice(at2, 1);
          return at2 < 0;
        });
        if (known === null && own.length > 0) sure = false;
        return own.map((each) => `- ${shown(file)}:${each.range.start.line + 1}:${each.range.start.character + 1} ${messageOf2(each).replace(/\s*\n\s*/g, " ")}`);
      }))).flat();
      if (said4.length === 0) return;
      const title = sure ? "New errors after this edit:" : "Errors in what was edited, some maybe older than this edit:";
      const text2 = `${title}
${said4.slice(0, SHOWN).join("\n")}${said4.length > SHOWN ? `
\u2026 and ${said4.length - SHOWN} more` : ""}`;
      const { content } = event.result;
      event.result = { ...event.result, content: typeof content === "string" ? `${content}

${text2}` : [...content ?? [], { type: "text", text: text2 }] };
    })
  };
}

// src/appearance.ts
var SCHEMES = ["light", "dark", "system"];
var valid = (value) => !!value && [...SCHEMES, "off"].includes(value.scheme) && Number.isSafeInteger(value.time) && value.time >= 0 && value.time < Number.MAX_SAFE_INTEGER;
var newer = (a, than) => a.time > than.time || a.time === than.time && a.scheme > than.scheme;
var after = (time2) => Math.max(Date.now(), time2 + 1);
var look = (value) => Object.fromEntries(["theme", "font", "code"].flatMap((name) => typeof value?.[name] === "string" ? [[name, value[name].slice(0, 100)]] : []));
var queue = globalThis.__opopencode_scheme ??= { last: Promise.resolve() };
function publishScheme(store, next) {
  const write2 = queue.last.catch(() => {
  }).then(async () => {
    if (!valid(next)) throw new Error("Invalid scheme");
    const old = await store.get("appearance");
    if (old && !newer(next, old)) return old;
    await store.set("appearance", { scheme: next.scheme, time: next.time });
    return next;
  });
  queue.last = write2;
  return write2;
}
async function ownScheme(store) {
  const saved = await store.get("appearance");
  return saved ? { ...saved, look: look(await store.get("appearance.look")) } : null;
}
var askPeer = (computer, method, input) => plugin(computer, method, input, 5e3, 2);
async function syncScheme(store, computers, input, ask2 = askPeer) {
  const mine = { scheme: input.scheme, time: input.time };
  if (!valid(mine)) throw new Error("Invalid scheme");
  if (input.look) await store.set("appearance.look", look(input.look));
  let stored = await publishScheme(store, mine);
  if (stored.scheme !== mine.scheme && (input.edited === true || mine.scheme === "off")) stored = await publishScheme(store, { scheme: mine.scheme, time: after(stored.time) });
  if (stored.scheme === "off") return { ...stored, peers: [] };
  const found2 = await Promise.all(computers.map(async (computer) => {
    try {
      const value = await ask2(computer, "scheme.get", {});
      return { computer, value: valid(value) ? value : null, peer: { name: computer.name, ...look(value?.look) } };
    } catch (error) {
      return { computer, value: void 0, peer: { name: computer.name, problem: error instanceof Error ? error.message : String(error) } };
    }
  }));
  let best = stored;
  for (const { value } of found2) if (value && value.scheme !== "off" && newer(value, best)) best = { scheme: value.scheme, time: value.time };
  if (best !== stored) best = await publishScheme(store, best);
  await Promise.all(found2.map(async ({ computer, value, peer }) => {
    if (value === void 0 || value?.scheme === "off" || best.scheme === "off" || value && !newer(best, value)) return;
    await ask2(computer, "scheme.set", { scheme: best.scheme, time: best.time }).catch((error) => {
      peer.problem = error instanceof Error ? error.message : String(error);
    });
  }));
  return { scheme: best.scheme, time: best.time, peers: found2.map((each) => each.peer) };
}

// src/open.ts
var KEY2 = "sessions.open";
var MOST = 200;
var REMEMBERED = 500;
var OpenSessions = class {
  store;
  get;
  changed;
  constructor(store, get2, changed) {
    this.store = store;
    this.get = get2;
    this.changed = changed;
  }
  /**
   * What a window reports. `ids` are the tabs it has, which may be stale, so one closed since stays closed and is named
   * in the answer's `closed`. `opened` are those the user opened just now, which wins over an earlier close. Archived
   * sessions and subagents' stay off the list.
   */
  add(ids, opened = []) {
    const real4 = (list3) => list3.filter((id) => typeof id === "string" && id.startsWith("ses_"));
    return this.update(async (saved) => {
      const closed = saved.closed.filter((id) => !opened.includes(id));
      const all2 = [.../* @__PURE__ */ new Set([...saved.ids, ...real4(opened), ...real4(ids).filter((id) => !closed.includes(id))])];
      const shown = await Promise.all(all2.map(async (id) => {
        const found2 = await this.get(id).catch(() => null);
        const session = found2?.data ?? found2;
        return session === null ? saved.ids.includes(id) : session.time?.archived === void 0 && session.parentID === void 0;
      }));
      return { ids: all2.filter((_, index) => shown[index]).slice(0, MOST), closed };
    }).then((state) => ({ rev: state.rev, ids: state.ids, closed: ids.filter((id) => state.closed.includes(id)) }));
  }
  remove(id) {
    return this.update(async (saved) => ({
      ids: saved.ids.filter((each) => each !== id),
      closed: saved.closed.includes(id) ? saved.closed : [...saved.closed, id].slice(-REMEMBERED)
    })).then(({ rev, ids }) => ({ rev, ids }));
  }
  // One at a time, however many project folders have the plugin open.
  update(work) {
    const next = lock2.last.catch(() => {
    }).then(async () => {
      const found2 = await this.store.get(KEY2);
      const saved = Array.isArray(found2) ? { rev: 0, ids: found2, closed: [] } : found2 ?? { rev: 0, ids: [], closed: [] };
      const now = await work(saved);
      const listed = now.ids.join() !== saved.ids.join();
      if (!listed && now.closed.join() === saved.closed.join()) return saved;
      const state = { rev: Math.max(saved.rev + 1, Date.now()), ids: now.ids, closed: now.closed };
      await this.store.set(KEY2, state);
      if (listed) this.changed({ rev: state.rev, ids: state.ids });
      return state;
    });
    lock2.last = next;
    return next;
  }
};
var servesWindows = (args = process.argv) => args.includes("serve") && !args.includes("--stdio");
var lock2 = globalThis.__opopencode_open ??= { last: Promise.resolve() };

// src/more-tools.ts
var pairs = (word) => {
  const plain4 = word.toLowerCase().replace(/[^a-z0-9]/g, "");
  return new Set([...plain4].slice(1).map((letter, index) => plain4[index] + letter));
};
function closest(wanted2, names, count = 5) {
  const own = pairs(wanted2);
  return names.map((name) => {
    const its = pairs(name);
    return { name, score: 2 * [...own].filter((pair) => its.has(pair)).length / (own.size + its.size || 1) };
  }).filter(({ score }) => score >= 0.35).sort((a, b) => b.score - a.score).slice(0, count).map(({ name }) => name);
}
function pickModel(models, current, wanted2, effort) {
  const name = (model) => `${model.providerID}/${model.id}`;
  const own = current && name(current);
  if (wanted2 === void 0 && (effort === void 0 || !own)) throw new Error("Give a model as provider/model, an effort, or both");
  const found2 = models.find((model) => name(model) === (wanted2 ?? own));
  if (found2 === void 0) {
    const near = closest(wanted2 ?? own, models.map(name));
    throw new Error(`No model is called ${wanted2 ?? own}. ${near.length > 0 ? `Close matches: ${near.join(", ")}` : `Providers here: ${[...new Set(models.map((model) => model.providerID))].join(", ")}`}`);
  }
  const efforts = (found2.variants ?? []).map((each) => each.id);
  if (effort !== void 0 && effort !== "default" && !efforts.includes(effort)) throw new Error(efforts.length > 0 ? `${name(found2)} has these efforts: ${efforts.join(", ")}` : `${name(found2)} has no efforts to choose from`);
  return { providerID: found2.providerID, id: found2.id, ...effort === void 0 || effort === "default" ? {} : { variant: effort } };
}
var SCANNED = 60;
var SHOWN2 = 15;
var wordsOf = (query2) => query2.toLowerCase().split(/\s+/).filter(Boolean);
function snippet(body, words) {
  const plain4 = body.replace(/\s+/g, " ").trim();
  const low = plain4.toLowerCase();
  if (words.length === 0 || !words.every((word) => low.includes(word))) return null;
  const at = low.indexOf(words[0]);
  return `${at > 80 ? "\u2026" : ""}${plain4.slice(Math.max(0, at - 80), at + 120)}${at + 120 < plain4.length ? "\u2026" : ""}`;
}
async function searchOn(computer, query2, signal) {
  const words = wordsOf(query2);
  const longest = words.toSorted((a, b) => b.length - a.length)[0];
  const list3 = async (more) => (await ask(computer, "GET", `/api/session?parentID=null&order=desc${more}`))?.data ?? [];
  const [newest, titled] = await Promise.all([list3(`&limit=${SCANNED}`), list3(`&limit=200&search=${encodeURIComponent(longest)}`)]);
  const hits = /* @__PURE__ */ new Map();
  for (const session of [...newest, ...titled]) if (snippet(session.title ?? "", words) !== null) hits.set(session.id, { session, lines: [] });
  let unread = 0;
  const queue2 = [...newest];
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let session = queue2.shift(); session !== void 0 && !signal?.aborted; session = queue2.shift()) {
      const page = await ask(computer, "GET", `/api/session/${encodeURIComponent(session.id)}/message?type=user&limit=200&order=desc`).catch(() => {
        unread++;
        return null;
      });
      const lines = (page?.data ?? []).flatMap((message2) => snippet(message2.text ?? "", words) ?? []).slice(0, 2);
      if (lines.length > 0) hits.set(session.id, { session, lines });
    }
  }));
  const found2 = [...hits.values()].sort((a, b) => (b.session.time?.updated ?? 0) - (a.session.time?.updated ?? 0));
  return [
    ...found2.slice(0, SHOWN2).map(({ session, lines }) => [`${session.id}  ${session.title}  (${session.location?.directory})${session.time?.archived ? "  closed" : ""}`, ...lines.map((line) => `    ${line}`)].join("\n")),
    ...found2.length > SHOWN2 ? [`${found2.length - SHOWN2} more; use more words to narrow it`] : [],
    ...unread > 0 ? [`${unread} sessions could not be read`] : []
  ];
}
async function closeThere(computer, sessionID, closed) {
  const path = `/api/session/${encodeURIComponent(sessionID)}`;
  const session = (await ask(computer, "GET", path)).data;
  if (closed) {
    const jobs = async () => {
      const { data } = await ask(computer, "GET", `/api/experimental/job?sessionID=${encodeURIComponent(sessionID)}&descendants=true&status=running`);
      for (const job of data) await ask(computer, "POST", `/api/experimental/job/${encodeURIComponent(job.id)}/cancel?quiet=true`);
    };
    await jobs();
    await ask(computer, "POST", `${path}/interrupt`);
    await jobs();
  }
  await ask(computer, "PATCH", path, { archived: closed });
  return session.title;
}
var sessionOf = (ctx) => async (sessionID) => {
  const found2 = await ctx.session.get({ sessionID }).catch(() => {
    throw new Error(`No session here has the id ${sessionID}. To close the one you are in, leave \`session\` out. For one on a linked computer, name the computer`);
  });
  return found2?.data ?? found2;
};
var closing = globalThis.__opopencode_closing ??= /* @__PURE__ */ new Set();
async function closeNow(ctx, sessionID) {
  if (!closing.delete(sessionID)) return;
  try {
    await ctx.session.update({ sessionID, archived: true });
  } catch (error) {
    await ctx.session.synthetic({ sessionID, text: `[This session could not be closed: ${error instanceof Error ? error.message : String(error)}]`, description: "Could not close" }).catch(() => {
    });
  }
}
function closeIfEnded(ctx, sessionID) {
  if (closing.has(sessionID)) void ctx.session.wait({ sessionID }).then(() => closeNow(ctx, sessionID)).catch(() => {
  });
}
function closeAfterTurn(ctx, sessionID) {
  closing.add(sessionID);
  closeIfEnded(ctx, sessionID);
}
var keepOpen = (sessionID) => {
  closing.delete(sessionID);
};
function closeSessionTool(ctx, computers) {
  const session = sessionOf(ctx);
  return {
    name: "session_close",
    group: "session",
    description: "Close (archive) or reopen a session, here or on a linked computer. Without `session` it is the one you are in, which closes when your turn ends. Closing another stops what it is doing. Only when the user asked for it.",
    input: object({ session: text("Another session's id, which begins with ses_ (default: the one you are in)"), closed: { type: "boolean", description: "false reopens it (default true)" }, computer: text("The linked computer it is on, if not this one") }, []),
    async execute(input, call) {
      const closed = input.closed !== false;
      const did = closed ? "Closed" : "Reopened";
      const given = input.session?.trim();
      if (input.computer) {
        const computer = await computers.named(input.computer);
        if (!given) throw new Error(`Give the id of the session on ${computer.name}`);
        await assert(ctx, call, closed ? "opopencode_close_session" : "opopencode_reopen_session", [`${computer.name}/${given}`], { message: `${closed ? "Close" : "Reopen"} session ${given} on ${computer.name}` });
        return { content: `${did} \u201C${await closeThere(computer, given, closed)}\u201D on ${computer.name}.` };
      }
      const target = given || call.sessionID;
      const { title } = await session(target);
      if (closed) await assert(ctx, call, "opopencode_close_session", [target], { title });
      else await assert(ctx, call, "opopencode_reopen_session", [target], { title });
      if (closed) {
        for (let id = call.sessionID; id; id = (await session(id)).parentID) if (id === target) {
          closeAfterTurn(ctx, id);
          return { content: `\u201C${title}\u201D closes when its turn ends. End yours now: reply in one line and use no more tools.` };
        }
        const interrupt2 = (await ctx.tool.list()).find((each) => each.id === "opencode_session_interrupt");
        if (interrupt2 === void 0) throw new Error("OpenCode's tool for interrupting sessions is off, so this one can't be closed safely");
        await interrupt2.execute({ sessionID: target }, call);
      } else keepOpen(target);
      await ctx.session.update({ sessionID: target, archived: closed });
      return { content: `${did} \u201C${title}\u201D.` };
    }
  };
}
function moreTools(ctx, computers) {
  const session = sessionOf(ctx);
  return [
    {
      name: "session_set_model",
      group: "session",
      description: "Switch this session, or another one on this computer, to another model or effort. Only when the user asked for it.",
      input: object({ model: text("provider/model, such as openai/gpt-5.5"), effort: text("Only when the user named one, such as low, medium or high"), session: text("Another session's id (default: this one)") }, []),
      async execute(input, call) {
        const [wanted2, effort, given] = [input.model, input.effort, input.session].map((each) => each?.trim() || void 0);
        const sessionID = given ?? call.sessionID;
        const own = sessionID === call.sessionID;
        const now = await session(sessionID);
        const models = await ctx.model.list({ location: { directory: now.location.directory } });
        const model = pickModel(models?.data ?? models, now.model, wanted2, effort);
        const name = `${model.providerID}/${model.id}${model.variant ? ` (${model.variant})` : ""}`;
        if (!own) await assert(ctx, call, "opopencode_set_model", [sessionID], { title: now.title, model: name });
        if (call.signal?.aborted) throw new Error("Stopped");
        if (!own && wanted2 === void 0) {
          const { model: later } = await session(sessionID);
          if (later?.providerID !== model.providerID || later.id !== model.id) throw new Error(`\u201C${now.title}\u201D was switched to another model meanwhile, so its effort was left alone`);
        }
        await ctx.session.switchModel({ sessionID, model });
        return { content: own ? `Switched to ${name} from the next step on. Your instructions may still name the old model; ignore that.` : `Switched \u201C${now.title}\u201D to ${name}. A turn that is running goes on with it from its next step.` };
      }
    },
    closeSessionTool(ctx, computers),
    {
      name: "computers_search",
      group: "computers",
      description: "Search sessions on the user's linked computers by words in their titles and in what the user wrote. The computers' read tool opens a hit.",
      input: object({ query: text("Words that must all be there"), computer: text("One computer's name (default: all linked ones)") }, ["query"]),
      async execute(input, call) {
        if (wordsOf(input.query).length === 0) throw new Error("Give some words to look for");
        const all2 = input.computer ? [await computers.named(input.computer)] : await computers.list();
        if (all2.length === 0) return { content: "No computer is linked. The user can link one in Settings, Servers." };
        const found2 = await Promise.all(all2.map(async (computer) => {
          const lines = await searchOn(computer, input.query, call.signal).catch((error) => [`Not searched: ${error.message}`]);
          return `${computer.name}:
${lines.join("\n") || "Nothing found."}`;
        }));
        return { content: found2.join("\n\n") };
      }
    }
  ];
}

// src/move.ts
import { createHash as createHash4, randomBytes as randomBytes2, randomUUID as randomUUID4 } from "node:crypto";
import { copyFile, lstat, mkdir as mkdir2, mkdtemp, readdir, readFile as readFile4, rm, rmdir, stat as stat2, utimes, writeFile as writeFile2 } from "node:fs/promises";
import { devNull, homedir as homedir9, tmpdir as tmpdir4 } from "node:os";
import { basename as basename5, dirname as dirname6, join as join8, resolve as resolve7 } from "node:path";
var MOST2 = 100 * 1024 * 1024;
var SLOW = 10 * 6e4;
var SENT = "moves.sent";
var RECEIVED = "moves.received";
var Moves = class {
  deps;
  constructor(deps) {
    this.deps = deps;
  }
  /** Moves a session from this computer to a linked one. */
  async send(sessionID, computerName, directory, prompt) {
    if (moving.sessions.has(sessionID)) throw new Error("That session is already being moved");
    moving.sessions.add(sessionID);
    try {
      const moved = await this.move(sessionID, await this.deps.computers.named(computerName), directory);
      await this.clear(sessionID, moved).catch(() => {
      });
      if (!prompt) return moved;
      const problem2 = await ask(await this.deps.computers.named(moved.computer), "POST", `/api/session/${moved.sessionID}/prompt`, { text: prompt }).then(() => "", (error) => `The follow-up message didn't get there: ${said3(error)}`);
      return { ...moved, note: [moved.note, problem2].filter(Boolean).join(" ") };
    } finally {
      moving.sessions.delete(sessionID);
    }
  }
  async move(sessionID, computer, directory) {
    const earlier = await this.settle(sessionID, computer);
    if (earlier !== null) return earlier;
    const sessions2 = await this.ready(sessionID);
    const source = await sourceOf(sessions2[0].info.location.directory);
    const { target, known } = await this.place(computer, source, directory);
    const id = randomUUID4();
    const packed = source.git === null ? null : await pack(source.git, known, id);
    const choice2 = await this.deps.choice?.(sessionID) ?? null;
    const mark = markOf2(sessions2, choice2);
    const parcel = {
      choice: choice2,
      id,
      sessions: sessions2,
      directory: target,
      prefix: source.git?.prefix ?? "",
      work: packed?.work ?? null,
      notes: packed?.notes ?? ["Only the conversation moved: this folder isn't a git project with a commit, so its files stayed."]
    };
    if (JSON.stringify(sessions2).length > MOST2) throw new Error(`This conversation is over ${MOST2 / 1024 / 1024} MB, too big to move`);
    const sent = { id, computer: computer.name, stage: "sending", mark };
    await this.sent(sessionID, sent);
    const cancel = async (error) => {
      await far(computer, "move.discard", { id }, 6e4).then(() => this.sent(sessionID, null)).catch(() => {
      });
      throw error;
    };
    const { locked, ...arrived } = await far(computer, "move.receive", parcel, SLOW).catch(cancel);
    if (choice2?.lock && !locked) await cancel(new Error(`OPopencode on ${computer.name} is too old to keep \u201COnly write in this project\u201D on. Update it there`));
    const moved = { computer: computer.name, ...arrived };
    await this.sent(sessionID, { ...sent, stage: "finishing", moved });
    await this.archive(sessionID, true).catch(async (error) => {
      try {
        if ((await this.find(sessionID))?.time?.archived !== void 0) await this.archive(sessionID, false);
      } catch {
        throw error;
      }
      return cancel(error);
    });
    if (await this.markNow(sessionID).catch(() => null) !== mark) {
      await this.archive(sessionID, false);
      return cancel(new Error("The session went on while it was being moved, so it stayed here. Try again once it is done"));
    }
    return await this.open(sessionID, computer, { ...sent, stage: "finishing", moved }) ?? cancel(new Error(`${computer.name} no longer has the copy, so the session stayed here. Try again`));
  }
  async markNow(sessionID) {
    return markOf2(await this.ready(sessionID, true), await this.deps.choice?.(sessionID) ?? null);
  }
  /** Deletes the original of a session that moved, if all that goes with it is over there. */
  async clear(sessionID, moved) {
    const sent = (await this.deps.store.get(SENT) ?? {})[sessionID];
    if (sent?.stage !== "done" || sent.mark === void 0) return;
    const here = await this.family(sessionID);
    const there = await far(await this.deps.computers.named(moved.computer), "move.holds", { sessionID: moved.sessionID }, 6e4);
    const all2 = (held2) => held2.reduce((sum, each) => sum + each.messages.length, 0);
    const mine = here.map(({ info, messages }) => ({ id: info.id, messages: messages.map((each) => each.id) }));
    const arrived = moved.sessionID === sessionID ? mine.every(({ id, messages }) => {
      const has = new Set(there.find((each) => each.id === id)?.messages);
      return there.some((each) => each.id === id) && messages.every((each) => has.has(each));
    }) : there.length >= mine.length && all2(there) >= all2(mine);
    if (!arrived) return;
    for (const { info } of here) if ((await this.deps.own("GET", `/api/experimental/session/${info.id}/side`)).data.length > 0) return;
    if (await this.markNow(sessionID) !== sent.mark || (await this.find(sessionID))?.time?.archived === void 0) return;
    await this.deps.own("DELETE", `/api/session/${sessionID}`);
  }
  /** What is stored here of an open session and its subagents, for the computer it came from. */
  async holds({ sessionID }) {
    if ((await this.find(sessionID))?.time === void 0) return [];
    return (await this.family(sessionID)).map(({ info, messages }) => ({ id: info.id, messages: messages.map((each) => each.id) }));
  }
  /** Opens the copy over there. Null, with the session open here again, when it isn't there. */
  async open(sessionID, computer, sent) {
    for (let tries = 1; ; tries++) {
      try {
        if ((await far(computer, "move.finish", { id: sent.id }, 3e4)).open === true) {
          await this.sent(sessionID, { ...sent, stage: "done" });
          return sent.moved;
        }
        await this.archive(sessionID, false);
        await this.sent(sessionID, null);
        return null;
      } catch (error) {
        if (tries === 3) throw new Error(`Everything arrived on ${computer.name}, but it stopped answering before it opened the session. Move it again to finish. Until then it is in the archive here. (${said3(error)})`);
        await new Promise((done) => setTimeout(done, 1e3 * tries));
      }
    }
  }
  /** Brings an earlier move of this session that broke off to an end. Answers when that completes the move asked for. */
  async settle(sessionID, computer) {
    const last = (await this.deps.store.get(SENT) ?? {})[sessionID];
    if (last === void 0 || last.stage === "done") return null;
    const before = await this.deps.computers.named(last.computer).catch(() => null);
    if (before !== null) {
      const session = await this.find(sessionID);
      if (last.stage === "finishing" && session?.time?.archived !== void 0 && before.name === computer.name && await this.markNow(sessionID).catch(() => null) === last.mark) {
        const moved = await this.open(sessionID, before, last);
        if (moved !== null) return moved;
      }
      const left2 = await far(before, "move.discard", { id: last.id }, 6e4).catch((error) => {
        if (last.stage === "finishing") throw error;
        return { open: false };
      });
      if (left2.open) {
        await this.sent(sessionID, { ...last, stage: "done" });
        throw new Error(`That session was already moved to ${before.name}`);
      }
      if (last.stage === "finishing" && session?.time?.archived !== void 0) await this.archive(sessionID, false);
    }
    await this.sent(sessionID, null);
    return null;
  }
  /** The session and its subagents', once nothing is at work in them. */
  async ready(sessionID, archived = false) {
    const session = await this.find(sessionID);
    const last = (await this.deps.store.get(SENT) ?? {})[sessionID];
    if (session === null) throw new Error(last?.stage === "done" ? `That session was already moved to ${last.computer}` : "There is no such session on this computer");
    if (session.parentID) throw new Error("That is a subagent's session. Move the session that started it; its subagents go along");
    if (session.time?.archived !== void 0 && !archived) {
      throw new Error(last?.stage === "done" ? `That session was already moved to ${last.computer}` : "That session is archived. Restore it first");
    }
    if (session.revert) throw new Error("That session has an undo that isn't finished. Redo it or send a message first");
    const sessions2 = await this.family(sessionID);
    await this.idle(sessions2.map((each) => each.info.id));
    await this.quiet(sessions2);
    for (const each of sessions2) {
      const waiting2 = (await this.deps.own("GET", `/api/session/${each.info.id}/inbox`)).data;
      if (waiting2.some((item2) => item2.type !== "synthetic")) throw new Error("That session has a message waiting. Move it once that is answered");
      each.news = waiting2.map(({ payload: { text: text2, description, metadata } }) => ({ text: text2, description, metadata }));
    }
    return sessions2;
  }
  /** Throws while a command runs for these sessions. It can't move, deleting the session ends it, and an export leaves it out. */
  async quiet(sessions2) {
    const ids = new Set(sessions2.map((each) => each.info.id));
    const folders = new Set(sessions2.map((each) => each.info.location.directory));
    const shells = (await Promise.all([...folders].map(async (folder) => (await this.deps.own("GET", `/api/shell?location[directory]=${encodeURIComponent(folder)}`)).data))).flat();
    const jobs = (await this.deps.own("GET", `/api/experimental/job?sessionID=${sessions2[0].info.id}&descendants=true&status=running`)).data;
    const running2 = shells.find((each) => ids.has(each.metadata?.sessionID)) ?? jobs[0];
    if (running2 !== void 0) throw new Error(`Something still runs in the background of that session: ${String(running2.command ?? running2.title ?? running2.kind).slice(0, 200)}. Stop it or wait for it, then move the session`);
  }
  async idle(ids) {
    const active = (await this.deps.own("GET", "/api/session/active")).data;
    if (ids.some((id) => id in active)) throw new Busy("That session is busy. Move it once its turn ends, so nothing it is still writing is left behind");
  }
  /** Resolves when a session and its subagents have nothing left to do. */
  async ended(sessionID, patience = 60 * 6e4) {
    for (const until = Date.now() + patience; ; await new Promise((done) => setTimeout(done, 500))) {
      try {
        return await this.idle(await this.ids(sessionID));
      } catch (error) {
        if (!(error instanceof Busy) || Date.now() > until) throw error;
      }
    }
  }
  /** A session's id and its subagents', parents first, as OpenCode wants them imported. */
  async ids(sessionID) {
    const ids = [sessionID];
    for (const id of ids) ids.push(...(await this.deps.own("GET", `/api/session?limit=10000&parentID=${id}`)).data.map((each) => each.id));
    return ids;
  }
  async family(sessionID) {
    const all2 = [];
    for (const id of await this.ids(sessionID)) all2.push((await this.deps.own("GET", `/api/experimental/session/${id}/export`)).data);
    return all2;
  }
  async find(sessionID) {
    if (!/^ses_\w+$/.test(sessionID)) throw new Error("That isn't a session id");
    return this.deps.own("GET", `/api/session/${sessionID}`).then((found2) => found2.data, (error) => {
      if (/answered 404/.test(said3(error))) return null;
      throw error;
    });
  }
  archive(sessionID, archived) {
    return this.deps.own("PATCH", `/api/session/${sessionID}`, { archived });
  }
  /** This project's folder on the other computer, and the newest of its commits known there. */
  async place(computer, source, directory) {
    const target = directory ?? choose(await far(computer, "move.places", {}), source, computer.name).directory;
    const look2 = await far(computer, "move.look", { directory: target, commits: source.git?.commits ?? [] }, 12e4);
    if (source.git === null) return { target, known: "" };
    if (!look2.git) throw new Error(`${target} on ${computer.name} isn't a git project, so the files can't go there`);
    if (look2.known === null) throw new Error(`${target} on ${computer.name} is another project: it has no commit in common with this one`);
    return { target, known: look2.known };
  }
  /** Where a session would go, or why it can't. Nothing moves yet. */
  async check(sessionID, computerName, directory) {
    const session = await this.find(sessionID);
    if (session === null) throw new Error("There is no such session on this computer");
    if (session.parentID) throw new Error("A subagent's session can't be moved by itself");
    const computer = await this.deps.computers.named(computerName);
    return { computer: computer.name, directory: (await this.place(computer, await sourceOf(session.location.directory), directory)).target };
  }
  /** The projects known here, for another computer to find its own among. Remotes carry no sign-in. */
  async places() {
    const projects = await this.deps.own("GET", "/api/project");
    const found2 = await Promise.all(projects.map(async ({ canonical }) => await isFolder(canonical) ? [{ directory: canonical, name: basename5(canonical), remote: await remoteOf(canonical) }] : []));
    return found2.flat();
  }
  /** Whether a folder here is a git project, and the first of these commits it has. */
  async look({ directory, commits }) {
    if (typeof directory !== "string" || !await isFolder(directory)) throw new Error(`There is no folder ${directory} on ${await ownName()}`);
    const root = await rootOf(directory);
    if (root === null) return { git: false, known: null };
    const asked2 = commits.filter(isHash);
    if (asked2.length === 0) return { git: true, known: null };
    const has = async () => (await git(root, ["cat-file", "--batch-check=%(objecttype)"], { input: asked2.join("\n") })).split("\n").map((line) => line === "commit");
    if (!(await has())[0]) await git(root, ["fetch", "--quiet", "--no-prune", "--no-recurse-submodules"], { timeout: 6e4 }).catch(() => {
    });
    const present = await has();
    for (const [index, commit] of asked2.entries()) {
      if (!present[index]) continue;
      if (await git(root, ["for-each-ref", "--count=1", "--contains", commit]) !== "" || (await tried(root, ["merge-base", "--is-ancestor", commit, "HEAD"])).code === 0) return { git: true, known: commit };
    }
    return { git: true, known: null };
  }
  /** Takes in a session from another computer, archived until `finish`. Whatever goes wrong, this computer is as it was. */
  receive(parcel) {
    return alone(async () => {
      const { id, sessions: sessions2, directory, prefix, work } = parcel;
      if (!/^[\w-]{36}$/.test(id) || !Array.isArray(sessions2) || sessions2.length === 0 || !sessions2.every((each) => /^ses_\w+$/.test(each?.info?.id) && Array.isArray(each.messages))) throw new Error("That isn't a moved session");
      if (prefix !== "" && !isSafe(prefix.replace(/\/$/, ""))) throw new Error(`Refused the folder ${prefix}`);
      if (!await isFolder(directory)) throw new Error(`There is no folder ${directory} on ${await ownName()}`);
      const all2 = await this.received();
      if (all2[id] !== void 0) throw new Error("That move is over");
      const entry = {};
      const notes = [...parcel.notes ?? []];
      const keep = () => this.keep(id, entry);
      try {
        await keep();
        let folder = directory;
        if (work !== null) {
          folder = await this.unpack(id, work, directory, entry, keep, notes);
          const inside = join8(folder, prefix);
          if (await isFolder(inside)) folder = inside;
        }
        entry.directory = folder;
        const incoming = await this.admit(sessions2, folder, entry, keep, notes);
        entry.news = incoming.flatMap(({ info, news }) => (Array.isArray(news) ? news : []).flatMap(({ text: text2, description, metadata }) => typeof text2 === "string" ? [{ sessionID: info.id, text: text2, description, metadata }] : []));
        await keep();
        const { auto, lock: lock5 } = parcel.choice ?? {};
        await this.deps.choose?.(entry.sessionID, { auto: typeof auto === "boolean" ? auto : null, lock: lock5 === true }).catch((error) => {
          throw new Error(`\u201COnly write in this project\u201D is on, and ${said3(error)}. Turn it off to move the session`);
        });
        notes.push(...await this.missing(sessions2[0].info, folder));
        return { directory: folder, sessionID: entry.sessionID, note: notes.join(" "), locked: lock5 === true && this.deps.choose !== void 0 };
      } catch (error) {
        await this.undo(id, entry, true).catch(() => {
        });
        await this.keep(id, null);
        throw error;
      }
    });
  }
  async unpack(id, work, directory, entry, keep, notes) {
    const { head, snapshot, branch } = work;
    if (!isHash(head) || !isHash(snapshot)) throw new Error("That isn't a moved session");
    if (branch !== null && (branch.startsWith("-") || (await tried(directory, ["check-ref-format", "--branch", branch])).code !== 0)) throw new Error(`Refused the branch ${branch}`);
    const root = await rootOf(directory);
    if (root === null) throw new Error(`${directory} isn't a git project`);
    await temporary(async (temp) => {
      const file = join8(temp, "work.bundle");
      await writeFile2(file, Buffer.from(work.bundle, "base64"));
      await git(root, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", file, `+${refOf(id)}:${refOf(id)}`], { timeout: SLOW });
    });
    entry.work = { root, folder: root, worktree: false, branch: null, head, snapshot, after: null };
    await keep();
    if (await git(root, ["rev-parse", refOf(id)]) !== snapshot || !(await git(root, ["rev-parse", `${snapshot}^@`])).startsWith(head)) throw new Error("The files didn't arrive whole");
    const index = `${snapshot}^2`;
    const changes = [...await changesOf(root, head, snapshot), ...await changesOf(root, head, index)];
    const links = changes.filter((each) => each.mode === "120000").map((each) => `${each.path.toLowerCase()}/`);
    for (const { path } of changes) if (!isSafe(path) || links.some((link) => path.toLowerCase().startsWith(link))) throw new Error(`Refused the path ${path}`);
    const wanted2 = { files: await treeOf(root, snapshot), index: await treeOf(root, index) };
    const clean = await treeOf(root, head);
    const here = await git(root, ["rev-parse", "HEAD"]) === head && await branchOf(root) === branch && await unfinished(root) === null ? await treesOf(root).catch(() => null) : null;
    if (here !== null && same(here, wanted2)) {
      for (const [other, each] of Object.entries(await this.received())) if (other !== id && each.work?.folder === root) await this.keep(other, { ...each, work: { ...each.work, shared: true } });
      return root;
    }
    if (here?.files === clean && here.index === clean && await isFree(root, changes.filter((each) => each.status === "A").map((each) => each.path))) {
      entry.work.applied = true;
      await apply(root, head, snapshot);
    } else {
      const name = branch ?? "moved";
      const folder = join8(this.deps.worktrees ?? join8(process.env.XDG_DATA_HOME || join8(homedir9(), ".local", "share"), "opencode", "worktree"), basename5(root), `${name.replace(/[^\w.-]+/g, "-").slice(0, 40)}-${id.slice(0, 6)}`);
      await mkdir2(dirname6(folder), { recursive: true });
      entry.work = { ...entry.work, folder, worktree: true };
      await keep();
      const at = branch === null ? null : (await tried(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).stdout.trim();
      const taken = branch !== null && (await git(root, ["worktree", "list", "--porcelain"])).split("\n").includes(`branch refs/heads/${branch}`);
      if (branch === null) await git(root, ["worktree", "add", "--quiet", "--detach", folder, head], { timeout: SLOW });
      else if (at === head && !taken) await git(root, ["worktree", "add", "--quiet", folder, branch], { timeout: SLOW });
      else {
        const own = at === "" ? branch : `${branch}-${id.slice(0, 6)}`;
        entry.work.branch = own;
        await keep();
        await git(root, ["worktree", "add", "--quiet", "--no-track", "-b", own, folder, head], { timeout: SLOW });
        if (own !== branch) notes.push(`It is on the new branch ${own}, since ${branch} there is ${taken ? "in use" : "at another commit"}.`);
      }
      await apply(folder, head, snapshot);
      notes.push("It got a worktree of its own, since the project's folder there has other work in it or is on another branch or commit. Ignored files such as .env and installed packages aren't in it.");
    }
    entry.work.after = await treesOf(entry.work.folder);
    await keep();
    return entry.work.folder;
  }
  /** Imports the sessions. One that was moved away from here earlier and comes back replaces the copy it left. */
  async admit(sessions2, directory, entry, keep, notes) {
    const rootID = sessions2[0].info.id;
    const ids = new Set(sessions2.map((each) => each.info.id));
    const there = (await Promise.all([...ids].map(async (id) => await this.find(id) === null ? [] : [id]))).flat();
    let incoming = sessions2;
    if (there.length > 0) {
      const old = await this.find(rootID);
      if (old !== null && old.time?.archived === void 0) throw new Error("That session is already open there. Archive it first");
      if (old !== null && await this.isLeftover(rootID, sessions2, there)) await this.deps.own("DELETE", `/api/session/${rootID}`);
      else {
        incoming = renamed(sessions2);
        notes.push("It is a new session there, since the archive has an older copy that isn't the same.");
      }
    }
    entry.sessionID = incoming[0].info.id;
    await keep();
    for (const [index, { info, messages }] of incoming.entries()) {
      const { revert: _, ...rest } = { ...info, location: { directory } };
      await this.deps.own("POST", "/api/experimental/session/import", { info: index === 0 ? { ...rest, time: { ...rest.time, archived: Date.now() } } : rest, messages, location: { directory } });
    }
    if (entry.work?.worktree) await this.deps.own("POST", "/api/worktree/refresh", { projectID: (await this.find(entry.sessionID)).projectID }).catch(() => {
    });
    return incoming;
  }
  /** Whether all that deleting the copy here would lose is in what came back. OpenCode deletes subagents and side threads with it. */
  async isLeftover(rootID, sessions2, there) {
    if ((await this.deps.store.get(SENT) ?? {})[rootID]?.stage !== "done") return false;
    const old = await this.family(rootID);
    if (there.some((id) => !old.some((each) => each.info.id === id))) return false;
    for (const { info, messages } of old) {
      if ((await this.deps.own("GET", `/api/experimental/session/${info.id}/side`)).data.length > 0) return false;
      if ((await this.deps.own("GET", `/api/session/${info.id}/inbox`)).data.length > 0) return false;
      const back = sessions2.find((each) => each.info.id === info.id);
      if (back === void 0 || !same(messages, back.messages.slice(0, messages.length))) return false;
    }
    return true;
  }
  /** What the session used that this computer hasn't got. It opens all the same; the user picks another. */
  async missing(info, directory) {
    const here = `?location[directory]=${encodeURIComponent(directory)}`;
    const notes = [];
    const { providerID, id } = info.model ?? {};
    const has = async () => (await this.deps.own("GET", `/api/model${here}`)).data.some((each) => each.providerID === providerID && each.id === id);
    try {
      if (id !== void 0) {
        let found2 = await has();
        for (const until = Date.now() + (providerID in KINDS ? this.deps.patience ?? 15e3 : 0); !found2 && Date.now() < until; found2 = await has()) await new Promise((done) => setTimeout(done, 1e3));
        if (!found2) notes.push(`Its model ${providerID}/${id} isn't set up there, so pick another.`);
      }
      if (info.agent !== void 0 && !(await this.deps.own("GET", `/api/agent${here}`)).data.some((each) => each.id === info.agent)) notes.push(`Its agent ${info.agent} isn't there, so pick another.`);
    } catch {
    }
    return notes;
  }
  /** The original is archived: opens the copy here. Asking twice is fine. */
  finish({ id }) {
    return alone(async () => {
      const entry = (await this.received())[id];
      if (entry?.sessionID === void 0) return { open: false };
      if (entry.open) return { open: true };
      if (await this.find(entry.sessionID) === null) return { open: false };
      await this.archive(entry.sessionID, false);
      while (entry.news?.length) {
        const { sessionID, ...news } = entry.news[0];
        await this.deps.own("POST", `/api/session/${sessionID}/synthetic`, { ...news, resume: false });
        entry.news = entry.news.slice(1);
        await this.keep(id, entry);
      }
      await this.keep(id, { sessionID: entry.sessionID, open: true });
      this.deps.opened?.(entry.sessionID);
      await this.sent(entry.sessionID, null);
      if (entry.work) await git(entry.work.root, ["update-ref", "-d", refOf(id)]).catch(() => {
      });
      return { open: true };
    });
  }
  /** The move fell through: takes the copy here away again, unless it was opened. */
  discard({ id }) {
    return alone(async () => {
      const entry = (await this.received())[id];
      if (entry?.open) return { open: true };
      const session = entry?.sessionID === void 0 ? null : await this.find(entry.sessionID);
      if (session !== null && session.time?.archived === void 0) {
        await this.keep(id, { sessionID: session.id, open: true });
        return { open: true };
      }
      if (entry !== void 0) await this.undo(id, entry, false);
      await this.keep(id, {});
      return { open: false };
    });
  }
  /** Files that changed since they were put there are left alone. `fresh`: still inside `receive`, so half of them may be there. */
  async undo(id, entry, fresh) {
    if (entry.sessionID !== void 0 && await this.find(entry.sessionID) !== null) await this.deps.own("DELETE", `/api/session/${entry.sessionID}`);
    const work = entry.work;
    if (work === void 0) return;
    const ours2 = work.shared !== true && (work.after === null ? fresh : same(await treesOf(work.folder).catch(() => null), work.after));
    if (ours2 && work.worktree) {
      for (let tries = 0; tries < 10 && await isFolder(work.folder); tries++) {
        if (tries > 0) await new Promise((done) => setTimeout(done, 300));
        await git(work.root, ["worktree", "remove", "--force", work.folder]).catch(() => {
        });
        await rm(work.folder, { recursive: true, force: true }).catch(() => {
        });
      }
      await git(work.root, ["worktree", "prune"]);
      if (work.branch !== null) await tried(work.root, ["update-ref", "-d", `refs/heads/${work.branch}`, work.head]);
    } else if (ours2 && work.applied) await takeBack(work.folder, work.head, work.snapshot);
    await git(work.root, ["update-ref", "-d", refOf(id)]).catch(() => {
    });
  }
  async received() {
    return await this.deps.store.get(RECEIVED) ?? {};
  }
  async keep(id, entry) {
    await this.note(RECEIVED, id, entry);
  }
  async sent(sessionID, sent) {
    await this.note(SENT, sessionID, sent);
  }
  note(key, id, value) {
    const next = moving.notes.catch(() => {
    }).then(async () => {
      const { [id]: _, ...rest } = await this.deps.store.get(key) ?? {};
      await this.deps.store.set(key, Object.fromEntries([...Object.entries(rest).slice(-500), ...value === null ? [] : [[id, value]]]));
    });
    moving.notes = next;
    return next;
  }
};
var moveMethods = (moves) => ({
  "move.send": ({ session, computer, directory, prompt }) => moves.send(session, computer, directory, prompt),
  "move.places": () => moves.places(),
  "move.look": (input) => moves.look(input),
  "move.receive": (input) => moves.receive(input),
  "move.finish": (input) => moves.finish(input),
  "move.discard": (input) => moves.discard(input),
  "move.holds": (input) => moves.holds(input)
});
function moveTools(ctx, moves) {
  return [{
    name: "computers_move",
    group: "computers",
    description: "Move this session, or another one on this computer, to a linked computer with its conversation and uncommitted changes. Only when the user asks for it. This session moves when your turn ends, so end your turn right after.",
    input: object({ computer: text("The linked computer's name, from the list of computers"), directory: text("The project's folder there, when it can't be found by itself"), session: text("The session's id. Default: this one"), prompt: text("What to go on with there") }, ["computer"]),
    async execute(input, call) {
      const session = input.session ?? call.sessionID;
      const to = await moves.check(session, input.computer, input.directory);
      await assert(ctx, call, "opopencode_computer", [to.computer], { move: session, directory: to.directory, ...input.prompt ? { message: input.prompt } : {} });
      if (session !== call.sessionID) {
        const moved = await moves.send(session, to.computer, input.directory, input.prompt);
        return { content: `Moved to ${moved.computer}, in ${moved.directory} (session ${moved.sessionID}). ${moved.note}`.trim() };
      }
      if (leaving.has(session)) throw new Error("This session already moves when your turn ends. End it now");
      leaving.add(session);
      void (async () => {
        try {
          await moves.ended(session);
          await moves.send(session, to.computer, input.directory, input.prompt);
        } catch (error) {
          await ctx.session.synthetic({ sessionID: session, text: `[This session could not be moved to ${to.computer}: ${said3(error)}. Tell the user.]`, description: `Not moved to ${to.computer}` }).catch(() => {
          });
        } finally {
          leaving.delete(session);
        }
      })();
      return { content: `This session moves to ${to.directory} on ${to.computer} when your turn ends. End it now: reply in one line and make no more tool calls.` };
    }
  }];
}
function ownServer() {
  let found2;
  return async (method, path, body) => {
    found2 ??= findServer().catch((error) => {
      found2 = void 0;
      throw error;
    });
    return ask(await found2, method, path, body, SLOW);
  };
}
async function findServer() {
  const maybe = [];
  const reach = (url) => url.replace("//0.0.0.0", "//127.0.0.1").replace("//[::]", "//[::1]");
  const folder = join8(process.env.XDG_STATE_HOME || join8(homedir9(), ".local", "state"), "opencode");
  for (const file of await readdir(folder).catch(() => [])) {
    if (!/^service.*\.json$/.test(file)) continue;
    const { pid, url, password: password2 } = await readFile4(join8(folder, file), "utf8").then(JSON.parse).catch(() => ({}));
    if (pid === process.pid) maybe.push({ name: "OpenCode", url: reach(url), token: password2 });
  }
  const option = (name) => {
    const at = process.argv.findIndex((each) => each === name || each.startsWith(`${name}=`));
    return at === -1 ? void 0 : process.argv[at].includes("=") ? process.argv[at].slice(name.length + 1) : process.argv[at + 1];
  };
  const password = process.env.OPENCODE_PASSWORD ?? process.env.OPENCODE_SERVER_PASSWORD;
  const host = option("--hostname") ?? "127.0.0.1";
  if (password && option("--port")) maybe.push({ name: "OpenCode", url: reach(`http://${host.includes(":") ? `[${host}]` : host}:${option("--port")}`), token: password });
  for (const each of maybe) if ((await ask(each, "GET", "/api/info", void 0, 5e3).catch(() => null))?.pid === process.pid) return each;
  throw new Error("OPopencode can't reach OpenCode's server on this computer. Run it as `opencode service` or with a port and a password");
}
var moving = globalThis.__opopencode_moving ??= { sessions: /* @__PURE__ */ new Set(), notes: Promise.resolve(), receiving: Promise.resolve() };
var leaving = globalThis.__opopencode_leaving ??= /* @__PURE__ */ new Set();
function alone(work) {
  const next = moving.receiving.catch(() => {
  }).then(work);
  moving.receiving = next;
  return next;
}
var Busy = class extends Error {
};
var said3 = (error) => error instanceof Error ? error.message : String(error);
var far = (computer, method, input, timeout) => plugin(computer, method, input, timeout).catch((error) => {
  throw said3(error).includes("rpc.method_not_found") ? new Error(`OPopencode on ${computer.name} is too old to take sessions. Update it there`) : error;
});
var plain = (value) => Array.isArray(value) ? value.map(plain) : value !== null && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().flatMap((key) => value[key] === void 0 ? [] : [[key, plain(value[key])]])) : value;
var same = (one, other) => JSON.stringify(plain(one)) === JSON.stringify(plain(other));
var markOf2 = (sessions2, choice2) => createHash4("sha256").update(JSON.stringify(plain([sessions2.map((each) => [each.info.id, each.messages, each.news]), choice2 && { auto: choice2.auto, lock: choice2.lock }]))).digest("hex");
function renamed(sessions2) {
  const ids = new Map(sessions2.flatMap(({ info, messages }) => [info.id, ...messages.map((each) => each.id)]).map((id) => {
    const [kind, rest] = [id.slice(0, 4), id.slice(4)];
    return [id, `${kind}${rest.slice(0, 12)}${createHash4("sha256").update(id).update(randomBytes2(16)).digest("hex")}`.slice(0, 30)];
  }));
  return JSON.parse(JSON.stringify(sessions2).replace(/\b(ses|msg)_\w+/g, (id) => ids.get(id) ?? id));
}
function remoteName(url) {
  const scp = /^(?:[^@/\\:]+@)?([^/\\:]{2,}):(?!\/\/)(.+)$/.exec(url.trim());
  const parsed = scp ? null : URL.canParse(url.trim()) ? new URL(url.trim()) : null;
  const [host, path] = scp ? [scp[1], scp[2]] : parsed !== null && parsed.host !== "" ? [parsed.hostname, parsed.pathname] : ["", ""];
  const name = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  return host === "" || name === "" ? null : `${host}/${name}`.toLowerCase();
}
function choose(places2, source, computer) {
  const named = (all2) => all2.filter((each) => each.name.toLowerCase() === source.name.toLowerCase());
  const exact = source.remote === null ? [] : places2.filter((each) => each.remote === source.remote);
  const found2 = exact.length === 0 ? named(places2).filter((each) => source.remote === null || each.remote === null) : exact.length === 1 ? exact : named(exact).length === 1 ? named(exact) : exact;
  if (found2.length === 1) return found2[0];
  const list3 = (found2.length > 0 ? found2 : places2).map((each) => each.directory).join(", ");
  throw new Error(found2.length > 1 ? `${computer} has ${source.name} in several folders. Say which: ${list3}` : `${computer} doesn't have the project ${source.name}. Get it there and open it in OpenCode once, or name a folder. It knows: ${list3 || "none yet"}`);
}
var isHash = (text2) => typeof text2 === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(text2);
var refOf = (id) => `refs/opopencode/${id}`;
var isFolder = (path) => stat2(path).then((found2) => found2.isDirectory(), () => false);
var QUIET2 = ["-c", `core.hooksPath=${devNull}`, "-c", "core.fsmonitor=false", "-c", "core.safecrlf=false", "-c", "core.longpaths=true", "-c", "core.protectNTFS=true", "-c", "core.protectHFS=true", "-c", "gc.auto=0", "-c", "maintenance.auto=false"];
var environment = () => {
  const { GIT_DIR: _, GIT_WORK_TREE: __, GIT_INDEX_FILE: ___, ...rest } = process.env;
  return { ...rest, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_AUTHOR_NAME: "OPopencode", GIT_AUTHOR_EMAIL: "move@localhost", GIT_COMMITTER_NAME: "OPopencode", GIT_COMMITTER_EMAIL: "move@localhost" };
};
var tried = (cwd, args, options = {}) => run("git", [...QUIET2, ...args], { cwd, timeout: 12e4, ...options, env: { ...environment(), ...options.env } });
async function git(cwd, args, options = {}) {
  const ran = await tried(cwd, args, options);
  if (ran.code !== 0) throw new Error(ran.timedOut ? `git ${args[0]} took too long` : `git ${args[0]}: ${(ran.stderr || ran.stdout).trim().slice(0, 1e3) || ran.code}`);
  if (ran.stdout.length >= 4 * 1024 * 1024) throw new Error("There are too many changed files to move. Commit and push them first");
  return ran.stdout.trimEnd();
}
async function temporary(work) {
  const folder = await mkdtemp(join8(tmpdir4(), "opopencode-move-"));
  try {
    return await work(folder);
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => {
    });
  }
}
async function rootOf(directory) {
  return git(directory, ["rev-parse", "--show-toplevel"]).then(resolve7, (error) => {
    if (/not a git repository|must be run in a work tree/.test(said3(error))) return null;
    throw error;
  });
}
async function remoteOf(directory) {
  const urls = (await git(directory, ["config", "--get-regexp", "^remote\\..*\\.url$"]).catch(() => "")).split("\n").map((line) => line.split(" "));
  const url = (urls.find(([key]) => key === "remote.origin.url") ?? urls[0])?.slice(1).join(" ");
  return url ? remoteName(url) : null;
}
var branchOf = async (root) => (await tried(root, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim() || null;
var treeOf = (root, commit) => git(root, ["rev-parse", `${commit}^{tree}`]);
async function unfinished(root) {
  for (const [file, name] of [["MERGE_HEAD", "merge"], ["rebase-merge", "rebase"], ["rebase-apply", "rebase"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"]]) {
    const path = resolve7(root, await git(root, ["rev-parse", "--git-path", file]));
    if (await stat2(path).then(() => true, () => false)) return name;
  }
  return null;
}
async function sourceOf(directory) {
  const root = await isFolder(directory) ? await rootOf(directory) : null;
  if (root === null) return { name: basename5(directory), remote: null, git: null };
  const common = resolve7(root, await git(root, ["rev-parse", "--git-common-dir"]));
  const name = basename5(common) === ".git" ? basename5(dirname6(common)) : basename5(common).replace(/\.git$/, "");
  const shared4 = { name, remote: await remoteOf(root) };
  if ((await tried(root, ["rev-parse", "--verify", "--quiet", "HEAD"])).code !== 0) return { ...shared4, git: null };
  const commits = (await git(root, ["rev-list", "--max-count=2000", "HEAD"])).split("\n");
  return { ...shared4, git: { root, prefix: await git(directory, ["rev-parse", "--show-prefix"]), head: commits[0], branch: await branchOf(root), commits } };
}
async function treesOf(root) {
  return temporary(async (temp) => {
    const own = resolve7(root, await git(root, ["rev-parse", "--git-path", "index"]));
    const env = { GIT_INDEX_FILE: join8(temp, "index") };
    const time2 = await stat2(own).catch(() => null);
    if (time2 !== null) {
      await copyFile(own, env.GIT_INDEX_FILE);
      await utimes(env.GIT_INDEX_FILE, new Date(time2.mtimeMs), new Date(time2.mtimeMs));
    }
    const index = await git(root, ["write-tree"], { env });
    const sizes = await Promise.all([...new Set((await git(root, ["ls-files", "-z", "--others", "--modified", "--exclude-standard"])).split("\0"))].filter(Boolean).map(async (path) => ({ path, size: await lstat(join8(root, path)).then((found2) => found2.isFile() ? found2.size : 0, () => 0) })));
    const total = sizes.reduce((sum, each) => sum + each.size, 0);
    if (total > MOST2) throw new Error(`The changed files are ${Math.round(total / 1024 / 1024)} MB together, and ${MOST2 / 1024 / 1024} MB is the most that can move. The biggest is ${sizes.sort((a, b) => b.size - a.size)[0].path}`);
    await git(root, ["add", "--all"], { env, timeout: SLOW });
    return { files: await git(root, ["write-tree"], { env }), index };
  });
}
async function changesOf(root, from, to) {
  const parts = (await git(root, ["diff-tree", "-r", "-z", "--no-renames", "--raw", "--no-commit-id", from, to])).split("\0");
  const changes = [];
  for (let at = 0; at + 1 < parts.length; at += 2) {
    const [, mode, , , status] = parts[at].split(" ");
    changes.push({ path: parts[at + 1], status, mode });
  }
  return changes;
}
async function pack(source, known, id) {
  const { root, head, branch } = source;
  const busy = await unfinished(root);
  if (busy !== null) throw new Error(`The project is in the middle of a ${busy}. Finish it first`);
  const trees = await treesOf(root);
  const index = await git(root, ["commit-tree", trees.index, "-p", head, "-m", "index"]);
  const snapshot = await git(root, ["commit-tree", trees.files, "-p", head, "-p", index, "-m", "Moved session"]);
  const changes = await changesOf(root, head, snapshot);
  const notes = [];
  const nested = changes.filter((each) => each.mode === "160000").map((each) => each.path);
  if (nested.length > 0) notes.push(`What is inside ${nested.join(", ")} stayed: it is a git project of its own.`);
  if (changes.length > 0) {
    const filters = (await git(root, ["check-attr", "-z", "--stdin", "filter"], { input: changes.filter((each) => each.status !== "D").map((each) => `${each.path}\0`).join("") })).split("\0");
    const large = filters.filter((_, at) => at % 3 === 0 && filters[at + 2] === "lfs");
    if (large.length > 0) throw new Error(`These changed files are in Git LFS, which can't move. Commit and push them first: ${large.join(", ")}`);
  }
  return temporary(async (temp) => {
    const file = join8(temp, "work.bundle");
    await git(root, ["update-ref", refOf(id), snapshot]);
    try {
      await git(root, ["bundle", "create", "--quiet", file, refOf(id), `^${known}`], { timeout: SLOW });
    } finally {
      await git(root, ["update-ref", "-d", refOf(id)]);
    }
    const { size } = await stat2(file);
    if (size > MOST2) throw new Error(`The changes and unpushed commits are ${Math.round(size / 1024 / 1024)} MB, and ${MOST2 / 1024 / 1024} MB is the most that can move. Push the commits first`);
    return { work: { head, branch, snapshot, bundle: (await readFile4(file)).toString("base64") }, notes };
  });
}
var isSafe = (path) => path !== "" && !/[\0\\]/.test(path) && !/^[a-z]:/i.test(path) && path.split("/").every((part) => part !== "" && !/^(\.+|\.git|git~\d+)[. ]*(:.*)?$/i.test(part));
async function isFree(root, paths) {
  const seen = /* @__PURE__ */ new Map();
  const look2 = (path) => {
    const known = seen.get(path) ?? lstat(join8(root, path)).then((found2) => found2.isDirectory() ? "folder" : "other", () => "none");
    seen.set(path, known);
    return known;
  };
  for (const path of paths) {
    const parts = path.split("/");
    for (let depth = 1; depth < parts.length; depth++) if (await look2(parts.slice(0, depth).join("/")) === "other") return false;
    if (await look2(path) !== "none") return false;
  }
  return true;
}
async function apply(folder, head, snapshot) {
  await tried(folder, ["update-index", "-q", "--refresh"]);
  await git(folder, ["read-tree", "-m", "-u", head, snapshot], { timeout: SLOW });
  await git(folder, ["read-tree", "-m", `${snapshot}^2`]);
  await tried(folder, ["update-index", "-q", "--refresh"]);
}
async function takeBack(folder, head, snapshot) {
  const changes = await changesOf(folder, head, snapshot);
  for (const { path, mode } of changes.filter((each) => each.status === "A")) {
    await (mode === "160000" ? rmdir(join8(folder, path)).catch(() => {
    }) : rm(join8(folder, path), { force: true }));
    for (let parent = dirname6(path); parent !== "."; parent = dirname6(parent)) if (!await rmdir(join8(folder, parent)).then(() => true, () => false)) break;
  }
  await git(folder, ["read-tree", "-m", head]);
  await git(folder, ["checkout-index", "--force", "-z", "--stdin"], { input: changes.filter((each) => each.status !== "A").map((each) => `${each.path}\0`).join("") });
  await tried(folder, ["update-index", "-q", "--refresh"]);
}

// src/permissions.ts
import { rmSync as rmSync4 } from "node:fs";
import { homedir as homedir10 } from "node:os";
import { join as join9, resolve as resolve8 } from "node:path";
var shared2 = globalThis.__opopencode_permissions3 ??= { changes: Promise.resolve(), roots: /* @__PURE__ */ new Map(), calls: /* @__PURE__ */ new Map(), listeners: /* @__PURE__ */ new Set() };
var KEY3 = "permissions";
var OFF = { auto: null, lock: false };
var ASKED = /* @__PURE__ */ new Set(["question", "artifact_publish", "handoff"]);
var KNOWN = /* @__PURE__ */ new Set(["read", "glob", "grep", "list", "edit", "shell", "external_directory", "webfetch", "websearch", "subagent", "skill", "todowrite", "question", "execute", "lsp"]);
var ESCAPES = /* @__PURE__ */ new Set(["opencode_session_create", "opencode_session_prompt", "opencode_session_move", "opopencode_computer"]);
var WRITERS = /* @__PURE__ */ new Set(["edit", "write", "patch", "apply_patch"]);
var onChange = (listener) => {
  shared2.listeners.add(listener);
  return () => void shared2.listeners.delete(listener);
};
function permissions(ctx) {
  const cwd = ctx.location.directory;
  const stored = async () => {
    const found2 = await ctx.storage.get(KEY3);
    const last = Object.values(found2?.folders ?? {}).sort((a, b) => b.time - a.time)[0];
    const all2 = { sessions: { ...found2?.sessions }, next: { ...found2?.next ?? { ...last ? { auto: last.auto, lock: last.lock } : OFF, time: Date.now() } } };
    if (found2?.next === void 0 && last) await ctx.storage.set(KEY3, all2);
    return all2;
  };
  const change = (work) => {
    const next = shared2.changes.catch(() => {
    }).then(async () => {
      const all2 = await stored();
      const result = work(all2);
      await ctx.storage.set(KEY3, all2);
      return result;
    });
    shared2.changes = next;
    return next;
  };
  const session = async (id) => {
    const found2 = await ctx.session.get({ sessionID: id });
    return found2?.data ?? found2;
  };
  async function of(sessionID) {
    const all2 = await stored();
    let info = await session(sessionID);
    const at = info?.location?.directory ?? cwd;
    let root = sessionID;
    for (let depth = 0; info?.parentID && depth < 10; depth++) info = await session(root = info.parentID);
    shared2.roots.set(sessionID, root);
    let held2 = all2.sessions[root];
    if (held2 === void 0 && info) {
      const { auto, lock: lock5, time: time2 } = all2.next;
      if ((auto !== null || lock5) && Number(new Date(info.time?.created)) >= time2) {
        const dir = real(info.location?.directory ?? cwd);
        held2 = await change((now) => now.sessions[root] ??= { auto, lock: lock5, dir });
      }
    }
    return { ...held2 ?? { ...OFF, dir: "" }, root, at };
  }
  const anyLocked = async () => {
    const all2 = await stored();
    return [...Object.values(all2.sessions), all2.next].some((each) => each.lock);
  };
  async function file(sessionID, agent) {
    const id = agent ? `agent-${sessionID}` : sessionID;
    try {
      if (!await anyLocked()) return null;
      const held2 = await of(sessionID);
      return write(id, held2.lock ? held2.dir : null, agent);
    } catch (error) {
      rmSync4(join9(sessions, id.replace(/[^\w-]/g, "_")), { force: true });
      throw error;
    }
  }
  function refusal(event, dir, at) {
    const no = (why) => `${why}. "Only write in this project" is on for this chat.`;
    if (event.metadata?.cd) return no("That folder is outside this project");
    if (event.metadata?.automation) return no("Scheduled commands run outside the project lock");
    if (event.action === "opencode_api") return no("OpenCode's own API runs commands outside the project lock");
    if (event.action === "external_directory" && WRITERS.has(shared2.calls.get(event.source?.id) ?? "")) return no("That file is outside this project");
    if (event.action !== "edit") return null;
    let rules2;
    try {
      rules2 = rulesFor(dir, event.sessionID);
    } catch (error) {
      return no(`The project lock could not be readied (${error instanceof Error ? error.message : String(error)})`);
    }
    for (const resource of event.resources) {
      if (/^[\w.-]{2,}:/.test(resource)) return no("That file is on another machine");
      const why = outsideRules(rules2, resolve8(at, resource), [join9(homedir10(), ".opencode", "plan")]);
      if (why !== null) return no(why);
      if (real(resolve8(at, resource)) === rules2.project && !plainWorktrees(dir)) return no("The project's .git leads out of it, so a worktree would be made in another repository");
    }
    if (event.effect !== "deny" && event.agent !== "plan") for (const resource of event.resources) letGo(rules2, resolve8(at, resource));
    return null;
  }
  async function inWorktree(event, held2) {
    const moves = event.action === "opencode_session_move";
    if (!moves && event.action !== "external_directory" || event.metadata?.cd || event.metadata?.automation || event.resources.length === 0) return false;
    try {
      const rules2 = rulesFor(held2.dir, event.sessionID);
      const paths = event.resources.map((each) => each.replace(/[\\/]\*+$/, ""));
      if (paths.some((each) => each === "" || /[*?]|^[a-z]:(?![\\/])|^[\w.-]{2,}:/i.test(each))) return false;
      const full = paths.map((each) => real(resolve8(held2.at, each)));
      if (!moves) return full.every((at) => [rules2.project, ...rules2.worktrees].some((root) => within(at, root)));
      const moved = event.metadata?.input?.sessionID;
      return full.every((each) => movable(rules2, each)) && typeof moved === "string" && (await of(moved)).root === held2.root;
    } catch {
      return false;
    }
  }
  const asked2 = /* @__PURE__ */ new Map();
  async function mustAsk(event) {
    if (event.metadata) {
      event.metadata.required = true;
      return;
    }
    if (event.source?.type !== "tool") return;
    const key = JSON.stringify([event.source.id, event.action, event.resources]);
    let answer = asked2.get(key);
    if (answer === void 0) {
      const exact = event.action === "external_directory" || !event.resources.some((each) => /[*?]/.test(each));
      answer = ctx.permission.assert({
        sessionID: event.sessionID,
        ...event.agent ? { agent: event.agent } : {},
        action: event.action,
        resources: [...event.resources],
        ...exact ? { save: [...event.resources] } : {},
        source: event.source,
        metadata: { required: true, opopencode: true }
      });
      asked2.set(key, answer);
      if (asked2.size > 200) asked2.delete(asked2.keys().next().value);
    }
    try {
      await answer;
    } catch (error) {
      const words = error?.error?.feedback ?? error?.feedback;
      if (typeof words !== "string" || words === "") throw error;
      event.effect = "deny";
      event.message = words;
      return;
    }
    event.effect = "allow";
  }
  async function evaluate(event, risk) {
    if (event.metadata?.askFirst && event.effect === "allow") event.effect = "ask";
    const held2 = await of(event.sessionID);
    let escapes = false;
    let must2 = held2.auto === false;
    if (held2.lock && await inWorktree(event, held2)) {
      if (event.effect === "ask" && !must2 && event.agent !== "plan" && !event.metadata?.askFirst) event.effect = "allow";
    } else if (held2.lock) {
      const why = refusal(event, held2.dir, held2.at);
      if (why !== null) {
        event.effect = "deny";
        event.message = why;
        return;
      }
      escapes = ESCAPES.has(event.action);
      if (!KNOWN.has(event.action) && event.effect !== "deny") {
        event.effect = "ask";
        event.message = "Runs outside this project's write lock.";
        must2 ||= escapes;
      }
    }
    if (event.effect !== "ask") return;
    if (held2.auto && event.agent !== "plan" && !escapes && !ASKED.has(event.action)) {
      event.effect = "allow";
      return;
    }
    const found2 = event.resources.map(risk).find(Boolean);
    if (found2) event.message = found2;
    if (must2) await mustAsk(event);
  }
  async function forget(sessionID) {
    shared2.roots.delete(sessionID);
    if ((await stored()).sessions[sessionID] === void 0) return;
    await change((all2) => {
      delete all2.sessions[sessionID];
    });
    if (!await anyLocked()) release2();
  }
  let looked = 0;
  const folderOf = (input) => real(typeof input.directory === "string" ? input.directory : cwd);
  async function get2(input) {
    const held2 = input.sessionID ? await of(input.sessionID) : (await stored()).next;
    const directory = input.sessionID ? (await session(input.sessionID)).location?.directory ?? cwd : folderOf(input);
    if (unavailable3() !== null && Date.now() - looked > 3e4) {
      looked = Date.now();
      recheck();
    }
    return { auto: held2.auto, lock: held2.lock, problem: useless(directory) };
  }
  async function set({ sessionID, directory, auto, lock: lock5 }) {
    const held2 = sessionID ? await of(sessionID) : null;
    const dir = held2 ? real((await session(held2.root)).location?.directory ?? cwd) : folderOf({ directory });
    if (lock5 === true) {
      recheck();
      const why = useless(dir);
      if (why !== null) throw new Error(why);
      const ids = held2 ? [held2.root, ...[...shared2.roots].filter(([, root]) => root === held2.root).map(([id]) => id)] : [];
      for (const id of new Set(ids)) {
        const found2 = await ctx.permission.list({ sessionID: id });
        if ((found2?.data ?? found2).some((each) => each.action === "shell" || each.action === "external_directory")) throw new Error("This session is waiting for your answer. Answer it first, then switch this on");
      }
    }
    await change((all2) => {
      const own = held2 ? all2.sessions[held2.root] ?? held2 : null;
      const was = own ?? all2.next;
      const next = { auto: auto === void 0 ? was.auto : auto, lock: lock5 ?? was.lock };
      if (held2 && own) all2.sessions[held2.root] = { ...next, dir: own.lock ? own.dir : dir };
      else all2.next = { ...next, time: Date.now() };
    });
    if (await anyLocked()) await Promise.all([...shared2.roots].filter(([, root]) => lock5 === true || root === held2?.root).map(([id]) => file(id).catch(() => {
    })));
    else release2();
    for (const listener of shared2.listeners) listener();
    return get2({ ...sessionID ? { sessionID } : { directory: dir } });
  }
  async function refuseSchedule(event) {
    if (!/^automation\W?_?(create|update)$/.test(event.tool)) return;
    let action = event.input?.action;
    if (typeof action === "string") try {
      action = JSON.parse(action);
    } catch {
      return;
    }
    const to = action?.to?.session;
    if (typeof to !== "string" || to === event.sessionID) return;
    const held2 = await of(event.sessionID);
    if (held2.lock && (await of(to)).root !== held2.root) throw new Error('That session is not held to this project. "Only write in this project" is on for this chat.');
  }
  async function register() {
    await stored();
    await ctx.tool.hook("execute.before", async (event) => {
      await refuseSchedule(event);
      shared2.calls.set(event.id, event.tool);
      if (shared2.calls.size > 500) shared2.calls.delete(shared2.calls.keys().next().value);
      await file(event.sessionID).catch(() => {
      });
    });
    await ctx.tool.hook("execute.after", async (event) => {
      shared2.calls.delete(event.id);
    });
    await ctx.shell.hook("create.before", async (event) => {
      try {
        if (await anyLocked()) wrapShell(event);
      } catch (error) {
        event.shell = join9(base, "write-lock-failed", String(error).slice(0, 80).replace(/[^\w ]/g, ""));
      }
    });
  }
  return {
    register,
    evaluate,
    get: get2,
    set,
    forget,
    /** Whether a session has auto-accept on by its own choice (Antigravity's own mode follows it). */
    auto: async (sessionID) => (await of(sessionID)).auto === true,
    /** The project folder a session is locked to, or null. */
    locked: async (sessionID) => {
      const held2 = await of(sessionID);
      return held2.lock ? held2.dir : null;
    },
    /** The file holding an external agent, or a command of the plugin's own; null when the session is not locked. */
    async holding(sessionID, agent) {
      return (await of(sessionID)).lock ? file(sessionID, agent) : null;
    }
  };
}

// src/projects.ts
import { existsSync as existsSync5 } from "node:fs";
import { stat as stat3 } from "node:fs/promises";
import { homedir as homedir11 } from "node:os";
import { basename as basename6, join as join10, resolve as resolve9 } from "node:path";
var PLAIN_DB = /* @__PURE__ */ new Set(["latest", "dev", "beta", "next", "prod"]);
var AUTO = "projects.autoHidden";
var BUSY = /database is locked|database table is locked|SQLITE_BUSY/i;
function databasePath(env = process.env, channel = "prod") {
  const data = join10(env.XDG_DATA_HOME || join10(homedir11(), ".local", "share"), "opencode");
  if (env.OPENCODE_DB) {
    if (env.OPENCODE_DB === ":memory:") throw new Error("OpenCode is using an in-memory database, so OPopencode can't manage its projects");
    return resolve9(data, env.OPENCODE_DB);
  }
  const plain4 = PLAIN_DB.has(channel) || env.OPENCODE_DISABLE_CHANNEL_DB === "1" || env.OPENCODE_DISABLE_CHANNEL_DB === "true";
  return join10(data, plain4 ? "opencode.db" : `opencode-${channel.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`);
}
async function withDatabase(path, work) {
  if (!existsSync5(path)) throw new Error(`OpenCode's database wasn't found at ${path}`);
  const bun = "bun" in process.versions;
  const module = await (bun ? import("bun:sqlite") : import("node:sqlite"));
  let last;
  for (let attempt = 0; attempt < 20; attempt++) {
    if (attempt > 0) await new Promise((done) => setTimeout(done, Math.min(250, 30 + attempt * 20)));
    const database = bun ? new module.Database(path) : new module.DatabaseSync(path);
    try {
      database.exec("PRAGMA busy_timeout = 100");
      return await work(database);
    } catch (error) {
      last = error;
      const message2 = error instanceof Error ? error.message : String(error);
      if (!BUSY.test(message2) || attempt === 19) throw error;
    } finally {
      database.close();
    }
  }
  throw last;
}
var all = (database, sql, ...params) => ("query" in database ? database.query(sql) : database.prepare(sql)).all(...params);
var get = (database, sql, ...params) => ("query" in database ? database.query(sql) : database.prepare(sql)).get(...params);
var run2 = (database, sql, ...params) => {
  ("query" in database ? database.query(sql) : database.prepare(sql)).run(...params);
};
var label = (row) => row.name || basename6(row.worktree) || row.worktree;
var isInternal = (id) => id === "global" || id.startsWith("scratch-");
var isDir = async (path) => {
  try {
    return (await stat3(path)).isDirectory();
  } catch {
    return false;
  }
};
var lock3 = globalThis.__opopencode_projects ??= { last: Promise.resolve() };
function alone2(work) {
  const next = lock3.last.catch(() => {
  }).then(work);
  lock3.last = next;
  return next;
}
var Projects = class {
  own;
  dbPath;
  store;
  autoHide;
  constructor({ own, dbPath = () => databasePath(), store, autoHide = async () => true }) {
    this.own = own;
    this.dbPath = dbPath;
    this.store = store;
    this.autoHide = autoHide;
  }
  async apiProjects() {
    const found2 = await this.own("GET", "/api/project?archived=true");
    const list3 = Array.isArray(found2) ? found2 : Array.isArray(found2?.data) ? found2.data : [];
    return list3.filter((project) => project && typeof project.id === "string" && !isInternal(project.id));
  }
  async rows() {
    return withDatabase(this.dbPath(), (database) => all(database, `
      select p.id, p.worktree, p.name, p.time_archived, p.time_active,
        (select count(*) from session_v2 s where s.project_id = p.id) as sessions,
        (select count(*) from session_v2 s where s.project_id = p.id and s.time_busy is not null) as active,
        (select count(*) from automation a where a.project_id = p.id) as automations
      from project p
      order by (p.time_archived is not null), p.time_active desc, p.worktree collate nocase
    `));
  }
  /** The database's rows and OpenCode's list, refusing to go on when they disagree. */
  async verified() {
    const [api, rows] = await Promise.all([this.apiProjects(), this.rows()]);
    const known = new Set(rows.map((row) => String(row.id)));
    const missing3 = api.filter((project) => !known.has(String(project.id)));
    if (missing3.length > 0) throw new Error(`OpenCode's project list doesn't match its database at ${this.dbPath()}. Not changing anything`);
    const listed = new Set(api.map((project) => String(project.id)));
    return { api, rows: rows.filter((row) => listed.has(String(row.id))) };
  }
  async list() {
    const { rows } = await this.verified();
    return Promise.all(rows.map(async (row) => ({
      id: String(row.id),
      path: String(row.worktree),
      name: row.name ? String(row.name) : "",
      archived: row.time_archived !== null && row.time_archived !== void 0,
      sessions: Number(row.sessions ?? 0),
      active: Number(row.active ?? 0),
      automations: Number(row.automations ?? 0),
      missing: !await isDir(String(row.worktree)),
      lastUsed: Number(row.time_active ?? 0)
    })));
  }
  notify(id) {
    return this.own("PATCH", `/api/project/${encodeURIComponent(id)}`, {}).then(() => {
    }, () => {
    });
  }
  archive(id, archived) {
    return alone2(async () => {
      if (typeof id !== "string" || id === "") throw new Error("Give the project's id, as projects.list returns it");
      const { rows } = await this.verified();
      if (!rows.some((project) => String(project.id) === id)) throw new Error("That project no longer exists");
      const now = archived ? Date.now() : null;
      await withDatabase(this.dbPath(), (database) => {
        const found2 = get(database, "select id from project where id = ?", id);
        if (!found2) throw new Error("That project isn't in OpenCode's database");
        run2(database, "update project set time_archived = ? where id = ?", now, id);
      });
      await this.notify(id);
      return { id, archived };
    });
  }
  remove(id, options = {}) {
    return alone2(async () => {
      if (typeof id !== "string" || id === "") throw new Error("Give the project's id, as projects.list returns it");
      const { rows } = await this.verified();
      const project = rows.find((row) => String(row.id) === id);
      if (!project) throw new Error("That project no longer exists");
      const name = label(project);
      const sessions2 = await this.sessionIDs(id);
      const automations = await this.automationCount(id);
      if (options.onlyEmpty === true && (sessions2.all.length > 0 || automations > 0)) {
        throw new Error(`\u201C${name}\u201D now has ${sessions2.all.length} session${sessions2.all.length === 1 ? "" : "s"}${automations > 0 ? ` and ${automations} automation${automations === 1 ? "" : "s"}` : ""}. It wasn't deleted`);
      }
      if (automations > 0) throw new Error(`\u201C${name}\u201D still has ${automations} automation${automations === 1 ? "" : "s"}. Remove them first`);
      if (sessions2.all.length > 0) {
        const busyBefore = (await this.own("GET", "/api/session/active")).data ?? {};
        if (sessions2.all.some((sessionID) => sessionID in busyBefore)) throw new Error(`A session in \u201C${name}\u201D is still working. Stop it first`);
        let done = 0;
        for (const sessionID of sessions2.roots) {
          const busy = (await this.own("GET", "/api/session/active")).data ?? {};
          if (sessions2.all.some((each) => each in busy)) throw new Error(`A session in \u201C${name}\u201D started working. Deleted ${done} of ${sessions2.roots.length} sessions; run Delete again when it stops`);
          try {
            await this.own("DELETE", `/api/session/${encodeURIComponent(sessionID)}`);
            done++;
          } catch (error) {
            const message2 = error instanceof Error ? error.message : String(error);
            if (/answered 404\b/.test(message2)) {
              done++;
              continue;
            }
            throw new Error(`Deleted ${done} of ${sessions2.roots.length} sessions before failing: ${message2}. Run Delete again to finish`);
          }
        }
      }
      await withDatabase(this.dbPath(), (database) => {
        database.exec("PRAGMA foreign_keys = ON");
        database.exec("BEGIN IMMEDIATE");
        try {
          const current = get(database, "select id, name, worktree from project where id = ?", id);
          if (!current) throw new Error("That project no longer exists");
          const left2 = all(database, "select id from session_v2 where project_id = ? limit 1", id);
          if (left2.length > 0) throw new Error(`A new session appeared in \u201C${label(current)}\u201D while it was being deleted. Try again`);
          const dependent = all(database, "select id from automation where project_id = ? limit 1", id);
          if (dependent.length > 0) throw new Error(`A new automation appeared in \u201C${label(current)}\u201D while it was being deleted. Try again`);
          run2(database, "delete from project where id = ?", id);
          database.exec("COMMIT");
        } catch (error) {
          database.exec("ROLLBACK");
          throw error;
        }
      });
      return { id, name, sessions: sessions2.all.length };
    });
  }
  /** Hides projects whose folder is gone, and brings them back if the folder returns. Never touches sessions or files. */
  syncMissing() {
    if (!this.store) return Promise.resolve({ hidden: [], shown: [] });
    return alone2(async () => {
      const enabled = await this.autoHide();
      const { api, rows } = await this.verified();
      const rowById = new Map(rows.map((row) => [String(row.id), row]));
      const stored = await this.store.get(AUTO) ?? {};
      const saved = {};
      if (stored && typeof stored === "object") {
        for (const [id, at] of Object.entries(stored)) if (Number.isFinite(Number(at))) saved[id] = Number(at);
      }
      const next = {};
      const updates = [];
      const hidden = [];
      const shown = [];
      for (const [id, at] of Object.entries(saved)) {
        const row = rowById.get(id);
        if (!row) continue;
        const gone = !await isDir(String(row.worktree));
        if (enabled && gone) {
          if (row.time_archived === null || row.time_archived === void 0) {
            const now = Date.now();
            updates.push({ id, value: now });
            next[id] = now;
            hidden.push(id);
          } else if (Number(row.time_archived) === at) {
            next[id] = at;
          }
        } else if (row.time_archived !== null && row.time_archived !== void 0 && Number(row.time_archived) === at) {
          updates.push({ id, value: null });
          shown.push(id);
        }
      }
      if (enabled) {
        for (const project of api) {
          const id = String(project.id);
          if (next[id]) continue;
          const row = rowById.get(id);
          if (!row || row.time_archived !== null && row.time_archived !== void 0) continue;
          if (await isDir(String(row.worktree))) continue;
          const now = Date.now();
          updates.push({ id, value: now });
          next[id] = now;
          hidden.push(id);
        }
      }
      if (updates.length > 0) {
        await withDatabase(this.dbPath(), (database) => {
          database.exec("BEGIN IMMEDIATE");
          try {
            for (const update of updates) run2(database, "update project set time_archived = ? where id = ?", update.value, update.id);
            database.exec("COMMIT");
          } catch (error) {
            database.exec("ROLLBACK");
            throw error;
          }
        });
        for (const update of updates) await this.notify(update.id);
      }
      const normalized = Object.fromEntries(Object.entries(next).sort(([a], [b]) => a.localeCompare(b)));
      const was = Object.fromEntries(Object.entries(saved).sort(([a], [b]) => a.localeCompare(b)));
      if (JSON.stringify(normalized) !== JSON.stringify(was)) await this.store.set(AUTO, normalized);
      return { hidden, shown };
    });
  }
  async automationCount(id) {
    return withDatabase(this.dbPath(), (database) => Number(get(database, "select count(*) as n from automation where project_id = ?", id)?.n ?? 0));
  }
  async sessionIDs(id) {
    return withDatabase(this.dbPath(), (database) => {
      const rows = all(database, "select id, parent_id from session_v2 where project_id = ? order by id", id);
      const ids = rows.map((row) => String(row.id));
      const inProject = new Set(ids);
      return { all: ids, roots: rows.filter((row) => !row.parent_id || !inProject.has(String(row.parent_id))).map((row) => String(row.id)) };
    });
  }
};

// src/snoozed.ts
import { mkdtemp as mkdtemp2, readFile as readFile5, rm as rm2, stat as stat4, writeFile as writeFile3 } from "node:fs/promises";
import { tmpdir as tmpdir5 } from "node:os";
import { basename as basename7, dirname as dirname7, join as join11 } from "node:path";
var MOST3 = 256 * 1024 * 1024;
async function savedAccept(dir) {
  try {
    const saved = (await stateOf(dir, ["settings.v3"]))?.map((row) => JSON.parse(row.value)?.permissions).find(isObject2);
    if (typeof saved?.autoApprove !== "boolean") return null;
    const projects = isObject2(saved.autoApproveProjects) ? saved.autoApproveProjects : {};
    return { on: saved.autoApprove, projects: Object.fromEntries(Object.entries(projects).filter((each) => typeof each[1] === "boolean")) };
  } catch {
    return null;
  }
}
async function savedTabs(dir) {
  const rows = await stateOf(dir, ["tabs", "rune.snoozedTabs", "rune.settings"]);
  try {
    return rows && parse2(rows);
  } catch {
    return null;
  }
}
async function stateOf(dir, keys) {
  if (basename7(dirname7(dir)) !== "plugin-data") return null;
  const database = join11(dir, "..", "..", "opencode.sqlite");
  let folder = "";
  try {
    if ((await stat4(database)).size > MOST3) return null;
    folder = await mkdtemp2(join11(tmpdir5(), "opopencode-"));
    const copy = join11(folder, "app.sqlite");
    await writeFile3(copy, await readFile5(database), { mode: 384 });
    const log = await readFile5(`${database}-wal`).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (log) await writeFile3(`${copy}-wal`, log, { mode: 384 });
    return await query(copy, `select key, value from state where key in (${keys.map((key) => `'${key}'`).join(", ")})`);
  } catch {
    return null;
  } finally {
    if (folder) await rm2(folder, { recursive: true, force: true }).catch(() => {
    });
  }
}
var isObject2 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
function parse2(rows) {
  const values = (key) => rows.filter((row) => row.key === key).map((row) => JSON.parse(row.value));
  const settings = values("rune.settings");
  const strips = values("tabs");
  const away = values("rune.snoozedTabs").filter((list3) => list3 !== null);
  if (settings.length + strips.length === 0) return null;
  if (!settings.every((each) => isObject2(each) && [void 0, true, false].includes(each.snoozeTabs))) return null;
  const tabs = strips.flat();
  const snoozed = away.flat().map((each) => each?.tab);
  const known = (tab) => isObject2(tab) && typeof tab.type === "string" && (tab.type !== "session" || typeof tab.sessionId === "string");
  if (!tabs.every(known) || !snoozed.every((tab) => known(tab) && typeof tab.sessionId === "string")) return null;
  return {
    on: away.length > 0 || settings.some((each) => each.snoozeTabs === true),
    snoozed: snoozed.map((tab) => tab.sessionId),
    tabs: tabs.filter((tab) => tab.type === "session").map((tab) => tab.sessionId)
  };
}
async function query(path, sql) {
  const bun = "bun" in process.versions;
  const module = await (bun ? import("bun:sqlite") : import("node:sqlite"));
  const database = bun ? new module.Database(path) : new module.DatabaseSync(path);
  try {
    return database.prepare(sql).all();
  } finally {
    database.close();
  }
}

// src/settings.ts
var ON_LIMIT = ["wait", "switch", "stop"];
var KEY4 = "settings";
var compactable = (value) => value === null || Number.isInteger(value) && value >= COMPACT_K.least && value <= COMPACT_K.most;
var lock4 = globalThis.__opopencode_settings ??= { last: Promise.resolve() };
var alone3 = (work) => {
  const next = lock4.last.catch(() => {
  }).then(work);
  lock4.last = next;
  return next;
};
var Settings = class {
  store;
  options;
  constructor(store, options = {}) {
    this.store = store;
    this.options = options ?? {};
  }
  async read() {
    const saved = await this.store.get(KEY4) ?? {};
    const fallback = this.options.onLimit === "stop" ? "stop" : "wait";
    return {
      autoHideMissing: saved.autoHideMissing !== false,
      onLimit: ON_LIMIT.includes(saved.onLimit) ? saved.onLimit : fallback,
      backup: typeof saved.backup === "string" ? saved.backup : null,
      showLeft: saved.showLeft === true,
      limitNudge: saved.limitNudge !== false,
      cacheNotice: saved.cacheNotice !== false,
      compactAt: saved.compactAt !== void 0 && compactable(saved.compactAt) ? saved.compactAt : COMPACT_K.usual,
      noCredits: saved.noCredits === true,
      checkDone: saved.checkDone === true
    };
  }
  set(patch) {
    if (patch === null || typeof patch !== "object" || Array.isArray(patch)) throw new Error("Settings have to be an object");
    if ("autoHideMissing" in patch && typeof patch.autoHideMissing !== "boolean") throw new Error("autoHideMissing has to be true or false");
    if ("onLimit" in patch && !ON_LIMIT.includes(patch.onLimit)) throw new Error("onLimit has to be wait, switch or stop");
    if ("backup" in patch && patch.backup !== null && !(typeof patch.backup === "string" && /^[^/\s]+\/\S+$/.test(patch.backup))) throw new Error("backup has to be provider/model, or null");
    if ("showLeft" in patch && typeof patch.showLeft !== "boolean") throw new Error("showLeft has to be true or false");
    if ("limitNudge" in patch && typeof patch.limitNudge !== "boolean") throw new Error("limitNudge has to be true or false");
    if ("cacheNotice" in patch && typeof patch.cacheNotice !== "boolean") throw new Error("cacheNotice has to be true or false");
    if ("noCredits" in patch && typeof patch.noCredits !== "boolean") throw new Error("noCredits has to be true or false");
    if ("checkDone" in patch && typeof patch.checkDone !== "boolean") throw new Error("checkDone has to be true or false");
    if ("compactAt" in patch && !compactable(patch.compactAt)) throw new Error(`The Auto-compact limit has to be a whole number from ${COMPACT_K.least} to ${COMPACT_K.most}, in thousands of tokens`);
    return alone3(async () => {
      const saved = await this.store.get(KEY4) ?? {};
      const next = { ...saved };
      if ("autoHideMissing" in patch) next.autoHideMissing = patch.autoHideMissing;
      if ("onLimit" in patch) next.onLimit = patch.onLimit;
      if ("backup" in patch) next.backup = patch.backup;
      if ("showLeft" in patch) next.showLeft = patch.showLeft;
      if ("limitNudge" in patch) next.limitNudge = patch.limitNudge;
      if ("cacheNotice" in patch) next.cacheNotice = patch.cacheNotice;
      if ("noCredits" in patch) next.noCredits = patch.noCredits;
      if ("checkDone" in patch) next.checkDone = patch.checkDone;
      if ("compactAt" in patch) next.compactAt = patch.compactAt;
      await this.store.set(KEY4, next);
      return this.read();
    });
  }
};

// src/window.ts
import { lstat as lstat2, mkdir as mkdir3, readdir as readdir2, readFile as readFile6, rm as rm3, stat as stat5, writeFile as writeFile4 } from "node:fs/promises";
import { basename as basename8, dirname as dirname8, join as join12 } from "node:path";
import { fileURLToPath as fileURLToPath4 } from "node:url";
var ID = "opopencode";
var exists = (path) => stat5(path).then(() => true, () => false);
async function filesOf(folder) {
  const entries = await readdir2(folder, { recursive: true, withFileTypes: true }).catch(() => []);
  return new Map(await Promise.all(entries.filter((each) => each.isFile()).map(async (each) => {
    const path = join12(each.parentPath, each.name);
    return [path.slice(folder.length + 1).replaceAll("\\", "/"), await readFile6(path)];
  })));
}
async function installWindow(dir, from = fileURLToPath4(new URL("../gui", import.meta.url))) {
  if (basename8(dir) !== ID || basename8(dirname8(dir)) !== "plugin-data") return null;
  const data = dirname8(dirname8(dir));
  if (!await exists(join12(data, "opencode.sqlite"))) return null;
  const to = join12(data, "plugins", ID);
  const before = await lstat2(to).catch(() => null);
  if (before?.isSymbolicLink()) return "same";
  const [wanted2, there] = [await filesOf(from), await filesOf(to)];
  if (!wanted2.has("plugin.toml")) return null;
  const changed = [...wanted2].filter(([name, bytes]) => !there.get(name)?.equals(bytes));
  const extra = [...there.keys()].filter((name) => !wanted2.has(name));
  if (changed.length + extra.length === 0) return "same";
  for (const [name, bytes] of changed.sort(([a], [b]) => Number(a === "plugin.toml") - Number(b === "plugin.toml"))) {
    await mkdir3(dirname8(join12(to, name)), { recursive: true });
    await writeFile4(join12(to, name), bytes);
  }
  for (const name of extra) await rm3(join12(to, name), { force: true });
  return before === null ? "new" : "changed";
}

// src/skills.ts
import { createHash as createHash6, randomUUID as randomUUID6 } from "node:crypto";
import { lstat as lstat4, mkdir as mkdir5, readFile as readFile8, readdir as readdir4, rename as rename3, rm as rm5, stat as stat7, writeFile as writeFile6 } from "node:fs/promises";
import { homedir as homedir13 } from "node:os";
import { basename as basename10, dirname as dirname10, isAbsolute as isAbsolute3, join as join14, relative as relative6, resolve as resolve10, sep as sep3 } from "node:path";

// src/sync.ts
import { createHash as createHash5, randomUUID as randomUUID5 } from "node:crypto";
import { chmod as chmod2, copyFile as copyFile2, lstat as lstat3, mkdir as mkdir4, readdir as readdir3, readFile as readFile7, rename as rename2, rm as rm4, rmdir as rmdir2, stat as stat6, writeFile as writeFile5 } from "node:fs/promises";
import { homedir as homedir12 } from "node:os";
import { basename as basename9, dirname as dirname9, join as join13 } from "node:path";
import { isDeepStrictEqual } from "node:util";
var META = ".opopencode-skill.json";
var MAX_FILE2 = 1024 * 1024;
var MAX_ITEM = 4 * MAX_FILE2;
var MAX_ENTRIES = 300;
var NONE = { changed: [], deleted: [], kept: [], skipped: [], missing: [] };
var newer2 = (item2, than) => than === void 0 || item2.time > than.time || item2.time === than.time && item2.origin > than.origin;
var after2 = (before, time2 = 0) => Math.max(time2 > before ? Math.min(time2, Date.now()) : Date.now(), before + 1);
var HIDDEN = /* @__PURE__ */ Symbol("hidden");
var OWN = /* @__PURE__ */ new Set(["shell"]);
var plain2 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var isPlugins = (path) => path.length === 1 && (path[0] === "plugins" || path[0] === "plugin");
var pluginName = (entry) => String(Array.isArray(entry) ? entry[0] : plain2(entry) ? entry.package : entry);
var isLocalPlugin = (entry) => /^-?(file:|[.~/\\]|[a-z]:[\\/])/i.test(pluginName(entry));
var SECRET_WORD = "(key|token|secret|password|passwd|passphrase|authorization|credentials?|cookie)";
var SECRET_NAME = new RegExp(`(^|[_\\-. ])(${SECRET_WORD}|auth|secrets|apikey)$`, "i");
var SECRET_FLAG = new RegExp(`^--?[\\w-]*(${SECRET_WORD}|auth|header|env)$|^-[He]$`, "i");
var KNOWN_KEY = /\b(sk-(?=[\w-]*\d)[\w-]{20,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{20,}|xox[a-z]-[\w-]{10,}|AKIA[A-Z0-9]{16}|AIza[\w-]{30,}|ya29\.[\w-]{20,}|hf_\w{20,}|npm_[A-Za-z\d]{30,}|eyJ[\w-]{10,}\.eyJ[\w-]{10,})|-----BEGIN [A-Z ]*PRIVATE KEY/;
var looksSecret = (text2) => KNOWN_KEY.test(text2) || /^(bearer|basic)\s|\b(bearer\s+[\w.-]{16}|authorization:)/i.test(text2) || /https?:\/\/[^/\s@]+@|:\/\/[^/\s:@]*:[^/\s@]+@/.test(text2) || new RegExp(`${SECRET_WORD}\\w*=\\S`, "i").test(text2) || /^--?[\w-]*(auth|header|env)=\S/i.test(text2) || (text2.match(/[\w+=-]{32,}/g) ?? []).some((run3) => /\d/.test(run3) && (/^[\da-f-]+$/i.test(run3) || /[a-z]/.test(run3) && /[A-Z]/.test(run3)));
var LITERALS = [
  /(?:api|access|private|secret)[_-]?key["']?\s*[=:]\s*["']?([^\s"'`,;)]{8,})/gi,
  /(?:token|secret|password|passwd|passphrase)["']?\s*[=:]\s*["']?([^\s"'`,;)]{8,})/gi,
  /--[\w-]*(?:token|secret|password|api-?key)[ =]["']?([^\s"'`,;)]{8,})/gi,
  /\bBearer\s+([\w.+/=-]{16,})/gi,
  /\b[a-z][\w+.-]*:\/\/[^/\s:@"'`]+:([^/\s@"'`]{6,})@/gi
];
var real3 = (value) => /\d/.test(value) && /[a-z]/i.test(value) && !/^[$<{[%*~./\\]|[(\[{]|\.\.|x{4}|\*{3}|example|your|change.?me|^(my|test)?(pass(word)?|secret|token)\d{0,4}$|^[a-z_]\w*(\.[a-z_]\w*)+$/i.test(value);
var leaks = (text2) => KNOWN_KEY.test(text2) || LITERALS.some((pattern) => [...text2.matchAll(pattern)].some((match) => real3(match[1])));
var secretName = (name) => SECRET_NAME.test(name.replace(/([a-z\d])([A-Z])/g, "$1_$2"));
function share(key, value) {
  const held2 = [];
  if (OWN.has(key)) return { value: HIDDEN, held: held2 };
  const walk = (node, path) => {
    const before = held2.length;
    const hide = () => {
      held2.length = before;
      return HIDDEN;
    };
    if (typeof node === "string") return looksSecret(node) ? HIDDEN : node;
    if (Array.isArray(node)) {
      if (isPlugins(path)) return node.flatMap((entry, at) => {
        const inside = [...path, pluginName(entry)];
        const from = held2.length;
        const shared5 = isLocalPlugin(entry) ? HIDDEN : walk(entry, inside);
        if (shared5 !== HIDDEN && (plain2(entry) ? shared5.package === entry.package : held2.length === from)) return [shared5];
        held2.length = from;
        held2.push({ path: inside, value: entry, whole: true, at });
        return [];
      });
      const shared4 = node.map((each, at) => at > 0 && typeof node[at - 1] === "string" && SECRET_FLAG.test(node[at - 1]) ? HIDDEN : walk(each, [...path, String(at)]));
      return shared4.includes(HIDDEN) || held2.length > before ? hide() : shared4;
    }
    if (!plain2(node)) return node;
    const entries = [];
    for (const [name, child2] of Object.entries(node)) {
      const inside = [...path, name];
      const secret = plain2(child2) ? /^(env|environment|headers|auth|credentials?|secrets)$/i.test(name) && Object.keys(child2).length > 0 : secretName(name) && child2 !== "" && child2 !== null && typeof child2 !== "boolean";
      const shared4 = secret ? HIDDEN : walk(child2, inside);
      if (shared4 !== HIDDEN) {
        entries.push([name, shared4]);
        continue;
      }
      if (path[0] === "mcp" && path.length > 1 && (name === "command" || name === "url")) return hide();
      held2.push({ path: inside, value: child2, whole: path[0] === "mcp" && plain2(child2) && ("command" in child2 || "url" in child2) });
    }
    return Object.fromEntries(entries);
  };
  return { value: walk(value, [key]), held: held2 };
}
var child = (node, name) => Array.isArray(node) ? node.find((entry) => pluginName(entry) === name) : plain2(node) && Object.hasOwn(node, name) ? node[name] : void 0;
var find = (config, path) => path.reduce(child, config);
function restore(value, held2) {
  const result = structuredClone(value);
  for (const { path, value: own, whole, at } of held2) {
    let node = result;
    for (const name2 of path.slice(1, -1)) {
      if (whole && plain2(node) && !Object.hasOwn(node, name2)) node[name2] = {};
      node = child(node, name2);
    }
    const name = path.at(-1);
    if (Array.isArray(node)) node.splice(Math.min(at ?? node.length, node.length), 0, own);
    else if (plain2(node)) node[name] = own;
  }
  return result;
}
function union(older, recent, top = false) {
  if (plain2(older) && plain2(recent)) return Object.fromEntries([.../* @__PURE__ */ new Set([...Object.keys(older), ...Object.keys(recent)])].map((name) => [name, !Object.hasOwn(recent, name) ? older[name] : !Object.hasOwn(older, name) ? recent[name] : union(older[name], recent[name])]));
  if (top && Array.isArray(older) && Array.isArray(recent)) return [...recent, ...older.filter((entry) => child(recent, pluginName(entry)) === void 0)];
  return recent;
}
var hollow = (value) => typeof value === "object" && value !== null && Object.values(value).every(hollow);
var blank = (text2) => text2.replace(/^\uFEFF/, " ").replace(/"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (part) => part.startsWith('"') ? part : part.replace(/[^\r\n]/g, " "));
function parseJsonc(text2) {
  const value = JSON.parse(blank(text2).replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, (part) => part === "," ? " " : part));
  if (!plain2(value)) throw new Error("The config is not an object");
  return value;
}
function spans(text2) {
  const clean = blank(text2);
  const all2 = [];
  let depth = 0;
  let open = null;
  let close = -1;
  const finish = (at, comma) => {
    if (open === null) return;
    all2.push({ ...open, end: open.value + clean.slice(open.value, at).trimEnd().length, comma });
    open = null;
  };
  for (const { 0: part, index } of clean.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],:]/g)) {
    if (part === "{" || part === "[") depth++;
    else if (part === "}" || part === "]") {
      if (--depth === 0) {
        finish(index, -1);
        close = index;
      }
    } else if (depth !== 1) continue;
    else if (part === ",") finish(index, index);
    else if (part === ":" && open !== null) open.value = index + 1 + clean.slice(index + 1).search(/\S/);
    else if (open === null) open = { name: JSON.parse(part), start: index, value: 0, end: 0, comma: -1 };
  }
  return { all: all2, close };
}
function editJsonc(text2, key, value) {
  const expected = parseJsonc(text2);
  const line = text2.includes("\r\n") ? "\r\n" : "\n";
  const indent = /\n([ \t]+)"/.exec(text2)?.[1] ?? "  ";
  const body = JSON.stringify(value, null, indent)?.replaceAll("\n", `${line}${indent}`);
  const { all: all2, close } = spans(text2);
  const at = all2.findLastIndex((span) => span.name === key);
  const found2 = all2[at];
  let result;
  if (value !== void 0) {
    const last = all2.at(-1);
    if (found2 !== void 0) result = text2.slice(0, found2.value) + body + text2.slice(found2.end);
    else {
      const comma = last !== void 0 && last.comma < 0;
      const from = last === void 0 ? close : last.end;
      const between = text2.slice(from, close).trimEnd();
      result = `${text2.slice(0, from)}${comma ? "," : ""}${between}${line}${indent}${JSON.stringify(key)}: ${body}${line}${text2.slice(close)}`;
    }
    Object.defineProperty(expected, key, { value, enumerable: true, configurable: true, writable: true });
  } else {
    if (found2 === void 0) return text2;
    const previous = all2[at - 1];
    const end = found2.comma < 0 ? found2.end : found2.comma + 1;
    const head = found2.comma < 0 && previous !== void 0 ? text2.slice(0, previous.comma) + text2.slice(previous.comma + 1, found2.start) : text2.slice(0, found2.start);
    const alone4 = /\n[ \t]*$/.test(head) && /^[ \t]*\r?\n/.test(text2.slice(end));
    result = alone4 ? head.replace(/[ \t]*$/, "") + text2.slice(end).replace(/^[ \t]*\r?\n/, "") : head + text2.slice(end);
    delete expected[key];
    if (all2.filter((span) => span.name === key).length > 1) return editJsonc(result, key, void 0);
  }
  if (!isDeepStrictEqual(parseJsonc(result), expected)) throw new Error(`Couldn't change ${key} in the config safely`);
  return result;
}
var digest2 = (...parts) => {
  const hash = createHash5("sha256");
  for (const part of parts) hash.update(part).update("\0");
  return hash.digest("hex");
};
var sorted = (value) => Array.isArray(value) ? value.map(sorted) : plain2(value) ? Object.fromEntries(Object.keys(value).sort().map((name) => [name, sorted(value[name])])) : value;
var hashValue = (value) => digest2(JSON.stringify(sorted(value)));
var byName = (a, b) => a < b ? -1 : a > b ? 1 : 0;
var hashFiles = (files) => digest2(...Object.keys(files).sort(byName).flatMap((name) => [name, digest2(files[name])]));
var missing2 = (error) => error.code === "ENOENT";
var ifMissing = (value) => (error) => {
  if (missing2(error)) return value;
  throw error;
};
var safeName = (name) => name.length <= 200 && !/^\.{1,2}$|[\\/:*?"<>|\u0000-\u001f]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name) && name !== "";
var safePath = (path) => path.length <= 400 && path.split("/").every(safeName);
var PRIVATE_FILE = /^(\.env.*|.*\.(pem|key|p12|pfx)|credentials?(\..*)?|auth\.json|\.npmrc|\.netrc|id_(rsa|ed25519|ecdsa).*|\.ds_store|thumbs\.db|\.opopencode-.*)$/i;
var PRIVATE_FOLDER = /^(\.git|node_modules|__pycache__|\.venv)$/i;
var RECORD = /^skills\/[^/]+\/\.opopencode-skill\.json$/;
var isPrivate2 = (path) => {
  if (RECORD.test(path)) return false;
  const names = path.split("/");
  return PRIVATE_FILE.test(names.pop()) || names.some((name) => PRIVATE_FOLDER.test(name));
};
var FILE_KEY = /^(AGENTS\.md|(agents?|commands?)\/.+\.md|skills\/[^/]+\.md|skills\/[^/]+\/\.opopencode-skill\.json)$/;
function validKey(key) {
  const [, kind, name] = /^(skill|file|config)\/([\s\S]+)$/.exec(key) ?? [];
  if (kind === "skill") return safeName(name) && !name.startsWith(".") && !PRIVATE_FOLDER.test(name);
  if (kind === "file") return (!RECORD.test(name) || validKey(`skill/${name.split("/")[1]}`)) && FILE_KEY.test(name) && safePath(name) && !isPrivate2(name);
  return kind === "config" && name.length <= 100 && name !== "__proto__";
}
async function guard(root, path) {
  let at = root;
  for (const name of path.split("/")) {
    at = join13(at, name);
    if ((await lstat3(at).catch(ifMissing(null)))?.isSymbolicLink()) throw new Error(`${path} goes through a link`);
  }
}
async function writeAtomic(path, content, mode) {
  await mkdir4(dirname9(path), { recursive: true });
  const temporary2 = join13(dirname9(path), `.opopencode-${randomUUID5()}.tmp`);
  try {
    const old = (await stat6(path).catch(ifMissing(null)))?.mode;
    await writeFile5(temporary2, content, { mode: mode ?? 420 });
    if (old !== void 0) await chmod2(temporary2, old);
    for (let tries = 0; ; tries++) {
      try {
        await rename2(temporary2, path);
        return;
      } catch (error) {
        if (tries === 10 || !["EPERM", "EBUSY", "EACCES"].includes(error.code ?? "")) throw error;
        await new Promise((resolve11) => setTimeout(resolve11, 50));
      }
    }
  } finally {
    await rm4(temporary2, { force: true });
  }
}
var running = globalThis.__opopencode_sync ??= { locks: /* @__PURE__ */ new Map(), owners: /* @__PURE__ */ new Set(), syncs: /* @__PURE__ */ new Map(), last: /* @__PURE__ */ new Map() };
async function describes(folder, record) {
  try {
    const { files } = JSON.parse(String(record));
    return plain2(files) && matchesInstalled(folder, files);
  } catch {
    return false;
  }
}
var Sync = class {
  config;
  data;
  ask;
  /** `config` is OpenCode's config folder and `data` is the plugin's own, for its records and backups. */
  constructor(config = configFolder(), data = join13(process.env.XDG_DATA_HOME || join13(homedir12(), ".local", "share"), "opencode", "opopencode"), ask2 = plugin) {
    this.config = config;
    this.data = data;
    this.ask = ask2;
  }
  /** What this computer has, with when and where each thing last changed. */
  state() {
    return this.alone(async () => {
      const saved = await this.load();
      const scan2 = await this.scan();
      await this.record(saved, scan2);
      const items = Object.fromEntries(Object.entries(saved.items).filter(([key]) => !saved.pending.includes(key) && (saved.items[key].deleted && !scan2.skipped.has(key) || scan2.found.has(key))).map(([key, { seen: _, ...item2 }]) => [key, { ...item2, ...scan2.found.get(key)?.left?.length ? { left: scan2.found.get(key).left } : {} }]));
      return { id: saved.id, met: saved.met, items, skipped: [...scan2.skipped].map(([key, why]) => ({ key, why })) };
    });
  }
  content(keys) {
    return this.alone(async () => {
      const { found: found2 } = await this.scan();
      return Object.fromEntries(keys.flatMap((key) => found2.has(key) ? [[key, found2.get(key).content()]] : []));
    });
  }
  /** Takes what is newer in another computer's state. Safe to repeat. `more` says that state isn't all of it yet. */
  apply(input, contents = {}, more = false) {
    return this.alone(async () => {
      const theirs = checked(input);
      const saved = await this.load();
      if (theirs.id === saved.id) throw new Error("That is this same computer");
      const scan2 = await this.scan();
      await this.record(saved, scan2);
      const first2 = !saved.met.includes(theirs.id);
      const report = { changed: [], deleted: [], kept: [], skipped: [], missing: [] };
      const backup = join13(this.data, "backups", `${(/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-")}-${randomUUID5().slice(0, 4)}`);
      let partial = more || scan2.config === null || theirs.skipped.some((each) => each.key === "config");
      const edits = /* @__PURE__ */ new Map();
      for (const [key, { left: left2 = [], ...item2 }] of Object.entries(theirs.items).sort(([a], [b]) => Number(RECORD.test(a.slice(5))) - Number(RECORD.test(b.slice(5))))) {
        const mine = saved.items[key];
        const here = scan2.found.get(key);
        const name = key.slice(key.indexOf("/") + 1);
        const isConfig = key.startsWith("config/");
        const skip = (why) => report.skipped.push({ key, why });
        try {
          if (here !== void 0 && !item2.deleted && item2.hash === mine?.hash) {
            if (newer2(item2, mine)) saved.items[key] = { ...item2, ...mine.seen === void 0 ? {} : { seen: mine.seen } };
            continue;
          }
          const joins = first2 && isConfig && here !== void 0 && !item2.deleted;
          if (!newer2(item2, mine) && !joins) continue;
          const why = scan2.skipped.get(key) ?? (isConfig && scan2.config === null ? "this computer's config can't be read" : void 0);
          if (why !== void 0) {
            skip(why);
            continue;
          }
          if (isConfig && OWN.has(name)) {
            skip("each computer has its own");
            continue;
          }
          if (item2.deleted) {
            if (here === void 0) {
              saved.items[key] = item2;
              continue;
            }
            if (first2) {
              saved.items[key] = { hash: here.hash, size: here.size, deleted: false, time: after2(item2.time), origin: saved.id };
              report.kept.push(key);
              continue;
            }
            if (isConfig) {
              this.editConfig(scan2.config, name, void 0, []);
              edits.set(key, item2);
              continue;
            }
            if (await this.replace(saved, key, here.hash, backup, {})) {
              this.end(saved, key, item2);
              report.deleted.push(key);
            } else skip("it changed during the sync");
            continue;
          }
          const content = contents[key];
          if (content === void 0) {
            partial ||= isConfig;
            continue;
          }
          if (isConfig) {
            const arrived = share(name, content);
            if (arrived.value === HIDDEN || arrived.held.length > 0) {
              skip("what arrived holds a secret or a local path");
              continue;
            }
            const local = here?.content();
            const value = !joins ? content : newer2(item2, mine) ? union(local, content, isPlugins([name])) : union(content, local, isPlugins([name]));
            const seen = this.editConfig(scan2.config, name, value, left2);
            if (joins && seen !== item2.hash && (hashValue(value) !== item2.hash || !newer2(item2, mine))) edits.set(key, { ...item2, hash: seen, time: after2(Math.max(item2.time, mine.time)), origin: saved.id });
            else edits.set(key, { ...newer2(item2, mine) ? item2 : mine, ...seen === item2.hash ? {} : { seen } });
            continue;
          }
          const files = decode(key, content);
          if (hashFiles(files) !== item2.hash) {
            skip("it changed on the way");
            continue;
          }
          if (RECORD.test(name) && !await describes(join13(this.config, dirname9(name)), files[""])) continue;
          if (await this.replace(saved, key, here?.hash, backup, files)) {
            this.end(saved, key, item2);
            report.changed.push(key);
          } else skip("it changed during the sync");
        } catch (error) {
          partial ||= isConfig;
          skip(error instanceof Error ? error.message : String(error));
        }
      }
      const written = await this.writeConfig((scan2.config ?? []).filter((file) => file.text !== file.original), backup);
      if (!written) report.skipped.push({ key: "config", why: "the config changed during the sync" });
      else for (const [key, item2] of edits) {
        saved.items[key] = item2;
        report[item2.deleted ? "deleted" : "changed"].push(key);
      }
      if (first2 && written && !partial) saved.met.push(theirs.id);
      await this.save(saved);
      const config = Object.assign({}, ...(scan2.config ?? []).map((file) => parseJsonc(file.text)));
      report.missing = Object.values(theirs.items).flatMap((item2) => item2.deleted ? [] : item2.left ?? []).filter(({ path }) => find(config, path) === void 0).map(({ path }) => path.join("."));
      return report;
    });
  }
  /** Brings this computer and a linked one to the same state, both ways, so one link is enough. */
  run(computer) {
    const busy = running.syncs.get(computer.url);
    if (busy !== void 0) return busy;
    const run3 = this.both(computer).then(
      (report) => {
        running.last.set(computer.name, { at: Date.now(), ...report });
        return report;
      },
      (error) => {
        running.last.set(computer.name, { at: Date.now(), error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    ).finally(() => running.syncs.delete(computer.url));
    running.syncs.set(computer.url, run3);
    return run3;
  }
  /** How the last round with each computer went, by its name. */
  status() {
    return Object.fromEntries(running.last);
  }
  /** Syncs with every linked computer now and then. Each open project folder runs the plugin; they share one timer. */
  start(computers, every = 6e4) {
    const round = async () => {
      for (const computer of await computers()) await this.run(computer).catch(() => {
      });
    };
    running.owners.add(round);
    running.timer ??= setInterval(() => void [...running.owners].at(-1)?.().catch(() => {
    }), every).unref();
    return () => {
      running.owners.delete(round);
      if (running.owners.size === 0) {
        clearInterval(running.timer);
        delete running.timer;
      }
    };
  }
  async both(computer) {
    const theirs = checked(await this.ask(computer, "sync.state"));
    const mine = await this.state();
    const contents = {};
    for (const keys of batches(wanted(theirs.items, mine.items, !mine.met.includes(theirs.id)), theirs.items)) Object.assign(contents, await this.ask(computer, "sync.content", { keys }, 6e4));
    const received = await this.apply(theirs, contents);
    const now = await this.state();
    const news = Object.keys(now.items).filter((key) => newer2(now.items[key], theirs.items[key]) || now.items[key].left !== void 0);
    const refused = (key) => theirs.skipped.some((each) => each.key === key || each.key === "config" && key.startsWith("config/"));
    const heavy = wanted(now.items, theirs.items, !theirs.met.includes(now.id)).filter((key) => !refused(key));
    const light = news.filter((key) => !heavy.includes(key) && !refused(key));
    const calls = [...light.length > 0 || !theirs.met.includes(now.id) ? [{ keys: light, full: false }] : [], ...batches(heavy, now.items).map((keys) => ({ keys, full: true }))];
    const unread = now.skipped.filter((each) => each.key === "config");
    const answers2 = [];
    for (const [at, { keys, full }] of calls.entries()) {
      const state = { ...now, skipped: unread, items: Object.fromEntries(keys.map((key) => [key, now.items[key]])) };
      answers2.push(await this.ask(computer, "sync.receive", { state, contents: full ? await this.content(keys) : {}, more: at < calls.length - 1 }, 6e4));
    }
    const sent = answers2.reduce((all2, each) => ({ changed: [...all2.changed, ...each.changed], deleted: [...all2.deleted, ...each.deleted], kept: [...all2.kept, ...each.kept], skipped: [...all2.skipped, ...each.skipped], missing: [.../* @__PURE__ */ new Set([...all2.missing, ...each.missing])] }), NONE);
    const stayed = /* @__PURE__ */ new Map();
    const note = (list3, where) => {
      for (const { key, why } of list3) if (!stayed.has(key) && !(RECORD.test(key.slice(5)) && stayed.has(`skill/${key.split("/")[2]}`))) stayed.set(key, { key, why: where === "" ? why : `${why} (${where})` });
    };
    note(now.skipped, "");
    note(theirs.skipped, `on ${computer.name}`);
    note(received.skipped, "");
    note(sent.skipped, `on ${computer.name}`);
    return { received, sent, skipped: [...stayed.values()] };
  }
  // One at a time per data folder, however many project folders have the plugin open.
  alone(work) {
    const next = (running.locks.get(this.data) ?? Promise.resolve()).catch(() => {
    }).then(work);
    running.locks.set(this.data, next);
    return next;
  }
  async load() {
    const text2 = await readFile7(join13(this.data, "sync.json"), "utf8").catch(ifMissing(null));
    try {
      if (text2 !== null) return JSON.parse(text2);
    } catch {
    }
    return { id: randomUUID5(), met: [], items: {}, pending: [] };
  }
  save(saved) {
    return writeAtomic(join13(this.data, "sync.json"), JSON.stringify(saved), 384);
  }
  /** Backs an item up and rewrites it, unless the user changed it since the round looked. */
  async replace(saved, key, seen, backup, files) {
    const pending = saved.pending.includes(key);
    if (!pending) saved.pending.push(key);
    await this.save(saved);
    await this.keep(backup, key);
    const now = await this.look(saved, key);
    if (now.found.get(key)?.hash !== seen || now.skipped.has(key)) {
      if (!pending) saved.pending = saved.pending.filter((each) => each !== key);
      return false;
    }
    await this.writeFiles(key, files);
    return true;
  }
  end(saved, key, item2) {
    saved.items[key] = item2;
    saved.pending = saved.pending.filter((each) => each !== key);
  }
  /** Notes what the user changed since the last look. */
  async record(saved, { found: found2, skipped, hollow: empty, config, gone }) {
    for (const key of [...saved.pending]) {
      if (found2.has(key) || skipped.has(key) || gone) continue;
      delete saved.items[key];
      saved.pending = saved.pending.filter((each) => each !== key);
    }
    if (gone) {
      for (const [key, old] of Object.entries(saved.items)) if (!old.deleted) delete saved.items[key];
    }
    for (const [key, { hash, mtime, size }] of found2) {
      const old = saved.items[key];
      if (saved.pending.includes(key) || old !== void 0 && !old.deleted && (old.seen ?? old.hash) === hash) continue;
      saved.items[key] = { hash, size, deleted: false, origin: saved.id, time: old === void 0 ? Math.min(Math.round(mtime), Date.now()) : after2(old.time, Math.round(mtime)) };
    }
    for (const [key, old] of Object.entries(saved.items)) {
      if (old.deleted || found2.has(key) || saved.pending.includes(key) || skipped.has(key) || empty.has(key) || key.startsWith("config/") && config === null) continue;
      saved.items[key] = { hash: "", size: 0, deleted: true, origin: saved.id, time: after2(old.time) };
    }
    await this.save(saved);
  }
  async scan() {
    const scan2 = await this.blank();
    const saved = await this.load();
    await this.addFile(scan2, "AGENTS.md");
    for (const folder of ["agent", "agents", "command", "commands"]) {
      const walk = async (path) => {
        const info = await lstat3(join13(this.config, path)).catch(ifMissing(null));
        if (info?.isSymbolicLink()) {
          for (const key of [`file/${path}`, ...Object.keys(saved.items).filter((each) => each.startsWith(`file/${path}/`))]) scan2.skipped.set(key, "its folder is a link");
          return;
        }
        if (!info?.isDirectory()) return this.addFile(scan2, path);
        for (const entry of await readdir3(join13(this.config, path))) await walk(`${path}/${entry}`);
      };
      await walk(folder);
    }
    const skills = join13(this.config, "skills");
    if ((await lstat3(skills).catch(ifMissing(null)))?.isSymbolicLink()) for (const key of ["skill/*", ...Object.keys(saved.items).filter((each) => /^(skill|file\/skills)\//.test(each))]) scan2.skipped.set(key, "the skills folder is a link");
    else for (const entry of await readdir3(skills, { withFileTypes: true }).catch(ifMissing([]))) {
      const key = `skill/${entry.name}`;
      if (entry.isFile()) {
        await this.addFile(scan2, `skills/${entry.name}`);
        continue;
      }
      if (!validKey(key)) continue;
      const record = `skills/${entry.name}/${META}`;
      if (entry.isSymbolicLink()) {
        for (const each of [key, `file/${record}`]) scan2.skipped.set(each, "it is a link");
        continue;
      }
      await this.addSkill(scan2, entry.name);
      const why = scan2.skipped.get(key);
      if (scan2.found.has(key)) await this.addFile(scan2, record);
      else if (why !== void 0) scan2.skipped.set(`file/${record}`, why);
      else scan2.hollow.add(`file/${record}`);
    }
    await this.scanConfig(scan2, saved);
    return scan2;
  }
  async blank() {
    return { found: /* @__PURE__ */ new Map(), skipped: /* @__PURE__ */ new Map(), hollow: /* @__PURE__ */ new Set(), config: null, gone: await stat6(this.config).catch(ifMissing(null)) === null };
  }
  /** One file or skill, looked at again. */
  async look(saved, key) {
    const scan2 = await this.blank();
    if (key.startsWith("file/")) await this.addFile(scan2, key.slice(5));
    else if ((await lstat3(join13(this.config, "skills", key.slice(6))).catch(ifMissing(null)))?.isDirectory()) await this.addSkill(scan2, key.slice(6));
    return scan2;
  }
  async addFile(scan2, path) {
    const key = `file/${path}`;
    if (!validKey(key)) return;
    const info = await lstat3(join13(this.config, path)).catch(ifMissing(null));
    if (info === null) return;
    if (info.isSymbolicLink()) return void scan2.skipped.set(key, "it is a link");
    if (!info.isFile()) return;
    if (info.size > MAX_FILE2) return void scan2.skipped.set(key, "it is too large");
    const bytes = await readFile7(join13(this.config, path));
    if (leaks(bytes.toString("utf8"))) return void scan2.skipped.set(key, "it holds what looks like a key");
    scan2.found.set(key, { hash: hashFiles({ "": bytes }), mtime: info.mtimeMs, size: bytes.length, content: () => bytes.toString("base64") });
  }
  async addSkill(scan2, folder) {
    const key = `skill/${folder}`;
    const skills = join13(this.config, "skills");
    const files = {};
    let size = 0;
    let mtime = 0;
    const walk = async (path) => {
      mtime = Math.max(mtime, (await lstat3(join13(skills, folder, path))).mtimeMs);
      for (const inside of await readdir3(join13(skills, folder, path), { withFileTypes: true })) {
        const name = path === "" ? inside.name : `${path}/${inside.name}`;
        if (inside.isDirectory() ? PRIVATE_FOLDER.test(inside.name) : isPrivate2(name)) continue;
        if (!safePath(name)) return `${name} has a name other systems refuse`;
        if (inside.isSymbolicLink()) return `${name} is a link`;
        if (inside.isDirectory()) {
          const why2 = await walk(name);
          if (why2 !== void 0) return why2;
          continue;
        }
        if (!inside.isFile()) continue;
        const info = await lstat3(join13(skills, folder, name));
        size += info.size;
        mtime = Math.max(mtime, info.mtimeMs);
        if (info.size > MAX_FILE2 || size > MAX_ITEM || Object.keys(files).length >= MAX_ENTRIES) return "it is too large";
        files[name] = await readFile7(join13(skills, folder, name));
        if (leaks(files[name].toString("utf8"))) return `${name} holds what looks like a key`;
      }
    };
    const why = await walk("");
    if (why !== void 0) scan2.skipped.set(key, why);
    else if (Object.keys(files).length > 0) scan2.found.set(key, { hash: hashFiles(files), mtime, size, content: () => Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, bytes.toString("base64")])) });
  }
  async scanConfig(scan2, saved) {
    const files = [];
    try {
      for (const name of ["opencode.json", "opencode.jsonc"]) {
        const path = join13(this.config, name);
        const info = await lstat3(path).catch(ifMissing(null));
        if (info === null) continue;
        if (info.isSymbolicLink()) throw new Error("it is a link");
        if (info.size > MAX_FILE2) throw new Error("it is too large");
        const text2 = await readFile7(path, "utf8");
        const values = parseJsonc(text2);
        files.push({ path, text: text2, original: text2, values });
        for (const [key, value] of Object.entries(values)) {
          if (!validKey(`config/${key}`)) continue;
          for (const set of [scan2.found, scan2.skipped, scan2.hollow]) set.delete(`config/${key}`);
          const { value: shared4, held: held2 } = share(key, value);
          const before = saved.items[`config/${key}`];
          if (shared4 === HIDDEN) scan2.skipped.set(`config/${key}`, OWN.has(key) ? "each computer has its own" : "it holds what looks like a key");
          else if (held2.length > 0 && hollow(shared4) && (before === void 0 ? held2.every((each) => each.whole) : before.deleted)) scan2.hollow.add(`config/${key}`);
          else scan2.found.set(`config/${key}`, { hash: hashValue(shared4), mtime: info.mtimeMs, size: JSON.stringify(shared4).length, left: held2.filter((each) => !(isPlugins(each.path.slice(0, 1)) && each.whole && isLocalPlugin(each.value)) && !each.path.some((name2) => looksSecret(name2) || leaks(name2))).map(({ path: at, whole }) => ({ path: at, whole })), content: () => shared4 });
        }
      }
    } catch (error) {
      for (const key of [...scan2.found.keys()].filter((each) => each.startsWith("config/"))) scan2.found.delete(key);
      scan2.skipped.set("config", error instanceof SyntaxError ? "the config file has a syntax error" : error instanceof Error ? error.message : String(error));
      return;
    }
    if (!scan2.gone && files.length === 0 && Object.entries(saved.items).some(([key, item2]) => key.startsWith("config/") && !item2.deleted)) {
      scan2.skipped.set("config", "the config file is gone");
      return;
    }
    scan2.config = files;
  }
  /** Changes one key in the texts to be written, and says what this computer then shares of it. */
  editConfig(files, key, shared4, left2) {
    if (files.length === 0) files.push({ path: join13(this.config, "opencode.jsonc"), text: "{}\n", original: "", values: {} });
    const file = files.findLast((each) => Object.hasOwn(each.values, key)) ?? files.at(-1);
    const held2 = Object.hasOwn(file.values, key) ? share(key, file.values[key]).held : [];
    const theirs = left2.map((each) => ({ ...each, value: find(file.values, each.path) })).filter(({ path, value: value2 }) => value2 !== void 0 && !held2.some((each) => isDeepStrictEqual(each.path, path)));
    const whole = held2.filter((each) => each.whole);
    const only = (own) => own.length > 0 ? restore(isPlugins([key]) ? [] : {}, own) : void 0;
    const value = shared4 !== void 0 ? restore(shared4, [...held2, ...theirs]) : only(whole);
    file.text = editJsonc(file.text, key, value);
    if (shared4 === void 0) {
      for (const each of files) if (each !== file && Object.hasOwn(each.values, key)) each.text = editJsonc(each.text, key, only(share(key, each.values[key]).held.filter((one) => one.whole)));
    }
    return hashValue(share(key, value ?? null).value);
  }
  /** False, with nothing written, when a file is no longer what was read. */
  async writeConfig(files, backup) {
    for (const file of files) if (await readFile7(file.path, "utf8").catch(ifMissing("")) !== file.original) return false;
    for (const file of files) {
      if (file.original !== "") {
        await mkdir4(backup, { recursive: true });
        await copyFile2(file.path, join13(backup, basename9(file.path)));
      }
      await writeAtomic(file.path, file.text);
    }
    return true;
  }
  place(key) {
    return key.startsWith("skill/") ? `skills/${key.slice(6)}` : key.slice(5);
  }
  async keep(backup, key) {
    const place = this.place(key);
    for (const path of await this.files(place)) {
      await mkdir4(dirname9(join13(backup, path)), { recursive: true });
      await copyFile2(join13(this.config, path), join13(backup, path));
    }
  }
  /** Every file at a place, private ones too. */
  async files(place) {
    const info = await lstat3(join13(this.config, place)).catch(ifMissing(null));
    if (info?.isFile()) return [place];
    if (!info?.isDirectory()) return [];
    return (await Promise.all((await readdir3(join13(this.config, place))).filter((name) => !PRIVATE_FOLDER.test(name)).map((name) => this.files(`${place}/${name}`)))).flat();
  }
  /** Makes an item hold exactly these files, apart from the private ones, which are this computer's own. */
  async writeFiles(key, files) {
    const place = this.place(key);
    const at = (name) => name === "" ? place : `${place}/${name}`;
    const wanted2 = new Set(Object.keys(files).map(at));
    for (const path of wanted2) await guard(this.config, path);
    await guard(this.config, place);
    for (const path of await this.files(place)) {
      if (wanted2.has(path) || isPrivate2(path.slice(place.length + 1) || path)) continue;
      await rm4(join13(this.config, path));
      if (RECORD.test(path)) await rmdir2(join13(this.config, dirname9(path))).catch(() => {
      });
      for (let folder = dirname9(path); key.startsWith("skill/") && folder.length >= place.length; folder = dirname9(folder)) if (!await rmdir2(join13(this.config, folder)).then(() => true, () => false)) break;
    }
    for (const [name, bytes] of Object.entries(files)) await writeAtomic(join13(this.config, at(name)), bytes);
  }
};
function checked(input) {
  if (!plain2(input) || typeof input.id !== "string" || input.id === "" || !plain2(input.items) || !Array.isArray(input.met)) throw new Error("That computer's OPopencode sent something this one doesn't understand");
  const items = {};
  for (const [key, item2] of Object.entries(input.items)) {
    if (!validKey(key) || !plain2(item2) || typeof item2.hash !== "string" || typeof item2.origin !== "string" || typeof item2.deleted !== "boolean") continue;
    if (!Number.isSafeInteger(item2.time) || item2.time < 0 || item2.time > 864e13) continue;
    items[key] = { hash: item2.hash, origin: item2.origin, deleted: item2.deleted, time: item2.time, size: Number(item2.size) || 0, ...Array.isArray(item2.left) ? { left: item2.left.filter((each) => plain2(each) && Array.isArray(each.path) && !each.path.includes("__proto__")).map((each) => ({ path: each.path.map(String), whole: each.whole === true })) } : {} };
  }
  return { id: input.id, met: input.met.map(String), items, skipped: Array.isArray(input.skipped) ? input.skipped.filter(plain2).map(({ key, why }) => ({ key: String(key), why: String(why) })) : [] };
}
function wanted(there, here, first2) {
  return Object.entries(there).filter(([key, item2]) => {
    const mine = here[key];
    if (item2.deleted || mine !== void 0 && !mine.deleted && mine.hash === item2.hash) return false;
    return newer2(item2, mine) || first2 && key.startsWith("config/") && !mine.deleted;
  }).map(([key]) => key);
}
function batches(keys, items) {
  const all2 = [];
  let size = Infinity;
  for (const key of keys) {
    if (size + items[key].size > MAX_ITEM) {
      all2.push([]);
      size = 0;
    }
    all2.at(-1).push(key);
    size += items[key].size;
  }
  return all2;
}
function decode(key, content) {
  const entries = key.startsWith("skill/") ? plain2(content) ? Object.entries(content) : [] : [["", content]];
  if (entries.length === 0 || entries.length > MAX_ENTRIES) throw new Error("it is empty or too large");
  let size = 0;
  return Object.fromEntries(entries.map(([name, text2]) => {
    if (typeof text2 !== "string") throw new Error("it isn't readable");
    if (key.startsWith("skill/") && (!safePath(name) || isPrivate2(name))) throw new Error(`${name} isn't a path a skill may write`);
    const bytes = Buffer.from(text2, "base64");
    size += bytes.length;
    if (bytes.length > MAX_FILE2 || size > MAX_ITEM) throw new Error("it is too large");
    return [name, bytes];
  }));
}

// src/skills.ts
var MAX_FILES_PER_SKILL = 100;
var MAX_BYTES_PER_FILE = 1024 * 1024;
var MAX_BYTES_PER_SKILL = 4 * 1024 * 1024;
var CATALOG_LIMIT = 2 * 1024 * 1024;
var TREE_LIMIT = 4 * 1024 * 1024;
var REFS_LIMIT = 256 * 1024;
var MAX_TREE_ENTRIES = 2e4;
var TIMEOUT_MS = 2e4;
var OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
var USER_AGENT = "opopencode/0.0.1";
var FOLDERS = /^(\.git|node_modules|__pycache__|\.venv)$/i;
var ROOTS = { skillsSh: "https://skills.sh", github: "https://github.com", api: "https://api.github.com", raw: "https://raw.githubusercontent.com" };
var Trouble = class extends Error {
  title;
  hint;
  retry;
  constructor(title, hint, retry = false) {
    super(`${title}. ${hint}`);
    this.title = title;
    this.hint = hint;
    this.retry = retry;
  }
};
var NoRepository = class extends Trouble {
  constructor(source) {
    super(`Can't open ${source}`, "Check the spelling. For a private repository, sign in with gh auth login on this computer.");
  }
};
function rateLimit(response) {
  const reset = Number(response.headers.get("x-ratelimit-reset")) * 1e3;
  const wait = Number(response.headers.get("retry-after")) * 1e3 || reset - Date.now();
  const minutes = Math.max(1, Math.ceil(wait / 6e4));
  return new Trouble("GitHub is limiting requests from this computer", Number.isFinite(minutes) ? `Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.` : "Try again in a while.", true);
}
var compareLex = (a, b) => a < b ? -1 : a > b ? 1 : 0;
var asciiLower = (text2) => text2.replace(/[A-Z]/g, (letter) => String.fromCharCode(letter.charCodeAt(0) + 32));
var eqIgnoreAsciiCase = (a, b) => a.length === b.length && asciiLower(a) === asciiLower(b);
var messageOf = (error) => error instanceof Error ? error.message : String(error);
var sha256 = (bytes) => createHash6("sha256").update(bytes).digest("hex");
var plain3 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
function safeName2(name) {
  return name.length > 0 && name.length <= 200 && !/^\.{1,2}$|[\\/:*?"<>|\u0000-\u001f]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name);
}
function validSkillName(name) {
  return name.length > 0 && name.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !name.includes("..") && safeName2(name);
}
function validRepoSegment(part) {
  return part.length > 0 && part.length <= 100 && part !== "." && part !== ".." && !part.includes("..") && /^[A-Za-z0-9._-]+$/.test(part);
}
function validSource(source) {
  const slash = source.indexOf("/");
  if (slash < 0) return false;
  return validRepoSegment(source.slice(0, slash)) && validRepoSegment(source.slice(slash + 1));
}
function validRef(ref) {
  return ref.length > 0 && ref.length <= 200 && !/[~^:?*\[\]\\\s\u0000-\u001f\u007f]/.test(ref) && !ref.includes("..") && !ref.includes("@{") && !ref.startsWith("/") && !ref.endsWith("/") && !ref.endsWith(".lock");
}
function decodeSegment(raw) {
  let value;
  try {
    value = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (value === "" || value === "." || value === ".." || value.includes("/") || value.includes("\\") || /[\u0000-\u001f\u007f]/.test(value)) return null;
  return value;
}
var GITHUB_TABS = /* @__PURE__ */ new Set(["issues", "pulls", "pull", "actions", "releases", "wiki", "commits", "commit", "discussions", "projects", "security", "graphs", "settings", "tags", "branches", "stargazers", "watchers", "network", "blame"]);
function parseGitHubInput(input) {
  const raw = input.trim();
  if (raw === "") return null;
  if (!raw.includes("://") && !/^(?:www\.)?github\.com\//i.test(raw) && !/^git@github\.com:/i.test(raw)) {
    const plain4 = raw.replace(/\.git$/i, "");
    return validSource(plain4) ? { source: plain4, path: "", fromUrl: false } : null;
  }
  const ssh = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(raw);
  if (ssh) {
    const source2 = `${ssh[1]}/${ssh[2].replace(/\.git$/i, "")}`;
    return validSource(source2) ? { source: source2, path: "", fromUrl: true } : null;
  }
  const sourceText = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  const pathStart = sourceText.indexOf("/", sourceText.indexOf("//") + 2);
  if (pathStart >= 0) {
    const rawPath = sourceText.slice(pathStart).split(/[?#]/, 1)[0];
    for (const part of rawPath.split("/")) {
      if (part === "") continue;
      let value;
      try {
        value = decodeURIComponent(part);
      } catch {
        return null;
      }
      if (value === "." || value === ".." || value.includes("/") || value.includes("\\")) return null;
    }
  }
  let url;
  try {
    url = new URL(sourceText);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host !== "github.com" && host !== "www.github.com" && host !== "raw.githubusercontent.com") return null;
  const rawSegments = url.pathname.split("/").slice(1);
  if (rawSegments.length > 0 && rawSegments[rawSegments.length - 1] === "") rawSegments.pop();
  const segments = [];
  for (const part of rawSegments) {
    const value = decodeSegment(part);
    if (value === null) return null;
    segments.push(value);
  }
  if (segments.length < 2) return null;
  const repo = segments[1].replace(/\.git$/i, "");
  const source = `${segments[0]}/${repo}`;
  if (!validSource(source)) return null;
  const rest = segments.slice(2);
  if (host === "raw.githubusercontent.com") {
    if (rest.length === 0) return { source, path: "", fromUrl: true };
    if (!validRef(rest[0])) return null;
    const path2 = rest.slice(1).join("/");
    if (path2 !== "" && !isSafeRelPath(path2)) return null;
    return { source, ref: rest[0], path: path2, fromUrl: true };
  }
  if (rest.length === 0) return { source, path: "", fromUrl: true };
  if (rest[0] === "tree" || rest[0] === "blob") {
    if (rest.length < 2 || !validRef(rest[1])) return null;
    const path2 = rest.slice(2).join("/");
    if (path2 !== "" && !isSafeRelPath(path2)) return null;
    return { source, ref: rest[1], path: path2, fromUrl: true };
  }
  if (GITHUB_TABS.has(rest[0])) return { source, path: "", fromUrl: true };
  const path = rest.join("/");
  if (!isSafeRelPath(path)) return null;
  return { source, path, fromUrl: true };
}
function isSafeRelPath(path) {
  if (typeof path !== "string" || path === "" || path.length > 400 || path.includes("\\") || path.includes("\0")) return false;
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return false;
  return path.split("/").every(safeName2);
}
function folderName(entry) {
  for (const candidate of [entry.name, entry.skillId]) if (validSkillName(candidate)) return candidate;
  return null;
}
function percentEncode(input) {
  const bytes = Buffer.from(input, "utf8");
  let out = "";
  for (const byte of bytes) {
    const safe = byte >= 48 && byte <= 57 || byte >= 65 && byte <= 90 || byte >= 97 && byte <= 122 || byte === 45 || byte === 95 || byte === 46 || byte === 126;
    out += safe ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}
var BLOCK_SCALARS = /* @__PURE__ */ new Set([">", ">-", ">+", "|", "|-", "|+"]);
function unquoteYaml(raw) {
  for (const quote of ['"', "'"]) if (raw.length >= 2 && raw.startsWith(quote) && raw.endsWith(quote)) return raw.slice(1, -1);
  return raw;
}
function parseFrontmatter(markdown) {
  const text2 = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  const lines = text2.split(/\r?\n/);
  if (lines.length === 0 || lines[0].trim() !== "---") return [null, null];
  const rest = lines.slice(1);
  const end = rest.findIndex((line) => {
    const trimmed = line.trim();
    return trimmed === "---" || trimmed === "...";
  });
  if (end < 0) return [null, null];
  const frontmatter = rest.slice(0, end);
  let name = null;
  let description = null;
  let at = 0;
  while (at < frontmatter.length) {
    const line = frontmatter[at++];
    if (/^\s/.test(line) || line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    let parsed;
    if (BLOCK_SCALARS.has(value)) {
      const parts = [];
      while (at < frontmatter.length && (frontmatter[at] === "" || /^\s/.test(frontmatter[at]))) {
        const trimmed = frontmatter[at++].trim();
        if (trimmed !== "") parts.push(trimmed);
      }
      parsed = parts.join(" ");
    } else parsed = unquoteYaml(value);
    if (parsed === "") continue;
    if (key === "name") name = parsed;
    else if (key === "description") description = parsed;
  }
  return [name, description];
}
function parseAdvertisement(body) {
  const text2 = Buffer.from(body).toString("latin1");
  let pos = 0;
  const pktLine = () => {
    const raw = text2.slice(pos, pos + 4);
    if (raw.length < 4 || !/^[0-9a-fA-F]{4}$/.test(raw)) throw new Error("truncated or malformed pkt-line length");
    const length = parseInt(raw, 16);
    pos += 4;
    if (length <= 2) return null;
    if (length < 4) throw new Error("malformed pkt-line length");
    if (pos + length - 4 > text2.length) throw new Error("truncated pkt-line payload");
    const payload = text2.slice(pos, pos + length - 4);
    pos += length - 4;
    return payload;
  };
  const banner = pktLine();
  if (banner === null || !banner.startsWith("# service=")) throw new Error("missing service banner");
  if (pktLine() !== null) throw new Error("expected a flush packet after the service banner");
  let head = null;
  const refs = /* @__PURE__ */ new Map();
  for (; ; ) {
    const record = pktLine();
    if (record === null) break;
    const space = record.indexOf(" ");
    if (space < 0) throw new Error("malformed ref record");
    const oid = record.slice(0, space);
    const rest = record.slice(space + 1);
    const end = rest.search(/[\0\n]/);
    const ref = end < 0 ? rest : rest.slice(0, end);
    if (ref === "HEAD") {
      if (!OID.test(oid)) throw new Error(`malformed HEAD oid \u201C${oid}\u201D`);
      if (/^0+$/.test(oid)) throw new Error("the repository has no commits yet");
      head = oid;
    } else if (OID.test(oid) && !/^0+$/.test(oid)) refs.set(ref, oid);
  }
  return { head, refs };
}
function decodeCatalogEntries(raw) {
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(raw).toString("utf8"));
  } catch {
    throw new Error("skills.sh sent something unexpected.");
  }
  if (!plain3(parsed)) throw new Error("skills.sh sent something unexpected.");
  const list3 = parsed["skills"];
  if (list3 === void 0) return [];
  if (!Array.isArray(list3)) throw new Error("skills.sh sent something unexpected.");
  if (list3.length > 500) throw new Error("skills.sh sent too many results.");
  return list3.flatMap((item2) => {
    if (!plain3(item2)) return [];
    const { source, skillId, name } = item2;
    if (typeof source !== "string" || typeof skillId !== "string" || typeof name !== "string") return [];
    if (!validSource(source) || !validSkillName(skillId)) return [];
    const installs = typeof item2["installs"] === "number" && Number.isFinite(item2["installs"]) && item2["installs"] >= 0 ? Math.floor(item2["installs"]) : 0;
    return [{ source, skillId, name, installs, isOfficial: item2["isOfficial"] === true }];
  });
}
function decodeTree(raw) {
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(raw).toString("utf8"));
  } catch {
    throw new Error("GitHub sent something unexpected.");
  }
  if (!plain3(parsed)) throw new Error("GitHub sent something unexpected.");
  if (parsed["truncated"] === true) throw new Error("That repository is too large to list.");
  const tree = parsed["tree"];
  if (!Array.isArray(tree)) throw new Error("GitHub sent something unexpected.");
  if (tree.length > MAX_TREE_ENTRIES) throw new Error("That repository has too many files to list.");
  return tree.map((item2) => {
    if (!plain3(item2) || typeof item2["path"] !== "string" || typeof item2["type"] !== "string") throw new Error("GitHub sent something unexpected.");
    return { path: item2["path"], type: item2["type"], mode: typeof item2["mode"] === "string" ? item2["mode"] : "100644", ...typeof item2["sha"] === "string" ? { sha: item2["sha"] } : {} };
  });
}
function packageDir(path) {
  if (path === "SKILL.md") return "";
  return path.endsWith("/SKILL.md") ? path.slice(0, -"/SKILL.md".length) : null;
}
function repoName(source) {
  const slash = source.indexOf("/");
  return slash < 0 ? source : source.slice(slash + 1);
}
function slashCount(text2) {
  let count = 0;
  for (const letter of text2) if (letter === "/") count++;
  return count;
}
function findRepoSkills(source, entries) {
  const found2 = [];
  for (const entry of entries) {
    if (entry.type !== "blob" || entry.mode === "120000") continue;
    const dir = packageDir(entry.path);
    if (dir === null) continue;
    if (dir !== "" && !isSafeRelPath(dir)) continue;
    const id = dir === "" ? repoName(source) : dir.slice(dir.lastIndexOf("/") + 1);
    if (!validSkillName(id)) continue;
    found2.push({ entry: { source, skillId: id, name: id, installs: 0, isOfficial: false }, dir });
  }
  found2.sort((a, b) => compareLex(a.entry.name, b.entry.name) || compareLex(a.dir, b.dir));
  const seen = /* @__PURE__ */ new Set();
  return found2.filter(({ entry }) => {
    if (seen.has(entry.name)) return false;
    seen.add(entry.name);
    return true;
  });
}
function matchesRepoPath(dir, path, all2) {
  if (path === "") return true;
  const skillDir = packageDir(path);
  if (skillDir !== null) return dir === skillDir;
  if (dir === path) return true;
  if (dir !== "" && (dir.startsWith(`${path}/`) || path.startsWith(`${dir}/`))) return true;
  if (dir === "") return !all2.some((other) => other.dir !== "" && (other.dir === path || other.dir.startsWith(`${path}/`) || path.startsWith(`${other.dir}/`)));
  return false;
}
function locateSkillFiles(source, entries, skillId, folder) {
  const candidates = [];
  for (const entry of entries) {
    if (entry.type !== "blob" || entry.mode === "120000") continue;
    const dir = packageDir(entry.path);
    if (dir !== null) candidates.push(dir);
  }
  if (candidates.length === 0) return null;
  const named = (dir) => eqIgnoreAsciiCase(dir === "" ? repoName(source) : dir.slice(dir.lastIndexOf("/") + 1), skillId);
  const isStandard = (dir) => dir.startsWith("skills/") || dir.startsWith(".agents/skills/") || dir.includes("/skills/");
  let chosen;
  if (folder !== void 0) {
    if (folder !== "" && !isSafeRelPath(folder)) return null;
    if (!candidates.includes(folder)) return null;
    chosen = folder;
  } else {
    candidates.sort((a, b) => {
      const exact = Number(!named(a)) - Number(!named(b));
      if (exact !== 0) return exact;
      const standard = Number(!isStandard(a)) - Number(!isStandard(b));
      if (standard !== 0) return standard;
      const depth = slashCount(a) - slashCount(b);
      if (depth !== 0) return depth;
      return Buffer.byteLength(a) - Buffer.byteLength(b);
    });
    chosen = candidates[0];
    if (!named(chosen) && candidates.length > 1) return null;
  }
  const elsewhere = (path) => chosen === "" && candidates.some((dir) => dir !== "" && path.startsWith(`${dir}/`));
  const files = [];
  const seen = /* @__PURE__ */ new Set();
  for (const entry of entries) {
    if (entry.type !== "blob" || elsewhere(entry.path)) continue;
    let rel;
    if (chosen === "") rel = entry.path;
    else if (entry.path.startsWith(`${chosen}/`)) rel = entry.path.slice(chosen.length + 1);
    else continue;
    if (entry.mode === "120000") throw new Error(`Skill \u201C${skillId}\u201D contains a symbolic link: ${rel}.`);
    if (!isSafeRelPath(rel)) throw new Error(`Refusing unsafe file path \u201C${rel}\u201D in ${source}.`);
    if (seen.has(rel)) throw new Error(`Skill \u201C${skillId}\u201D lists \u201C${rel}\u201D twice.`);
    seen.add(rel);
    files.push(rel);
    if (files.length > MAX_FILES_PER_SKILL) throw new Error(`Skill \u201C${skillId}\u201D has more than ${MAX_FILES_PER_SKILL} files.`);
  }
  if (!seen.has("SKILL.md")) return null;
  return { prefix: chosen, files };
}
var isRule = (value) => plain3(value) && typeof value.action === "string" && typeof value.resource === "string" && typeof value.effect === "string";
function wildcard(pattern, value) {
  if (!pattern.includes("*")) return eqIgnoreAsciiCase(pattern, value);
  const source = pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${source}$`, "i").test(value);
}
function isSkillOff(policies, id) {
  let off = false;
  for (const rule2 of policies) if (isRule(rule2) && rule2.action === "skill.use" && wildcard(rule2.resource, id)) off = rule2.effect === "deny";
  return off;
}
function within2(root, path) {
  const rel = relative6(root, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute3(rel);
}
function unreachable(label2, error) {
  const name = error?.name;
  if (name === "TimeoutError" || name === "AbortError") return new Trouble(`${label2} took too long to answer`, "Try again in a moment.", true);
  return new Trouble(`Couldn't reach ${label2}`, "Check your network connection and try again.", true);
}
var PROJECT_CONFIGS = ["opencode.json", "opencode.jsonc", ".opencode/opencode.json", ".opencode/opencode.jsonc"];
var GLOBAL_CONFIGS = ["config.json", "opencode.json", "opencode.jsonc"];
var ruled2 = (global, project) => [...[...project].reverse(), ...[...global].reverse()].flatMap((doc) => doc.policies);
async function configDocs(folder, names, strict) {
  const docs = [];
  for (const rel of names) {
    const path = join14(folder, ...rel.split("/"));
    const info = await lstat4(path).catch(() => null);
    if (info === null) continue;
    try {
      if (info.isSymbolicLink()) throw new Error(`${rel} is a link; edit it yourself.`);
      if (!info.isFile()) continue;
      if (info.size > MAX_BYTES_PER_FILE) throw new Error(`${rel} is too large to read.`);
      const text2 = await readFile8(path, "utf8");
      let document;
      try {
        document = parseJsonc(text2);
      } catch {
        throw new Error(`${rel} isn't valid JSON.`);
      }
      if (document["policies"] !== void 0 && !Array.isArray(document["policies"])) throw new Error(`The policies setting in ${rel} isn't a list.`);
      docs.push({ path, text: text2, policies: document["policies"] ?? [] });
    } catch (error) {
      if (strict) throw error;
    }
  }
  return docs;
}
async function scan(root) {
  const found2 = [];
  const queue2 = [{ dir: root, depth: 0, link: false }];
  for (const item2 of queue2) {
    const children = [];
    for (const name of (await readdir4(item2.dir).catch(() => [])).sort(compareLex)) {
      if (name.startsWith(".") || FOLDERS.test(name)) continue;
      const path = join14(item2.dir, name);
      const own = await lstat4(path).catch(() => null);
      const info = own?.isSymbolicLink() ? await stat7(path).catch(() => null) : own;
      if (info) children.push({ name, path, folder: info.isDirectory(), link: item2.link || own.isSymbolicLink() });
    }
    const skill = children.find((child2) => !child2.folder && child2.name === "SKILL.md");
    if (skill) {
      found2.push({ id: basename10(item2.dir), file: skill.path, link: skill.link });
      continue;
    }
    for (const child2 of children) {
      if (child2.folder) {
        if (item2.depth < 6) queue2.push({ dir: child2.path, depth: item2.depth + 1, link: child2.link });
      } else if (item2.depth === 0 && child2.name.endsWith(".md")) found2.push({ id: child2.name.slice(0, -3), file: child2.path, link: child2.link });
    }
  }
  return found2;
}
async function upward(folder, home2) {
  const out = [];
  for (let at = folder; at !== home2 && dirname10(at) !== at; at = dirname10(at)) {
    out.push(at);
    if (await lstat4(join14(at, ".git")).catch(() => null) !== null) break;
  }
  return out.reverse();
}
function parseEntry(value) {
  if (!plain3(value) || typeof value.source !== "string" || typeof value.skillId !== "string" || typeof value.name !== "string") throw new Error("Pick a skill from the catalog.");
  const entry = { source: value.source, skillId: value.skillId, name: value.name, installs: 0, isOfficial: false };
  if (value.ref !== void 0) {
    if (typeof value.ref !== "string" || !validRef(value.ref)) throw new Error("Invalid GitHub ref.");
    entry.ref = value.ref;
  }
  return entry;
}
async function readTextFile(path, limit) {
  const info = await lstat4(path).catch(() => null);
  if (info === null || info.isSymbolicLink() || !info.isFile() || info.size > limit) return null;
  return readFile8(path, "utf8").catch(() => null);
}
async function readMeta(dir) {
  const text2 = await readTextFile(join14(dir, META), 64 * 1024);
  if (text2 === null) return null;
  let value;
  try {
    value = JSON.parse(text2);
  } catch {
    return null;
  }
  if (!plain3(value)) return null;
  const { source, skillId, name, commit, ref, folder, files, installedAt } = value;
  if (typeof source !== "string" || !validSource(source) || typeof skillId !== "string" || !validSkillName(skillId) || typeof name !== "string" || !validSkillName(name) || typeof commit !== "string" || !OID.test(commit) || !plain3(files)) return null;
  if (ref !== void 0 && (typeof ref !== "string" || !validRef(ref))) return null;
  const hashes = {};
  for (const [path, hash] of Object.entries(files)) {
    if (!isSafeRelPath(path) || typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) return null;
    hashes[path] = hash;
  }
  return { source, skillId, name, commit, ...ref === void 0 ? {} : { ref }, ...typeof folder === "string" ? { folder } : {}, files: hashes, installedAt: typeof installedAt === "number" ? installedAt : 0 };
}
async function stampOf(path) {
  const info = await lstat4(path).catch(() => null);
  if (!info?.isDirectory()) return info === null ? "" : `${info.ino} ${info.size} ${info.mtimeMs}`;
  const names = (await readdir4(path)).filter((name) => !FOLDERS.test(name)).sort(compareLex);
  return JSON.stringify(await Promise.all(names.map(async (name) => [name, await stampOf(join14(path, name))])));
}
var CHANGED = "It was changed meanwhile, so it was left alone. Try again.";
var locate = (meta, entries) => (meta.folder === void 0 ? null : locateSkillFiles(meta.source, entries, meta.skillId, meta.folder)) ?? locateSkillFiles(meta.source, entries, meta.skillId);
async function matchesInstalled(dir, expected) {
  const actual = {};
  const walk = async (rel) => {
    const full = rel === "" ? dir : join14(dir, ...rel.split("/"));
    const info = await lstat4(full).catch(() => null);
    if (info === null || info.isSymbolicLink()) return false;
    if (info.isDirectory()) {
      const names = await readdir4(full).catch(() => null);
      if (names === null) return false;
      for (const child2 of names) {
        if (child2 === META || child2.startsWith(".opopencode-") || FOLDERS.test(child2)) continue;
        if (!await walk(rel === "" ? child2 : `${rel}/${child2}`)) return false;
      }
      return true;
    }
    if (!info.isFile() || info.size > MAX_BYTES_PER_FILE) return false;
    const bytes = await readFile8(full).catch(() => null);
    if (bytes === null) return false;
    if (rel === "" || rel in actual) return false;
    actual[rel] = sha256(bytes);
    return true;
  };
  if (!await walk("")) return false;
  const wanted2 = Object.keys(expected).sort(compareLex);
  const got = Object.keys(actual).sort(compareLex);
  return wanted2.length === got.length && wanted2.every((key, at) => key === got[at] && expected[key] === actual[key]);
}
async function writeAtomic2(path, text2) {
  await mkdir5(dirname10(path), { recursive: true });
  const temporary2 = join14(dirname10(path), `.opopencode-${randomUUID6()}.tmp`);
  try {
    await writeFile6(temporary2, text2);
    for (let tries = 0; ; tries++) {
      try {
        await rename3(temporary2, path);
        return;
      } catch (error) {
        if (tries === 10 || !["EPERM", "EBUSY", "EACCES"].includes(error.code ?? "")) throw error;
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
      }
    }
  } finally {
    await rm5(temporary2, { force: true }).catch(() => {
    });
  }
}
var placing = globalThis.__opopencode_placing ??= { last: Promise.resolve() };
var Skills = class {
  config;
  project;
  roots;
  home;
  discover;
  gh;
  /** Repositories only the user's own sign-in opens. */
  closed = /* @__PURE__ */ new Set();
  /** One switch is written at a time, so two can't overwrite each other. */
  switching = Promise.resolve();
  constructor(options) {
    this.home = options.home ?? process.env.OPENCODE_TEST_HOME ?? homedir13();
    this.discover = options.discover;
    this.gh = options.gh ?? (async (path) => JSON.parse(await must("gh", ["api", path], { timeout: TIMEOUT_MS })));
    this.config = options.config;
    this.project = options.project;
    this.roots = { ...ROOTS, ...options.roots ?? {} };
  }
  /**
   * Search skills.sh, or list the skills in a GitHub link or `owner/repo`; an empty query lists popular skills.
   * A search never fails: finding nothing says why.
   */
  async catalog(input = {}) {
    const query2 = typeof input.query === "string" ? input.query.trim() : "";
    try {
      return await this.search(query2);
    } catch (error) {
      const empty = error instanceof Trouble ? { title: error.title, hint: error.hint, retry: error.retry } : { title: messageOf(error).replace(/\.$/, ""), hint: "Try again in a moment.", retry: true };
      return { entries: [], empty };
    }
  }
  async search(query2) {
    const github2 = parseGitHubInput(query2);
    if (github2 !== null) {
      let discovered;
      try {
        discovered = await this.repoSkills(github2.source, github2.ref, github2.path);
      } catch (error) {
        const found2 = !github2.fromUrl && error instanceof NoRepository ? await this.skillsSh(query2).catch(() => []) : [];
        if (found2.length > 0) return { entries: found2 };
        throw error;
      }
      if (discovered.skills.length === 0) {
        if (discovered.all.length > 0) throw new Trouble(`No skills at ${github2.path} in ${github2.source}`, "Paste the link to the repository itself to see all of its skills.");
        throw new Trouble(`${github2.source} has no skills`, "A skill is a folder with a SKILL.md file. Try another repository, or search for what you need.");
      }
      return { repo: github2.source, entries: discovered.skills.map(({ entry }) => github2.ref === void 0 ? entry : { ...entry, ref: github2.ref }) };
    }
    if (query2.includes("://")) throw new Trouble("Only GitHub links work here", "Paste a github.com link, or search for what you need.");
    if ([...query2].length === 1) throw new Trouble("Type at least 2 characters", "skills.sh can't search for less.");
    const entries = await this.skillsSh(query2);
    if (entries.length === 0) throw new Trouble(query2 === "" ? "skills.sh lists nothing right now" : `Nothing on skills.sh for \u201C${query2}\u201D`, "Try fewer or other words, or paste a GitHub link.");
    return { entries };
  }
  async skillsSh(query2) {
    const path = query2 === "" ? "/api/skills/all-time/0" : `/api/search?q=${percentEncode(query2)}&limit=30`;
    const { status, body } = await this.get(`${this.roots.skillsSh}${path}`, "skills.sh", CATALOG_LIMIT);
    if (status !== 200) throw new Trouble(`skills.sh answered HTTP ${status}`, "Try again in a moment.", true);
    return decodeCatalogEntries(body);
  }
  /** Shows SKILL.md and the file list of a catalog skill without writing anything. */
  async preview(input = {}) {
    const entry = parseEntry(input.entry);
    if (!validSource(entry.source)) throw new Error(`Invalid skill source \u201C${entry.source}\u201D.`);
    if (!validSkillName(entry.skillId)) throw new Error(`Invalid skill id \u201C${entry.skillId}\u201D.`);
    const name = folderName(entry);
    if (name === null) throw new Error(`Invalid skill name \u201C${entry.name}\u201D.`);
    const commit = await this.resolveRevision(entry.source, entry.ref);
    const entries = await this.tree(entry.source, commit);
    const located = locateSkillFiles(entry.source, entries, entry.skillId);
    if (located === null) throw new Error(`Couldn't find SKILL.md for \u201C${entry.skillId}\u201D in ${entry.source}.`);
    const repoPath = located.prefix === "" ? "SKILL.md" : `${located.prefix}/SKILL.md`;
    const { status, body } = await this.file(entry.source, commit, repoPath);
    if (status !== 200) throw new Error(`Downloading SKILL.md from GitHub answered HTTP ${status}.`);
    const skillMd = Buffer.from(body).toString("utf8");
    const files = ["SKILL.md", ...located.files.filter((file) => file !== "SKILL.md").sort(compareLex)];
    return { name, skillId: entry.skillId, source: entry.source, commit, description: parseFrontmatter(skillMd)[1] ?? "", skillMd, files };
  }
  /** Downloads into a hidden staging folder and moves it into place. An existing skill is only overwritten when told to. */
  async install(input = {}) {
    const entry = parseEntry(input.entry);
    if (!validSource(entry.source)) throw new Error(`Invalid skill source \u201C${entry.source}\u201D.`);
    if (!validSkillName(entry.skillId)) throw new Error(`Invalid skill id \u201C${entry.skillId}\u201D.`);
    const name = folderName(entry);
    if (name === null) throw new Error(`Invalid skill name \u201C${entry.name}\u201D.`);
    const scope = input.scope === "global" || input.scope === "project" ? input.scope : null;
    if (scope === null) throw new Error("Choose whether to install the skill for everyone or for this project.");
    const project = scope === "project" ? await this.findProject(input.project, true) : null;
    const old = input.replace === true ? (await this.installed({ scope, project })).findLast((each) => each.name === name) : void 0;
    if (old?.meta) throw new Error(`A skill named \u201C${name}\u201D is already installed. Update it or remove it first.`);
    const before = old === void 0 ? void 0 : { path: old.path, stamp: await stampOf(old.path) };
    const root = old === void 0 ? await this.installRoot(scope, project) : dirname10(old.path);
    await mkdir5(root, { recursive: true }).catch((error) => {
      throw new Error(`Couldn't create the skills folder: ${messageOf(error)}`);
    });
    if (old?.path !== join14(root, name) && await lstat4(join14(root, name)).catch(() => null) !== null) throw new Error(`A skill named \u201C${name}\u201D is already installed. Update it or remove it first.`);
    const commit = await this.resolveRevision(entry.source, entry.ref);
    const entries = await this.tree(entry.source, commit);
    const located = locateSkillFiles(entry.source, entries, entry.skillId);
    if (located === null) throw new Error(`Couldn't find SKILL.md for \u201C${entry.skillId}\u201D in ${entry.source}.`);
    return this.writeSkill(entry, name, scope, project, root, commit, located, before);
  }
  /** Installs every skill in a GitHub repository URL or `owner/repo`. Existing skills are left alone. */
  async installRepo(input = {}) {
    const raw = typeof input.source === "string" ? input.source : typeof input.url === "string" ? input.url : "";
    if (raw.trim() === "") throw new Error("Give a GitHub repository URL or owner/repo.");
    const parsed = parseGitHubInput(raw);
    if (parsed === null) throw new Error(`Invalid GitHub repository \u201C${raw.trim()}\u201D.`);
    const scope = input.scope === "global" || input.scope === "project" ? input.scope : null;
    if (scope === null) throw new Error("Choose whether to install the skills for everyone or for this project.");
    const project = scope === "project" ? await this.findProject(input.project, true) : null;
    const root = await this.installRoot(scope, project);
    await mkdir5(root, { recursive: true }).catch((error) => {
      throw new Error(`Couldn't create the skills folder: ${messageOf(error)}`);
    });
    const discovered = await this.repoSkills(parsed.source, parsed.ref, parsed.path);
    if (discovered.skills.length === 0) {
      if (discovered.all.length === 0) throw new Error(`No SKILL.md packages found in ${parsed.source}.`);
      throw new Error(`No SKILL.md packages found at ${parsed.path} in ${parsed.source}.`);
    }
    const targets = [];
    const names = /* @__PURE__ */ new Set();
    let already = 0;
    for (const found2 of discovered.skills) {
      const name = folderName(found2.entry);
      if (name === null) continue;
      const key = asciiLower(name);
      if (names.has(key)) throw new Error(`Several packages in ${parsed.source} would install to ${name}.`);
      names.add(key);
      const final = join14(root, name);
      const existing = await lstat4(final).catch(() => null);
      if (existing !== null) {
        const meta = existing.isDirectory() && !existing.isSymbolicLink() ? await readMeta(final) : null;
        if (meta !== null && eqIgnoreAsciiCase(meta.source, parsed.source) && meta.skillId === found2.entry.skillId) {
          already++;
          continue;
        }
        if (existing.isSymbolicLink()) throw new Error(`\u201C${name}\u201D is a link; remove it yourself.`);
        if (meta !== null) throw new Error(`${name} is already installed from ${meta.source}.`);
        throw new Error(`A skill named \u201C${name}\u201D is already installed. Update it or remove it first.`);
      }
      const entry = parsed.ref === void 0 ? found2.entry : { ...found2.entry, ref: parsed.ref };
      targets.push({ entry, name, dir: found2.dir });
    }
    if (targets.length === 0) {
      if (already > 0) throw new Error(`All skills from ${parsed.source} are already installed. Use Update to refresh them.`);
      throw new Error(`No SKILL.md packages found in ${parsed.source}.`);
    }
    const prepared = [];
    try {
      for (const target of targets) {
        const located = locateSkillFiles(parsed.source, discovered.entries, target.entry.skillId, target.dir);
        if (located === null) throw new Error(`Couldn't find SKILL.md for \u201C${target.entry.skillId}\u201D in ${parsed.source}.`);
        const staged = await this.stage(parsed.source, discovered.commit, target.name, target.entry.skillId, located, root);
        prepared.push({ target, staging: staged.staging, files: staged.files, skillMd: staged.skillMd });
      }
      for (const item2 of prepared) {
        const meta = {
          source: parsed.source,
          skillId: item2.target.entry.skillId,
          name: item2.target.name,
          commit: discovered.commit,
          ...parsed.ref === void 0 ? {} : { ref: parsed.ref },
          files: item2.files,
          installedAt: Date.now()
        };
        await writeFile6(join14(item2.staging, META), JSON.stringify(meta, null, 2));
      }
      const done = [];
      try {
        for (const item2 of prepared) {
          await this.place(root, item2.target.name, item2.staging);
          done.push(item2.target.name);
        }
      } catch (error) {
        for (const name of done) await rm5(join14(root, name), { recursive: true, force: true }).catch(() => {
        });
        throw error;
      }
      const policies = await this.rules(project);
      return prepared.map((item2) => ({
        name: item2.target.name,
        description: parseFrontmatter(item2.skillMd)[1] ?? "",
        scope,
        source: parsed.source,
        commit: discovered.commit,
        managed: true,
        off: isSkillOff(policies, item2.target.name),
        own: true,
        from: ""
      }));
    } finally {
      for (const item2 of prepared) await rm5(item2.staging, { recursive: true, force: true }).catch(() => {
      });
    }
  }
  /**
   * The skills OpenCode has for a folder, one per name, plus the ones turned off (OpenCode drops those from its list,
   * and they have to be turned on again somewhere).
   */
  async list(input = {}) {
    const project = await this.findProject(input.project, false);
    const rules2 = await this.rules(project);
    const skills = await this.everywhere(project);
    const out = /* @__PURE__ */ new Map();
    for (const [name, at] of skills) {
      const off = isSkillOff(rules2, name);
      if (!at.listed && !off) continue;
      const meta = at.own && basename10(at.file) === "SKILL.md" ? await readMeta(dirname10(at.file)) : null;
      out.set(name, {
        name,
        description: at.description ?? parseFrontmatter(await readTextFile(at.file, MAX_BYTES_PER_FILE) ?? "")[1] ?? "",
        scope: at.scope,
        ...meta === null ? {} : { source: meta.source, commit: meta.commit },
        managed: meta !== null,
        off,
        own: at.own,
        from: at.from
      });
    }
    for (const rule2 of rules2) {
      if (!isRule(rule2) || rule2.action !== "skill.use" || rule2.effect !== "deny" || /[*?]/.test(rule2.resource) || out.has(rule2.resource)) continue;
      if (!skills.has(rule2.resource) && isSkillOff(rules2, rule2.resource)) out.set(rule2.resource, { name: rule2.resource, description: "", scope: "global", managed: false, off: true, own: false, from: "" });
    }
    return [...out.values()].sort((a, b) => compareLex(a.name, b.name));
  }
  /** One installed skill's text, to read before turning it on or removing it. */
  async read(input = {}) {
    const at = (await this.everywhere(await this.findProject(input.project, false))).get(String(input.name));
    if (at === void 0) throw new Error("That skill's text isn't available.");
    const markdown = at.content ?? await readTextFile(at.file, MAX_BYTES_PER_FILE);
    if (markdown === null) throw new Error("That skill's text can't be read.");
    return { markdown, folder: at.file.startsWith("skill://") ? "" : this.short(dirname10(at.file)) };
  }
  short(path) {
    return (path === this.home || path.startsWith(this.home + sep3) ? `~${path.slice(this.home.length)}` : path).replaceAll("\\", "/");
  }
  /** Every skill by name, where OpenCode's wins over a folder read here, and later folders over earlier ones. */
  async everywhere(project) {
    const above = project === null ? [] : await upward(project, this.home);
    const own = [
      ...this.ownRoots("global", null).map((root) => ({ root, scope: "global" })),
      ...project === null ? [] : this.ownRoots("project", project).map((root) => ({ root, scope: "project" }))
    ];
    const compat = [".claude", ".agents"].flatMap((folder) => [this.home, ...above].map((base2, index) => ({ root: join14(base2, folder, "skills"), scope: index === 0 ? "global" : "project" })));
    const parents = above.filter((folder) => folder !== project).flatMap((folder) => this.ownRoots("project", folder).map((root) => ({ root, scope: "project" })));
    const out = /* @__PURE__ */ new Map();
    for (const [list3, mine] of [[compat, false], [parents, false], [own, true]]) {
      for (const { root, scope } of list3) {
        const linked = (await lstat4(root).catch(() => null))?.isSymbolicLink() === true;
        for (const { id, file, link } of await scan(root)) {
          const removable = mine && !link && !linked;
          out.set(id, { file, scope, own: removable, from: removable ? "" : this.short(root), listed: this.discover === void 0 || mine });
        }
      }
    }
    for (const skill of await this.discover?.(project) ?? []) {
      const virtual = skill.path.startsWith("skill://");
      if (!virtual && await stat7(skill.path).catch(() => null) === null) continue;
      const known = out.get(skill.id);
      const same2 = known !== void 0 && resolve10(known.file) === resolve10(skill.path);
      out.set(skill.id, {
        file: skill.path,
        listed: true,
        ...skill.description === void 0 ? {} : { description: skill.description },
        content: skill.content,
        scope: same2 ? known.scope : project !== null && skill.path.startsWith(project + sep3) ? "project" : "global",
        own: same2 && known.own,
        from: same2 ? known.from : virtual ? "OpenCode" : this.short(dirname10(dirname10(skill.path)))
      });
    }
    return out;
  }
  /** Compares each recorded commit with its repository's current HEAD. */
  async updates(input = {}) {
    const updates = [];
    const errors = [];
    const heads = /* @__PURE__ */ new Map();
    const trees = /* @__PURE__ */ new Map();
    const named = await this.named();
    for (const { name, scope, path, single, meta: recorded } of await this.installed(input)) {
      const meta = recorded ?? (scope === "global" && !single ? named.get(name) : void 0);
      if (meta === void 0) continue;
      let head;
      try {
        const key = `${meta.source}\0${meta.ref ?? ""}`;
        let pending = heads.get(key);
        if (pending === void 0) {
          pending = this.resolveRevision(meta.source, meta.ref);
          heads.set(key, pending);
        }
        head = await pending;
      } catch (error) {
        errors.push({ name, error: messageOf(error) });
        continue;
      }
      if (recorded === null) {
        try {
          if (await this.adopt(path, meta, head, trees)) continue;
        } catch (error) {
          errors.push({ name, error: messageOf(error) });
          continue;
        }
      }
      if (head !== meta.commit) updates.push({ name, scope, source: meta.source, from: meta.commit, to: head });
    }
    return { updates, errors };
  }
  /** Sources that `npx skills` wrote down, for skills that were copied here without a record. Their `commit` is empty: what is installed isn't known. */
  async named() {
    const out = /* @__PURE__ */ new Map();
    let lock5;
    try {
      lock5 = JSON.parse(await readTextFile(join14(this.home, ".agents", ".skill-lock.json"), MAX_BYTES_PER_FILE) ?? "null");
    } catch {
      return out;
    }
    for (const [name, each] of Object.entries(plain3(lock5) && plain3(lock5["skills"]) ? lock5["skills"] : {})) {
      if (!plain3(each) || each["sourceType"] !== "github" || typeof each["source"] !== "string" || !validSource(each["source"]) || !validSkillName(name) || typeof each["skillPath"] !== "string") continue;
      const folder = packageDir(each["skillPath"]);
      const skillId = folder ? folder.slice(folder.lastIndexOf("/") + 1) : name;
      const ref = each["ref"];
      if (validSkillName(skillId)) out.set(name, { source: each["source"], skillId, name, commit: "", ...typeof ref === "string" && validRef(ref) ? { ref } : {}, ...folder === null ? {} : { folder }, files: {}, installedAt: 0 });
    }
    return out;
  }
  /** Records the source of a skill that is the same, file for file, as the one there at `commit`. False when it isn't. */
  async adopt(dir, meta, commit, trees) {
    const key = `${meta.source}\0${commit}`;
    if (!trees.has(key)) trees.set(key, this.tree(meta.source, commit));
    const entries = await trees.get(key);
    const located = locate(meta, entries);
    if (located === null) throw new Error(`Couldn't find SKILL.md for \u201C${meta.skillId}\u201D in ${meta.source}.`);
    const shas = new Map(entries.map((entry) => [entry.path, entry.sha]));
    const files = {};
    for (const rel of located.files) {
      const path = join14(dir, ...rel.split("/"));
      const info = await lstat4(path).catch(() => null);
      if (!info?.isFile() || info.size > MAX_BYTES_PER_FILE) return false;
      const bytes = await readFile8(path);
      if (createHash6("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") !== shas.get(located.prefix === "" ? rel : `${located.prefix}/${rel}`)) return false;
      files[rel] = sha256(bytes);
    }
    if (!await matchesInstalled(dir, files)) return false;
    await writeAtomic2(join14(dir, META), JSON.stringify({ ...meta, commit, files, installedAt: Date.now() }, null, 2));
    return true;
  }
  /** The skills in OpenCode's own folders, with what was recorded when this plugin installed them. */
  async installed(input) {
    const out = [];
    for (const scope of await this.scopesFor(input.scope, input.project)) {
      const project = scope === "project" ? await this.findProject(input.project, true) : null;
      for (const root of this.ownRoots(scope, project)) {
        if ((await lstat4(root).catch(() => null))?.isSymbolicLink()) continue;
        for (const { id, file, link } of await scan(root)) {
          const single = basename10(file) !== "SKILL.md" || dirname10(file) === root;
          if (!link) out.push({ name: id, scope, path: single ? file : dirname10(file), single, meta: single ? null : await readMeta(dirname10(file)) });
        }
      }
    }
    return out;
  }
  /**
   * Updates the named skills, or every managed skill in scope when no names are given. A skill whose files changed
   * since it was installed is reported in `conflicts` and left alone until called again with `force`.
   */
  async update(input = {}) {
    const result = { updated: [], unchanged: [], conflicts: [], failures: [] };
    const force = input.force === true;
    const names = Array.isArray(input.names) ? input.names.filter((name) => typeof name === "string") : null;
    if (names !== null && names.length === 0) return result;
    const named = await this.named();
    const candidates = (await this.installed(input)).filter((each) => names === null || names.includes(each.name)).map((each) => ({ ...each, meta: each.meta ?? (each.scope === "global" && !each.single ? named.get(each.name) ?? null : null) }));
    const targets = [];
    if (names === null) {
      for (const candidate of candidates) if (candidate.meta !== null) targets.push({ ...candidate, meta: candidate.meta });
    } else {
      for (const name of names) {
        const found2 = candidates.findLast((candidate) => candidate.name === name && candidate.meta !== null);
        if (found2?.meta) targets.push({ ...found2, meta: found2.meta });
        else if (candidates.some((candidate) => candidate.name === name)) result.failures.push({ name, error: `${name} has no recorded source, so it can't be updated. Find it under Skills and choose Replace.` });
        else result.failures.push({ name, error: `No installed skill is named \u201C${name}\u201D.` });
      }
    }
    const heads = /* @__PURE__ */ new Map();
    for (const target of targets) {
      const { name, path, meta } = target;
      const root = dirname10(path);
      try {
        const before = { path, stamp: await stampOf(path) };
        const key = `${meta.source}\0${meta.ref ?? ""}`;
        let pending = heads.get(key);
        if (pending === void 0) {
          pending = this.resolveRevision(meta.source, meta.ref);
          heads.set(key, pending);
        }
        const commit = await pending;
        if (commit === meta.commit) {
          result.unchanged.push(name);
          continue;
        }
        const entries = await this.tree(meta.source, commit);
        const located = locate(meta, entries);
        if (located === null) throw new Error(`Couldn't find SKILL.md for \u201C${meta.skillId}\u201D in ${meta.source}.`);
        const staged = await this.stage(meta.source, commit, name, meta.skillId, located, root);
        let keep = false;
        try {
          if (!force && !await matchesInstalled(path, meta.files) && !await matchesInstalled(path, staged.files)) {
            result.conflicts.push(name);
            continue;
          }
          await writeFile6(join14(staged.staging, META), JSON.stringify({ source: meta.source, skillId: meta.skillId, name, commit, ...meta.ref === void 0 ? {} : { ref: meta.ref }, ...meta.folder === void 0 ? {} : { folder: located.prefix }, files: staged.files, installedAt: Date.now() }, null, 2));
          await this.place(root, name, staged.staging, before);
          keep = true;
          result.updated.push(name);
        } finally {
          if (!keep) await rm5(staged.staging, { recursive: true, force: true }).catch(() => {
          });
        }
      } catch (error) {
        result.failures.push({ name, error: messageOf(error) });
      }
    }
    return result;
  }
  /** Deletes a skill from OpenCode's own folder. Links are refused, never followed. */
  async remove(input = {}) {
    const name = typeof input.name === "string" ? input.name : "";
    if (!safeName2(name) || name.startsWith(".")) throw new Error("Invalid skill name.");
    const scope = input.scope === "project" ? "project" : "global";
    const project = scope === "project" ? await this.findProject(input.project, true) : null;
    let removed = false;
    for (const root of this.ownRoots(scope, project)) {
      const linked = (await lstat4(root).catch(() => null))?.isSymbolicLink() === true;
      for (const { id, file, link } of await scan(root)) {
        if (id !== name) continue;
        if (link || linked) throw new Error(`\u201C${name}\u201D is a link; remove it yourself.`);
        const target = basename10(file) === "SKILL.md" ? dirname10(file) : file;
        if (!within2(root, target)) continue;
        await rm5(target, { recursive: true, force: true });
        removed = true;
      }
    }
    if (!removed) throw new Error(`No skill named \u201C${name}\u201D is installed${scope === "project" ? " in this project" : ""}.`);
    return { name, scope };
  }
  /**
   * Turns a skill off or on with a `skill.use` rule, in the project's config for a project's skill and in the global one
   * otherwise. OpenCode then leaves it out everywhere: its own tool, its instructions and the list lent to the others.
   */
  toggle(input = {}) {
    const done = this.switching.then(() => this.flip(input));
    this.switching = done.catch(() => {
    });
    return done;
  }
  async flip(input) {
    const name = typeof input.name === "string" ? input.name : "";
    if (name === "" || /[*?\u0000-\u001f]/.test(name)) throw new Error("Invalid skill name.");
    if (typeof input.on !== "boolean") throw new Error("Say whether the skill should be on or off.");
    const on = input.on;
    const project = await this.findProject(input.project, input.scope === "project");
    const global = await configDocs(this.config, GLOBAL_CONFIGS, true);
    const local = project === null ? [] : await configDocs(project, PROJECT_CONFIGS, true);
    const fresh = (folder) => ({ path: join14(folder, "opencode.json"), text: "{}\n", policies: [] });
    if (global.length === 0) global.push(fresh(this.config));
    if (project !== null && local.length === 0) local.push(fresh(project));
    const docs = [...global, ...local];
    const before = docs.map((doc) => JSON.stringify(doc.policies));
    for (const doc of docs) doc.policies = doc.policies.filter((rule3) => !(isRule(rule3) && rule3.action === "skill.use" && eqIgnoreAsciiCase(rule3.resource, name)));
    const rule2 = { action: "skill.use", resource: name, effect: on ? "allow" : "deny" };
    const target = (input.scope === "project" ? local : global).at(-1);
    if (!on || isSkillOff(ruled2(global, local), name)) target.policies.push(rule2);
    if (isSkillOff(ruled2(global, local), name) === on && target !== global.at(-1)) global.at(-1).policies.push(rule2);
    for (const [at, doc] of docs.entries()) {
      if (JSON.stringify(doc.policies) !== before[at]) await writeAtomic2(doc.path, editJsonc(doc.text, "policies", doc.policies.length === 0 ? void 0 : doc.policies));
    }
    return { name, off: !on };
  }
  async rules(project) {
    return ruled2(await configDocs(this.config, GLOBAL_CONFIGS, false), project === null ? [] : await configDocs(project, PROJECT_CONFIGS, false));
  }
  /** The two folder names OpenCode reads. */
  ownRoots(scope, project) {
    const base2 = scope === "global" ? this.config : join14(project, ".opencode");
    return [join14(base2, "skills"), join14(base2, "skill")];
  }
  /** Never into a linked folder: the files would land in whatever it points at, such as `~/.agents`. */
  async installRoot(scope, project) {
    const linked = async (path) => (await lstat4(path).catch(() => null))?.isSymbolicLink() === true;
    for (const root of this.ownRoots(scope, project)) if (!await linked(root) && !(scope === "project" && await linked(dirname10(root)))) return root;
    throw new Error("OpenCode's skills folder is a link, so nothing is installed into it.");
  }
  async findProject(value, required) {
    const given = value === void 0 ? this.project : value;
    if (given === void 0 || given === null || given === "") {
      if (required) throw new Error("Pick a project folder first.");
      return null;
    }
    if (typeof given !== "string" || !isAbsolute3(given)) throw new Error("Project folder must be an absolute path.");
    const folder = resolve10(given);
    const info = await stat7(folder).catch(() => null);
    if (info?.isDirectory() !== true) {
      if (required) throw new Error("That project folder doesn't exist.");
      return null;
    }
    return folder;
  }
  async scopesFor(scope, project) {
    if (scope === "global") return ["global"];
    if (scope === "project") {
      await this.findProject(project, true);
      return ["project"];
    }
    const found2 = await this.findProject(project, false);
    return found2 === null ? ["global"] : ["global", "project"];
  }
  async file(source, commit, repoPath) {
    const path = repoPath.split("/").map(percentEncode).join("/");
    if (!this.closed.has(source)) return this.get(`${this.roots.raw}/${source}/${commit}/${path}`, "GitHub", MAX_BYTES_PER_FILE);
    const found2 = await this.gh(`repos/${source}/contents/${path}?ref=${commit}`);
    if (found2?.encoding !== "base64" || found2.size > MAX_BYTES_PER_FILE) throw new Error(`GitHub sent more than ${MAX_BYTES_PER_FILE} bytes.`);
    return { status: 200, body: Buffer.from(found2.content, "base64") };
  }
  async repoSkills(source, ref, path) {
    const commit = await this.resolveRevision(source, ref);
    const entries = await this.tree(source, commit);
    const all2 = findRepoSkills(source, entries);
    const skills = path === "" ? all2 : all2.filter(({ dir }) => matchesRepoPath(dir, path, all2));
    return { commit, entries, all: all2, skills };
  }
  async writeSkill(entry, name, scope, project, root, commit, located, old) {
    const staged = await this.stage(entry.source, commit, name, entry.skillId, located, root);
    try {
      const description = parseFrontmatter(staged.skillMd)[1] ?? "";
      const meta = {
        source: entry.source,
        skillId: entry.skillId,
        name,
        commit,
        ...entry.ref === void 0 ? {} : { ref: entry.ref },
        files: staged.files,
        installedAt: Date.now()
      };
      await writeFile6(join14(staged.staging, META), JSON.stringify(meta, null, 2));
      await this.place(root, name, staged.staging, old);
      const off = isSkillOff(await this.rules(project), name);
      return { name, description, scope, source: entry.source, commit, managed: true, off, own: true, from: "" };
    } finally {
      await rm5(staged.staging, { recursive: true, force: true }).catch(() => {
      });
    }
  }
  async resolveRevision(source, ref) {
    if (!validSource(source)) throw new Error(`Invalid skill source \u201C${source}\u201D.`);
    if (ref !== void 0 && !validRef(ref)) throw new Error("Invalid GitHub ref.");
    if (ref !== void 0 && OID.test(ref)) return ref;
    const url = `${this.roots.github}/${source}/info/refs?service=git-upload-pack`;
    const { status, body } = await this.get(url, "GitHub", REFS_LIMIT);
    if (status === 401 || status === 403 || status === 404) {
      const repository = await this.gh(`repos/${source}`).catch(() => null);
      if (repository === null) throw new NoRepository(source);
      const found2 = await this.gh(`repos/${source}/commits/${percentEncode(ref ?? repository.default_branch)}`).catch(() => null);
      if (!OID.test(found2?.sha ?? "")) throw new Error(ref === void 0 ? `GitHub's ${source} is empty.` : `GitHub's ${source} has no ${ref}.`);
      this.closed.add(source);
      return found2.sha;
    }
    if (status !== 200) throw new Trouble(`GitHub answered HTTP ${status} for ${source}`, "Try again in a moment.", true);
    let advertisement;
    try {
      advertisement = parseAdvertisement(body);
    } catch (error) {
      throw new Error(`GitHub sent something unexpected for ${source}: ${messageOf(error)}`);
    }
    if (ref === void 0) {
      if (advertisement.head === null) throw new Error(`GitHub sent something unexpected for ${source}: the ref advertisement does not name HEAD`);
      return advertisement.head;
    }
    const candidates = [`refs/heads/${ref}`, `refs/tags/${ref}^{}`, `refs/tags/${ref}`, ref.startsWith("refs/") ? ref : `refs/${ref}`];
    for (const candidate of candidates) {
      const found2 = advertisement.refs.get(candidate);
      if (found2 !== void 0) return found2;
    }
    throw new Error(`GitHub's ${source} has no ${ref}.`);
  }
  async tree(source, commit) {
    const path = `repos/${source}/git/trees/${commit}?recursive=1`;
    if (this.closed.has(source)) return decodeTree(Buffer.from(JSON.stringify(await this.gh(path))));
    const { status, body } = await this.get(`${this.roots.api}/${path}`, "GitHub", TREE_LIMIT);
    if (status !== 200) throw new Error(`GitHub answered HTTP ${status} for ${source}.`);
    return decodeTree(body);
  }
  /** Downloads every file into a hidden temporary folder next to its final place. */
  async stage(source, commit, name, skillId, located, root) {
    await mkdir5(root, { recursive: true }).catch((error) => {
      throw new Error(`Couldn't create the skills folder: ${messageOf(error)}`);
    });
    const staging = join14(root, `.opopencode-staging-${randomUUID6()}`);
    await mkdir5(staging, { recursive: true });
    try {
      const files = {};
      let total = 0;
      for (const rel of located.files) {
        const repoPath = located.prefix === "" ? rel : `${located.prefix}/${rel}`;
        const { status, body } = await this.file(source, commit, repoPath);
        if (status !== 200) throw new Error(`Downloading ${rel} from GitHub answered HTTP ${status}.`);
        total += body.byteLength;
        if (total > MAX_BYTES_PER_SKILL) throw new Error(`Skill \u201C${name}\u201D is larger than ${MAX_BYTES_PER_SKILL / (1024 * 1024)} MiB.`);
        const dst = resolve10(staging, ...rel.split("/"));
        if (!within2(staging, dst) || !isSafeRelPath(rel)) throw new Error(`Refusing unsafe file path \u201C${rel}\u201D.`);
        await mkdir5(dirname10(dst), { recursive: true });
        await writeFile6(dst, body);
        files[rel] = sha256(body);
      }
      const markdown = await readFile8(join14(staging, "SKILL.md")).catch(() => null);
      if (markdown === null) throw new Error(`The download for \u201C${skillId}\u201D has no SKILL.md.`);
      return { staging, files, skillMd: markdown.toString("utf8") };
    } catch (error) {
      await rm5(staging, { recursive: true, force: true }).catch(() => {
      });
      throw error;
    }
  }
  /** `old` is what it takes the place of, as it was when that was decided. */
  place(root, name, staging, old) {
    const done = placing.last.then(() => this.swap(root, name, staging, old));
    placing.last = done.catch(() => {
    });
    return done;
  }
  async swap(root, name, staging, old) {
    const final = join14(root, name);
    if (old !== void 0 && await stampOf(old.path) !== old.stamp) throw new Error(CHANGED);
    const existing = await lstat4(final).catch(() => null);
    if (existing !== null && old?.path !== final) throw new Error(`A skill named \u201C${name}\u201D is already installed. Update it or remove it first.`);
    if (existing?.isSymbolicLink()) throw new Error(`\u201C${name}\u201D is a link; remove it yourself.`);
    if (existing !== null && !existing.isDirectory()) throw new Error(`A file named \u201C${name}\u201D is in the way.`);
    const backup = join14(root, `.opopencode-old-${randomUUID6()}`);
    let moved = false;
    try {
      if (existing !== null) {
        await rename3(final, backup);
        moved = true;
      }
      try {
        await rename3(staging, final);
      } catch (error) {
        if (moved) await rename3(backup, final).catch(() => {
        });
        throw error;
      }
      if (moved) await rm5(backup, { recursive: true, force: true }).catch(() => {
      });
      else if (old !== void 0) await rm5(old.path, { force: true });
    } catch (error) {
      throw new Error(`Couldn't place \u201C${name}\u201D: ${messageOf(error)}`);
    }
  }
  async get(url, label2, limit) {
    let response;
    try {
      response = await fetch(url, { headers: { "user-agent": USER_AGENT, accept: "application/json, text/plain, */*" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (error) {
      throw unreachable(label2, error);
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {
      });
      if (response.status === 429 || response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0") throw rateLimit(response);
      return { status: response.status, body: new Uint8Array() };
    }
    const length = Number(response.headers.get("content-length"));
    if (Number.isFinite(length) && length > limit) {
      await response.body?.cancel().catch(() => {
      });
      throw new Error(`${label2} sent more than ${limit} bytes.`);
    }
    if (!response.body) return { status: response.status, body: new Uint8Array() };
    const reader2 = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (; ; ) {
        const { done, value } = await reader2.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) {
          await reader2.cancel().catch(() => {
          });
          throw new Error(`${label2} sent more than ${limit} bytes.`);
        }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof Error && / sent more than /.test(error.message)) throw error;
      throw unreachable(label2, error);
    } finally {
      reader2.releaseLock();
    }
    return { status: response.status, body: Buffer.concat(chunks, total) };
  }
};
var LINE = 200;
var effectOf = (rules2, action, resource) => (Array.isArray(rules2) ? rules2 : []).findLast((rule2) => wildcard(rule2.action, action) && wildcard(rule2.resource, resource))?.effect;
function skillTool(ctx) {
  const all2 = async () => {
    const found2 = await ctx.skill.list();
    return found2?.data ?? found2;
  };
  const rulesOf = async (agent) => {
    const found2 = await ctx.agent.list().catch(() => null);
    return (found2?.data ?? found2)?.find((each) => each.id === (agent ?? "build"))?.permissions;
  };
  const load = "Load a skill: expert instructions and files for one kind of task. Call it before starting work a skill below covers, or when the user names a skill.";
  return {
    name: "skill",
    reads: true,
    description: load,
    async describe(agent) {
      const rules2 = await rulesOf(agent);
      const lines = (await all2()).filter((skill) => skill.description !== void 0 && skill.autoinvoke !== false && effectOf(rules2, "skill", skill.id) !== "deny").sort((a, b) => compareLex(a.id, b.id)).map((skill) => {
        const text2 = skill.description.replace(/\s+/g, " ").trim();
        return `- ${skill.id}: ${text2.length > LINE ? `${text2.slice(0, LINE).trimEnd()}\u2026` : text2}`;
      });
      return lines.length === 0 ? `${load}
No skills are listed right now.` : `${load}
Skills:
${lines.join("\n")}`;
    },
    input: { type: "object", properties: { id: { type: "string", description: "The skill's id" } }, required: ["id"], additionalProperties: false },
    async execute(input, call) {
      const skill = (await all2()).find((each) => each.id === input.id);
      if (skill === void 0) throw new Error(`No skill is called ${input.id}, or it is turned off.`);
      await ctx.permission.assert({ sessionID: call.sessionID, agent: call.agent, action: "skill", resources: [skill.id], save: [skill.id], metadata: { opopencode: true }, source: { type: "tool", messageID: call.messageID, id: call.id } });
      return { content: await modelOutput(skill) };
    }
  };
}
async function modelOutput(skill) {
  const head = [`<skill_content name="${skill.id}">`, `# Skill: ${skill.id}`, "", skill.content.trim()];
  if (skill.path.startsWith("skill://")) return [...head, "</skill_content>"].join("\n");
  const folder = dirname10(skill.path);
  const files = [];
  if (basename10(skill.path) === "SKILL.md") {
    const entries = await readdir4(folder, { recursive: true, withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join14(entry.parentPath, entry.name);
      if (entry.isFile() && entry.name !== "SKILL.md" && entry.name !== META && !relative6(folder, path).split(sep3).some((part) => FOLDERS.test(part))) files.push(path);
    }
  }
  return [
    ...head,
    "",
    `Base directory for this skill: ${folder}`,
    "Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.",
    "Note: file list is sampled.",
    "",
    "<skill_files>",
    ...files.sort(compareLex).slice(0, 10).map((file) => `<file>${file}</file>`),
    "</skill_files>",
    "</skill_content>"
  ].join("\n");
}

// src/subagent.ts
var SHOWN3 = 12;
var ABOUT = [
  "Start another agent in a child session, on any model the user has in OpenCode, also of another provider.",
  'It always runs in the background: the call returns its sessionID at once, and a `<background-result kind="subagent">` message reaches you when it is done. Don\'t wait, poll or do its work meanwhile: go on with something else, or end your turn.',
  "A new one knows nothing of this chat, so put all it needs in the prompt."
].join("\n");
function modelFor(models, wanted2) {
  const [name, effort, ...more] = wanted2.split("#").map((each) => each.trim());
  if (more.length > 0) throw new Error(`${wanted2} names more than one effort. Write provider/model#effort`);
  const names = models.map((model) => `${model.providerID}/${model.id}`);
  if (!names.includes(name)) {
    const words = name.toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean);
    const near = words.length === 0 ? [] : names.filter((each) => words.every((word) => each.toLowerCase().includes(word)));
    if (near.length > 0) throw new Error(`No model is called ${name}. Those with that in their name: ${near.slice(0, SHOWN3).join(", ")}${near.length > SHOWN3 ? `, and ${near.length - SHOWN3} more` : ""}`);
  }
  const { providerID, id, variant } = pickModel(models, null, name, effort || void 0);
  return `${providerID}/${id}${variant ? `#${variant}` : ""}`;
}
var because = (error) => {
  throw new Error(error?.error?.feedback || error?.feedback || error?.message || "The user did not allow this subagent");
};
function subagentTool(ctx) {
  const all2 = async (domain) => {
    const found2 = await domain.list();
    return found2?.data ?? found2;
  };
  const startable = async (agent) => {
    const agents = await all2(ctx.agent);
    const rules2 = agents.find((each) => each.id === (agent ?? "build"))?.permissions;
    return agents.filter((each) => each.mode !== "primary" && !each.hidden).map((each) => ({ ...each, effect: effectOf(rules2, "subagent", each.id) }));
  };
  return {
    name: "subagent",
    description: ABOUT,
    async describe(agent) {
      const lines = (await startable(agent)).filter((each) => each.effect !== "deny").map((each) => `- ${each.id}: ${(each.description ?? "Only when the user asks for it.").replace(/\s+/g, " ").trim()}`).sort();
      return lines.length === 0 ? ABOUT : `${ABOUT}
Agents:
${lines.join("\n")}`;
    },
    input: object({
      agent: text("Which of the agents listed above. A name that is not there is most likely a model: pick a fitting agent, and name the model in `model`"),
      description: text("The task in 3 to 5 words, shown to the user"),
      prompt: text("The task"),
      model: text("Only when the user asked for a certain model: provider/model, or provider/model#effort. With a part of the name, the answer lists the models that have it. Default: the agent's own model, or else yours"),
      sessionID: text("Only to send more to a subagent you started: the sessionID it was given")
    }, ["agent", "description", "prompt"]),
    async execute(input, call) {
      const own = (await ctx.tool.list()).find((each) => each.id === "subagent");
      if (own === void 0) throw new Error("OpenCode's subagent tool is off");
      const { model, sessionID, ...task } = { ...input, model: input.model?.trim(), sessionID: input.sessionID?.trim() };
      const order = { ...task, ...model ? { model: modelFor(await all2(ctx.model), model) } : {}, ...sessionID ? { sessionID } : {} };
      const asks = call.metadata?.askFirst && (await startable(call.agent)).find((each) => each.id === input.agent)?.effect === "allow";
      const going = () => {
        if (call.signal?.aborted) throw new Error("Stopped");
      };
      going();
      if (asks) await assert(ctx, call, "subagent", [input.agent], order).catch(because);
      going();
      return { content: (await own.execute(order, { ...call, progress: async () => {
      } }).catch(because)).content };
    }
  };
}

// src/updates.ts
import { spawn as spawn4 } from "node:child_process";
import { readFile as readFile9 } from "node:fs/promises";
import { basename as basename11, join as join15 } from "node:path";
import { fileURLToPath as fileURLToPath5 } from "node:url";
var UPDATE_METHODS = ["updates.list", "updates.start", "updates.startAll", "updates.status", "updates.state", "updates.opencode", "updates.plugin"];
var shared3 = globalThis.__opopencode_updates ??= { jobs: /* @__PURE__ */ new Map(), remotes: /* @__PURE__ */ new Map(), pulling: /* @__PURE__ */ new Map() };
var LAST_KEY = "updates.last";
var GIT_TTL = 3e4;
var LATEST_TTL = 6e4;
var OUTPUT_TAIL = 2e3;
var CHOICES2 = ["all", "opencode", "plugin"];
function newerVersion(current, latest) {
  if (latest === "" || latest === current) return false;
  const parts = (value) => value.replace(/^v/, "").split("-")[0].split(".").map((part) => /^\d+$/.test(part) ? Number(part) : NaN);
  const [a, b] = [parts(current), parts(latest)];
  if ([...a, ...b].some((part) => Number.isNaN(part))) return false;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const [x, y] = [a[i] ?? 0, b[i] ?? 0];
    if (x !== y) return y > x;
  }
  return false;
}
var message = (error) => error instanceof Error ? error.message : String(error);
var tail = (text2) => {
  const clean = text2.trim();
  return clean.length <= OUTPUT_TAIL ? clean : `\u2026${clean.slice(-(OUTPUT_TAIL - 1))}`;
};
var plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
var firstLine = (text2) => text2.trim().split(/\r?\n/)[0] ?? "";
async function defaultLatest(version, channel) {
  const url = `https://opencode.ai/update/api/${encodeURIComponent(channel)}/cli/npm?current=${encodeURIComponent(version)}`;
  const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(1e4) });
  if (!response.ok) throw new Error(`OpenCode's update service answered ${response.status}`);
  const data = await response.json();
  return typeof data?.version === "string" ? data.version : null;
}
function opencodeCommand() {
  const name = basename11(process.execPath).toLowerCase();
  return /^opencode(?:-server)?(?:\.exe)?$/.test(name) ? process.execPath : "opencode";
}
function updateHandlers(ctx, computers, options = {}) {
  const app = ctx.app ?? {};
  const pluginDir = options.pluginDir ?? fileURLToPath5(new URL("..", import.meta.url));
  const prefix = `${pluginDir}|`;
  const askFn = options.ask ?? ask;
  const pluginFn = options.plugin ?? plugin;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve11) => setTimeout(resolve11, ms)));
  const pollMs = options.pollMs ?? 1e3;
  const restartTimeoutMs = options.restartTimeoutMs ?? 12e4;
  const upgradeTimeoutMs = options.upgradeTimeoutMs ?? 10 * 6e4;
  const latestFn = options.latest ?? defaultLatest;
  const git2 = options.git ?? (async (args, timeout) => {
    const ran = await run("git", ["-C", pluginDir, ...args], {
      timeout,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" }
    });
    return { code: ran.code, stdout: ran.stdout, stderr: ran.stderr };
  });
  const own = options.own ?? ownServer();
  const packageOf = async (method, path, body) => {
    const answer = await own(method, path, body);
    const source = (answer?.data ?? answer)?.find?.((each) => each.id === "opopencode")?.source;
    return source?.type === "package" ? source : null;
  };
  const upgradeFn = options.upgrade ?? (async () => {
    const ran = await run(opencodeCommand(), ["upgrade"], { timeout: upgradeTimeoutMs });
    return { code: ran.code, output: [ran.stdout, ran.stderr].filter(Boolean).join("\n").trim() };
  });
  const restartFn = options.restart ?? (async () => {
    const child2 = spawn4(opencodeCommand(), ["service", "restart"], { detached: true, windowsHide: true, stdio: "ignore" });
    child2.on("error", () => {
    });
    child2.unref();
  });
  const remoteFor = () => {
    let found2 = shared3.remotes.get(pluginDir);
    if (found2 === void 0) {
      found2 = { job: null };
      shared3.remotes.set(pluginDir, found2);
    }
    return found2;
  };
  const jobKey = (name) => `${prefix}${name.toLowerCase()}`;
  async function readLast() {
    try {
      return await ctx.storage?.get(LAST_KEY) ?? null;
    } catch {
      return null;
    }
  }
  async function writeLast(last) {
    try {
      await ctx.storage?.set(LAST_KEY, last);
    } catch {
    }
  }
  async function readPluginVersion() {
    try {
      const parsed = JSON.parse(await readFile9(join15(pluginDir, "package.json"), "utf8"));
      return typeof parsed?.version === "string" ? parsed.version : "unknown";
    } catch {
      return "unknown";
    }
  }
  async function computeGit(fetchRemote) {
    const version = await readPluginVersion();
    const fail = (state, reason) => ({ version, git: { state, ahead: 0, behind: 0, canPull: false, message: reason } });
    const call = async (args, timeout = 3e4) => {
      try {
        return await git2(args, timeout);
      } catch (error) {
        return { code: 1, stdout: "", stderr: message(error) };
      }
    };
    const installed = await packageOf("GET", "/api/plugin").catch(() => null);
    if (installed !== null) {
      try {
        const outdated = (await packageOf("POST", "/api/plugin/check", { target: installed.target }))?.outdated === true;
        return { version, git: { state: outdated ? "behind" : "up-to-date", ahead: 0, behind: outdated ? 1 : 0, canPull: outdated, message: outdated ? "update available" : "up to date" } };
      } catch (error) {
        return fail("error", `couldn't check for a new version: ${message(error)}`);
      }
    }
    const within3 = await call(["rev-parse", "--show-prefix"]);
    if (within3.code !== 0 || within3.stdout.trim() !== "") return fail("not-git", "not a git checkout; update it where it was installed");
    const status2 = await call(["status", "--porcelain"]);
    if (status2.code !== 0) return fail("error", `couldn't check its git checkout: ${firstLine(status2.stderr || status2.stdout) || "git failed"}`);
    if (status2.stdout.trim() !== "") return fail("changed", "local changes; not updated automatically");
    const upstream = await call(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
    if (upstream.code !== 0) return fail("no-upstream", "no upstream branch; can't tell if it's up to date");
    if (fetchRemote) {
      const fetched = await call(["fetch", "--quiet"], 3e4);
      if (fetched.code !== 0) return fail("error", `couldn't check its git remote: ${firstLine(fetched.stderr || fetched.stdout) || "git fetch failed"}`);
    }
    const count = async (range) => {
      const ran = await call(["rev-list", "--count", range]);
      const value = Number.parseInt(ran.stdout.trim(), 10);
      return ran.code === 0 && Number.isFinite(value) ? value : 0;
    };
    const [behind, ahead] = await Promise.all([count("HEAD..@{u}"), count("@{u}..HEAD")]);
    if (ahead > 0) {
      const both = behind > 0 ? ` and ${plural(behind, "new commit")}` : "";
      return { version, git: { state: "unpushed", ahead, behind, canPull: false, message: `has ${plural(ahead, "unpushed commit")}${both}; not updated automatically` } };
    }
    if (behind > 0) return { version, git: { state: "behind", ahead, behind, canPull: true, message: `update available: ${plural(behind, "new commit")} (git pull --ff-only)` } };
    return { version, git: { state: "up-to-date", ahead: 0, behind: 0, canPull: false, message: "up to date" } };
  }
  async function pluginState(refresh) {
    const remote = remoteFor();
    const version = await readPluginVersion();
    const cached = remote.git;
    if (!refresh && cached !== void 0 && now() - cached.at < GIT_TTL && cached.value.version === version) return cached.value;
    const value = await computeGit(true);
    remote.git = { value, at: now() };
    return value;
  }
  async function checkLatest(refresh) {
    const version = String(app.version ?? "unknown");
    const channel = String(app.channel ?? "latest");
    const key = `${version}|${channel}`;
    const remote = remoteFor();
    if (!refresh && remote.latest !== void 0 && remote.latest.key === key && now() - remote.latest.at < LATEST_TTL) return remote.latest.value;
    let value;
    if (channel === "local" || version === "local" || !/^\d+\.\d+/.test(version)) {
      value = { latest: null, available: null, error: "this copy runs from a source checkout or dev build and doesn't update itself" };
    } else {
      try {
        const latest = await latestFn(version, channel);
        value = latest === null ? { latest: null, available: null, error: "OpenCode's update service didn't name a version" } : { latest, available: newerVersion(version, latest), error: null };
      } catch (error) {
        value = { latest: null, available: null, error: `couldn't reach OpenCode's update service: ${message(error)}` };
      }
    }
    remote.latest = { key, value, at: now() };
    return value;
  }
  async function remoteState(refresh) {
    const version = String(app.version ?? "unknown");
    const channel = String(app.channel ?? "latest");
    const [checked2, pluginStateNow, last] = await Promise.all([checkLatest(refresh), pluginState(refresh), readLast()]);
    const remote = remoteFor();
    return {
      opencode: { version, channel, latest: checked2.latest, available: checked2.available, error: checked2.error },
      plugin: pluginStateNow,
      job: remote.job === null ? null : { ...remote.job },
      last
    };
  }
  async function startOpenCode() {
    const remote = remoteFor();
    if (remote.job !== null) return { started: false, text: "An OpenCode update is already running on this computer." };
    const from = String(app.version ?? "unknown");
    const job = { kind: "opencode", phase: "upgrading", startedAt: now() };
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
        await writeLast({ kind: "opencode", ok: true, restarting: true, skipped, from, at: now(), text: output });
        job.phase = "restarting";
        await restartFn();
        remote.job = null;
      } catch (error) {
        await writeLast({ kind: "opencode", ok: false, from, at: now(), text: `OpenCode's update failed: ${message(error)}` });
        remote.job = null;
      }
    })();
    return { started: true };
  }
  async function pullPlugin() {
    const running2 = shared3.pulling.get(pluginDir);
    if (running2 !== void 0) return running2;
    const work = (async () => {
      const remote = remoteFor();
      const before = await computeGit(true);
      remote.git = { value: before, at: now() };
      const version = before.version;
      if (!before.git.canPull) return { ok: true, updated: false, skipped: true, version, state: before.git.state, message: before.git.message };
      const installed = await packageOf("GET", "/api/plugin").catch(() => null);
      if (installed !== null) {
        try {
          await own("POST", "/api/plugin/update", { targets: [installed.target] });
        } catch (error) {
          return { ok: false, updated: false, version, text: message(error) };
        }
        delete remote.git;
        return { ok: true, updated: true, version: "the newest version", from: version };
      }
      let pulled;
      try {
        pulled = await git2(["pull", "--ff-only"], 12e4);
      } catch (error) {
        return { ok: false, updated: false, version, text: `git pull --ff-only failed: ${message(error)}` };
      }
      if (pulled.code !== 0) {
        return { ok: false, updated: false, version, text: `git pull --ff-only failed: ${tail([pulled.stderr, pulled.stdout].filter(Boolean).join("\n")) || `git exited with code ${pulled.code}`}` };
      }
      const after3 = await computeGit(false);
      remote.git = { value: after3, at: now() };
      return { ok: true, updated: true, version: after3.version, from: version };
    })().finally(() => shared3.pulling.delete(pluginDir));
    shared3.pulling.set(pluginDir, work);
    return work;
  }
  async function activeOn(computer) {
    try {
      const answer = await askFn(computer, "GET", "/api/session/active", void 0, 8e3);
      return Object.keys(answer?.data ?? {}).length;
    } catch (error) {
      return /can't be reached/.test(message(error)) ? "unreachable" : "unknown";
    }
  }
  async function needsConfirm(all2) {
    const checks2 = await Promise.all(all2.map(async (computer) => ({ name: computer.name, active: await activeOn(computer) })));
    return checks2.filter((each) => each.active === "unknown" || typeof each.active === "number" && each.active > 0).map((each) => ({ name: each.name, sessions: typeof each.active === "number" ? each.active : null }));
  }
  function explain2(error, name) {
    const text2 = message(error);
    if (text2.includes("rpc.method_not_found")) return `OPopencode on ${name} is too old to update from here. Update it there first.`;
    if (text2.includes("doesn't have OPopencode")) return `OPopencode isn't running on ${name}.`;
    return text2;
  }
  function publicJob(name) {
    const found2 = shared3.jobs.get(jobKey(name));
    return found2 === void 0 ? null : { ...found2 };
  }
  function addLine(job, line) {
    job.result = job.result === "" ? line : `${job.result}
${line}`;
  }
  function finish(job, ok) {
    job.ok = ok;
    job.phase = "done";
    job.finishedAt = now();
    job.text = ok ? "Done" : "Failed";
  }
  function startJob(computer, choice2) {
    const key = jobKey(computer.name);
    const existing = shared3.jobs.get(key);
    if (existing !== void 0 && existing.finishedAt === null) return existing;
    const job = { name: computer.name, phase: "starting", text: "Starting\u2026", result: "", ok: null, startedAt: now(), finishedAt: null };
    shared3.jobs.set(key, job);
    void runJob(job, computer, choice2).catch((error) => {
      addLine(job, `Update failed: ${message(error)}`);
      finish(job, false);
    });
    return job;
  }
  async function runJob(job, computer, choice2) {
    let ok = true;
    if (choice2 === "all" || choice2 === "plugin") {
      job.phase = "plugin";
      job.text = `Updating OPopencode on ${computer.name}\u2026`;
      try {
        const answer = await pluginFn(computer, "updates.plugin", {}, 15e4);
        if (answer.ok === false) {
          ok = false;
          addLine(job, `Couldn't update OPopencode on ${computer.name}: ${answer.text || "git pull --ff-only failed"}`);
        } else if (answer.updated) {
          addLine(job, answer.from && answer.from !== answer.version ? `Updated OPopencode on ${computer.name} from ${answer.from} to ${answer.version}.` : `Pulled OPopencode on ${computer.name} (version ${answer.version}).`);
        } else {
          addLine(job, `OPopencode on ${computer.name} ${pulledNote(answer) || "is already up to date"}.`);
        }
      } catch (error) {
        ok = false;
        addLine(job, `Couldn't update OPopencode on ${computer.name}: ${explain2(error, computer.name)}`);
      }
    }
    if (choice2 === "all" || choice2 === "opencode") {
      job.phase = "opencode-upgrade";
      job.text = `Updating OpenCode on ${computer.name}\u2026`;
      const result = await updateOpenCode(job, computer);
      addLine(job, result.text);
      if (!result.ok) ok = false;
    }
    finish(job, ok);
  }
  function pulledNote(answer) {
    switch (answer.state) {
      case "changed":
        return "has local changes, so it was left as it is";
      case "unpushed":
        return "has unpushed commits, so it was left as it is";
      case "not-git":
        return "isn't a git checkout, so update it where it was installed";
      case "no-upstream":
        return "has no upstream branch, so git pull can't update it";
      case "error":
        return `couldn't check its git checkout: ${String(answer.message ?? "").replace(/^couldn't check its git checkout: /, "")}`;
      default:
        return "is already up to date";
    }
  }
  async function updateOpenCode(job, computer) {
    let before;
    try {
      before = await askFn(computer, "GET", "/api/info", void 0, 8e3);
    } catch (error) {
      return { ok: false, text: `Couldn't reach ${computer.name}: ${message(error)}` };
    }
    let baselineAt = 0;
    try {
      const state = await pluginFn(computer, "updates.state", { refresh: false }, 3e4);
      baselineAt = typeof state?.last?.at === "number" ? state.last.at : 0;
      const started = await pluginFn(computer, "updates.opencode", {}, 2e4);
      if (started?.started === false) return { ok: false, text: started.text || `An OpenCode update is already running on ${computer.name}.` };
    } catch (error) {
      return { ok: false, text: `Couldn't update OpenCode on ${computer.name}: ${explain2(error, computer.name)}` };
    }
    const startedAt = now();
    let restartSeenAt = null;
    let skipped = false;
    const startRestartClock = () => {
      if (restartSeenAt !== null) return;
      restartSeenAt = now();
      job.phase = "opencode-restart";
      job.text = `Restarting OpenCode on ${computer.name}\u2026`;
    };
    for (; ; ) {
      let info = null;
      try {
        info = await askFn(computer, "GET", "/api/info", void 0, 5e3);
      } catch {
      }
      if (info !== null && typeof info.version === "string") {
        const changed = info.version !== before.version || info.pid !== void 0 && before.pid !== void 0 && info.pid !== before.pid;
        if (changed) {
          return {
            ok: true,
            text: info.version !== before.version ? `Updated OpenCode on ${computer.name} from ${before.version} to ${info.version}.` : skipped ? `OpenCode on ${computer.name} was already the newest version (${info.version}).` : `OpenCode on ${computer.name} restarted on version ${info.version}.`
          };
        }
        try {
          const state = await pluginFn(computer, "updates.state", { refresh: false }, 5e3);
          if (state?.job?.kind === "opencode") {
            job.phase = state.job.phase === "restarting" ? "opencode-restart" : "opencode-upgrade";
            job.text = state.job.phase === "restarting" ? `Restarting OpenCode on ${computer.name}\u2026` : `Updating OpenCode on ${computer.name}\u2026`;
            if (state.job.phase === "restarting") startRestartClock();
          }
          const last = state?.last;
          if (last !== null && last !== void 0 && last.kind === "opencode" && (last.at ?? 0) > baselineAt) {
            if (last.ok === false) return { ok: false, text: `Couldn't update OpenCode on ${computer.name}: ${last.text || "the updater failed"}` };
            skipped ||= last.skipped === true;
            if (last.restarting || last.ok === true) startRestartClock();
          }
        } catch {
        }
      } else {
        startRestartClock();
      }
      const current = now();
      if (restartSeenAt !== null && current - restartSeenAt >= restartTimeoutMs) {
        const seconds = Math.round(restartTimeoutMs / 100) / 10;
        return {
          ok: false,
          text: info !== null ? `OpenCode on ${computer.name} didn't restart (it still answers as version ${info.version}). Restart it there by hand.` : `OpenCode on ${computer.name} didn't come back within ${seconds} seconds of restarting. It may still be starting; check it there.`
        };
      }
      if (current - startedAt >= upgradeTimeoutMs) {
        return { ok: false, text: `Updating OpenCode on ${computer.name} didn't finish within ${Math.round(upgradeTimeoutMs / 6e4)} minutes.` };
      }
      await sleep(pollMs);
    }
  }
  async function list3(input) {
    const refresh = input?.refresh === true;
    const all2 = await computers.list();
    return Promise.all(all2.map(async (computer) => {
      const [infoR, activeR, stateR] = await Promise.allSettled([
        askFn(computer, "GET", "/api/info", void 0, 8e3),
        activeOn(computer),
        pluginFn(computer, "updates.state", { refresh }, 3e4)
      ]);
      const info = infoR.status === "fulfilled" ? infoR.value : null;
      const active = activeR.status === "fulfilled" && typeof activeR.value === "number" ? activeR.value : null;
      const job = publicJob(computer.name);
      if (stateR.status === "fulfilled") {
        const state = stateR.value;
        return {
          name: computer.name,
          url: computer.url,
          active,
          job,
          opencode: { version: info?.version ?? state.opencode.version, latest: state.opencode.latest, available: state.opencode.available, error: state.opencode.error ?? null },
          plugin: state.plugin
        };
      }
      const error = explain2(stateR.reason, computer.name);
      return {
        name: computer.name,
        url: computer.url,
        active,
        job,
        error,
        opencode: {
          version: info?.version ?? null,
          latest: null,
          available: null,
          error: info ? "update OPopencode there first to check and update OpenCode from here" : null
        },
        plugin: null
      };
    }));
  }
  function choiceOf(input) {
    if (input === void 0 || input === null) return "all";
    if (!CHOICES2.includes(input)) throw new Error("Unknown update choice");
    return input;
  }
  async function start3(input) {
    const computer = await computers.named(typeof input?.name === "string" ? input.name : "");
    const choice2 = choiceOf(input?.choice);
    const confirm = await needsConfirm([computer]);
    if (confirm.length > 0 && input?.confirmed !== true) return { started: false, needsConfirm: confirm };
    const job = startJob(computer, choice2);
    return { started: true, job: { ...job } };
  }
  async function startAll(input) {
    const choice2 = choiceOf(input?.choice);
    const all2 = await computers.list();
    const confirm = await needsConfirm(all2);
    if (confirm.length > 0 && input?.confirmed !== true) return { started: [], needsConfirm: confirm };
    for (const computer of all2) startJob(computer, choice2);
    return { started: all2.map((computer) => computer.name), needsConfirm: [] };
  }
  function status() {
    const jobs = {};
    for (const [key, job] of shared3.jobs) if (key.startsWith(prefix)) jobs[job.name] = { ...job };
    return jobs;
  }
  return {
    "updates.list": async (input) => list3(input ?? {}),
    "updates.start": async (input) => start3(input ?? {}),
    "updates.startAll": async (input) => startAll(input ?? {}),
    "updates.status": async () => status(),
    "updates.state": async (input) => remoteState(input?.refresh === true),
    "updates.opencode": async () => startOpenCode(),
    "updates.plugin": async () => pullPlugin()
  };
}

// src/title.ts
var UNNAMED = /^New session - \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
var titleOf = (text2) => text2.replace(/\s+/g, " ").trim().slice(0, 60);
async function nameSession(ctx, sessionID) {
  const unnamed = async () => {
    const found2 = await ctx.session.get({ sessionID });
    return UNNAMED.test((found2?.data ?? found2)?.title ?? "");
  };
  if (!await unnamed()) return;
  const messages = await ctx.session.context({ sessionID });
  const title = titleOf((messages?.data ?? messages).find((message2) => message2.type === "user")?.text ?? "");
  if (title !== "" && await unnamed()) await ctx.session.update({ sessionID, title });
}

// src/todo.ts
var summary = (todos) => {
  if (todos.length === 0) return "Checklist cleared.";
  const now = todos.filter((todo) => todo.status === "in_progress").map((todo) => todo.content);
  return `${todos.filter((todo) => todo.status === "completed").length}/${todos.length} completed.${now.length > 0 ? ` In progress: ${now.join(", ")}. Mark it completed before you move on.` : ""}`;
};
var addTodo = (ctx) => ctx.tool.transform((editor) => editor.add({
  name: "todowrite",
  options: { codemode: false },
  description: "Show the user a checklist of your plan. Use it for work with 3 or more steps, or several tasks at once; skip it for a single simple task. Send the whole list each time. Keep one item in_progress, and mark each one completed as soon as it is done, not at the end.",
  input: object({ todos: { type: "array", description: "The whole list, in order", items: object({ content: text("The step, in a few words"), status: { type: "string", enum: ["pending", "in_progress", "completed", "cancelled"] } }) } }),
  async execute(input, call) {
    await assert(ctx, call, "todowrite", ["*"]);
    return { content: summary(input.todos) };
  }
}));

// src/index.ts
var GUIDANCE = `Never add co-author trailers, "generated with" footers or other agent credits to commits or pull requests.`;
var KEEP_ALIVE = "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK";
var GIT = String.raw`\bgit\s+(?:-[Cc]\s+\S+\s+|-(?![Cc]\s)\S+\s+)*`;
var WITH = String.raw`\b[^|;&\n]*\s`;
var RISKY = [
  [/(?<![\w-])rm\s(?:[^|;&\n]*\s)?-(?:\w*[rf]\w*|-recursive|-force)(?![\w-])|\bfind\b[^|;&\n]*\s-(?:delete\b|exec(?:dir)?\s+rm\b)|Remove-Item\b.*-Recurse|\brd\s+\/s|\brmdir\s+\/s/i, "Deletes files or folders for good."],
  [new RegExp(String.raw`${GIT}push${WITH}(?:--force|--mirror\b|-\w*f\w*(?![\w-])|\+\S)`, "i"), "Overwrites history on the remote."],
  [new RegExp(String.raw`${GIT}push${WITH}(?:--delete\b|-d\b|:\S)`, "i"), "Deletes a branch or tag on the remote."],
  [new RegExp(String.raw`${GIT}(?:reset${WITH}--hard|clean${WITH}-(?:\w*f|-force)|checkout${WITH}(?:--\s|\.(?!\S))|(?:checkout|switch)${WITH}(?:-f\b|--force\b|--discard-changes\b)|restore\s|stash\s+(?:drop|clear)\b)`, "i"), "Throws away uncommitted changes."],
  // Not `-d`, which git refuses for work that is nowhere else.
  [new RegExp(String.raw`${GIT}branch${WITH}-(?:\w*D|-delete\s+--force|-force\s+--delete)\b`), "Deletes a branch, also one that isn't merged."],
  [/\b(curl|wget|iwr|irm)\b.*\|\s*(ba|z)?sh\b|\biex\b/i, "Runs a script straight from the internet."],
  [/\b(npm|pnpm|yarn|cargo)\s+publish\b/i, "Publishes a package for everyone."],
  [/\bdrop\s+(table|database)\b/i, "Deletes a database or table."]
];
var riskOf = (command) => RISKY.find(([pattern]) => pattern.test(command))?.[1];
function limitWarning(providerID, all2 = knownLimits(), model) {
  const windows2 = windowsOf(limitsOf(providerID, all2), model).filter((window2) => window2.used >= 90 || window2.used >= 20 && (window2.ahead ?? 0) >= 10);
  if (windows2.length === 0) return null;
  return `Usage limit notice: ${windows2.map((window2) => inWords(window2)).join("; ")}. Keep doing the task fully, but prefer focused reads over large dumps and avoid repeated retries.`;
}
var mentioned = (text2) => [...new Set([...text2.matchAll(/@session:(ses_[A-Za-z0-9]{26})(?![\w/-])/g)].map((match) => match[1]))];
var any = {};
var SKILLS = ["list", "catalog", "preview", "install", "installRepo", "updates", "update", "remove", "toggle", "read"];
var methods = [
  "limits",
  "name",
  "agents.commands",
  "github.list",
  "github.item",
  "github.comment",
  "github.diff",
  "github.act",
  "github.choices",
  "computers.list",
  "computers.link",
  "computers.back",
  "computers.forget",
  "computers.servers",
  "computers.sessions",
  "sync.state",
  "sync.content",
  "sync.receive",
  "sync.now",
  "sync.status",
  "scheme.get",
  "scheme.set",
  "scheme.sync",
  "secrets.waiting",
  "secrets.answer",
  "permissions.get",
  "permissions.set",
  "permissions.native",
  "sessions.open",
  "sessions.close",
  "sessions.snoozed",
  "window.install",
  "projects.list",
  "projects.archive",
  "projects.remove",
  "settings.get",
  "settings.set",
  "move.send",
  "move.places",
  "move.look",
  "move.receive",
  "move.finish",
  "move.discard",
  "move.holds",
  ...UPDATE_METHODS,
  ...SKILLS.map((name) => `skills.${name}`)
];
var Rpc = { id: "opopencode", methods: Object.fromEntries(methods.map((name) => [name, { input: any, output: any }])), events: { secret: { schema: { type: "object" } }, open: { schema: { type: "object" } } } };
var index_default = {
  id: "opopencode",
  async setup(ctx) {
    const cwd = ctx.location.directory;
    await restoreClaude(ctx.storage);
    const computers = new Computers(ctx.storage);
    const sync = new Sync();
    const skills = new Skills({
      config: configFolder(),
      project: cwd,
      discover: async (directory) => {
        const found2 = await ctx.skill.list(directory ? { location: { directory } } : void 0);
        return found2?.data ?? found2;
      }
    });
    const stopSync = sync.start(() => computers.list());
    const agents = await addAgents(ctx, cwd);
    const isOn = (id) => !(id in KINDS) || agents.on(id);
    const limits2 = async (refresh = false) => {
      await agents.ready;
      const found2 = await ctx.provider.list();
      const providers = found2?.data ?? found2;
      return limits([...providers.map((each) => each.id), ...Object.keys(KINDS)].filter(isOn), refresh, [...READERS.slice(0, 2), ["go", "OpenCode Go", () => readGo(ctx.integration.connection)], ...READERS.slice(2)], claudeEnv(providers.find((each) => each.id === "claude-agent")));
    };
    const switches = permissions(ctx);
    await switches.register();
    const stopRelock = onChange(() => {
      relock();
      remode();
    });
    const held2 = async (sessionID) => {
      const spec2 = await switches.holding(sessionID);
      if (spec2 === null) return null;
      const { program, env } = wrap(spec2, process.platform === "win32" ? process.env.COMSPEC || "C:\\Windows\\System32\\cmd.exe" : "/bin/sh");
      return { shell: program, env };
    };
    const api = ownServer();
    const config = () => api("GET", `/api/config?location[directory]=${encodeURIComponent(cwd)}`);
    const settings = new Settings(ctx.storage, ctx.options ?? {});
    const stopLimit = await limitModels(ctx, async () => (await settings.read()).compactAt, config);
    const moves = new Moves({ computers, store: ctx.storage, own: api, choice: async (sessionID) => {
      const { auto, lock: lock5 } = await switches.get({ sessionID });
      return { auto, lock: lock5 };
    }, choose: (sessionID, choice2) => switches.set({ sessionID, ...choice2 }), opened: (sessionID) => void open.add([], [sessionID]).catch(() => {
    }) });
    const projects = new Projects({
      own: api,
      store: ctx.storage,
      dbPath: () => databasePath(process.env, ctx.app?.channel ?? "prod"),
      autoHide: async () => (await settings.read()).autoHideMissing
    });
    const syncProjects = () => {
      if (ctx.app) void projects.syncMissing().catch(() => {
      });
    };
    const syncTimer = ctx.app ? setInterval(syncProjects, 6e4) : null;
    syncTimer?.unref?.();
    syncProjects();
    const lsp = languageTools(ctx);
    await ctx.tool.hook("execute.before", lsp.before);
    await ctx.tool.hook("execute.after", lsp.after);
    const tools = [...baseTools(ctx, computers, limits2, held2), ...moreTools(ctx, computers), ...moveTools(ctx, moves), ...lsp.tools];
    await addTools(ctx, tools);
    await addTodo(ctx);
    const guidance = async () => (await settings.read()).noCredits ? GUIDANCE : "";
    await ctx.session.hook("context", async (event) => {
      if (event.model.providerID in KINDS) {
        offerCode(event);
        void nameSession(ctx, event.sessionID).catch(() => {
        });
      }
      const text2 = await guidance();
      if (text2) event.system.push({ type: "text", text: text2 });
    });
    const told2 = /* @__PURE__ */ new Map();
    await ctx.session.hook("experimental.step", async (event) => {
      if (!event.first) return;
      void limits2().catch(() => {
      });
      if (!(await settings.read()).limitNudge) return;
      const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => null);
      const provider = session?.model?.providerID ?? session?.data?.model?.providerID;
      const model = session?.model?.id ?? session?.data?.model?.id;
      const warning = provider === void 0 ? null : limitWarning(provider, void 0, model);
      const level = warning === null ? "" : windowsOf(limitsOf(provider), model).map((window2) => `${window2.label}${window2.used >= 90}`).join();
      if (warning === null || told2.get(event.sessionID) === level) return;
      told2.set(event.sessionID, level);
      event.messages.push({ text: warning, description: "Told the agent about your usage limit" });
    });
    const askCheck = checkBeforeDone(ctx, api, async () => (await settings.read()).checkDone);
    await ctx.session.hook("experimental.idle", (event) => askCheck(event).catch(() => {
    }));
    await ctx.session.hook("retry", async (event) => {
      const body = event.error?.response?.body;
      if (typeof body === "string") {
        try {
          await rememberClaude(JSON.parse(body));
        } catch {
        }
      }
      const { onLimit, backup } = await settings.read();
      if (onLimit === "stop" || !isLimitError(event.error.message)) return;
      const now = Date.now();
      await limits2(true).catch(() => {
      });
      const known = knownLimits();
      let reset = resetOf(limitsOf(event.model.providerID, known), now, event.model.id);
      if (reset === null && event.model.providerID === "claude-agent" && typeof event.error.retryAfterMs === "number") reset = now + event.error.retryAfterMs;
      if (onLimit === "switch" && backup !== null) {
        const switched = await (async () => {
          const [session, models] = (await Promise.all([ctx.session.get({ sessionID: event.sessionID }), ctx.model.list()])).map((found2) => found2?.data ?? found2);
          const next = backupFor(backup, [event.model, session.model], models, (id) => limitsOf(id, known));
          if (next !== null) await ctx.session.switchModel({ sessionID: event.sessionID, model: next });
          return next !== null;
        })().catch(() => false);
        if (switched) {
          event.decision = { retry: true, delay: 0 };
          return;
        }
      }
      if (reset !== null) event.decision = { retry: true, delay: reset - Date.now() + 6e4 };
    });
    const askUser = async (sessionID, title, fields) => {
      const form = await ctx.session.form.create({ sessionID, title, fields, metadata: { kind: "question", opopencode: true } });
      return new Promise((resolve11) => answers.set(form.id ?? form.data?.id, resolve11));
    };
    const own = commands({ ask: askUser, limits: limits2, showLeft: async () => (await settings.read()).showLeft, switches, computers, moves });
    await ctx.command.transform((editor) => {
      for (const each of own) editor.add(each);
    });
    await ctx.permission.hook("evaluate", (event) => switches.evaluate(event, riskOf));
    const lent = [...tools, skillTool(ctx), subagentTool(ctx)];
    const host = {
      cwd,
      instructions: guidance,
      tools: () => lent,
      auto: switches.auto,
      locked: switches.locked,
      holding: switches.holding,
      messageOf: async (sessionID) => {
        const result = await ctx.session.context({ sessionID });
        return (result?.data ?? result).findLast((message2) => message2.type === "assistant")?.id;
      },
      keepAlive: async () => {
        const prompt = lastOf(await config().catch(() => null), (info) => info.warming?.prompt);
        return typeof prompt === "string" && prompt !== "" ? prompt : KEEP_ALIVE;
      },
      load: (key) => ctx.storage.get(key),
      save: (key, value) => ctx.storage.set(key, value),
      permit: (sessionID, agent, request) => ctx.permission.assert({ sessionID, ...agent ? { agent } : {}, ...request, metadata: { ...request.metadata, opopencode: true } }),
      ask: askUser,
      settle: async (sessionID) => {
        const [asks, forms] = await Promise.all([ctx.permission.list({ sessionID }), ctx.session.form.list({ sessionID })]);
        for (const ask2 of asks?.data ?? asks) if (ask2.metadata?.opopencode) await ctx.permission.reply({ sessionID, requestID: ask2.id, decision: "reject" }).catch(() => {
        });
        for (const form of forms?.data ?? forms) if (form.metadata?.opopencode) await ctx.session.form.cancel({ sessionID, formID: form.id }).catch(() => {
        });
      },
      refer: async (text2) => Promise.all(mentioned(text2).map(async (sessionID) => {
        const [session, messages] = await Promise.all([ctx.session.get({ sessionID }), ctx.session.context({ sessionID })]).catch(() => [null, null]);
        if (messages === null) return `The session ${sessionID} could not be read.`;
        return `<referenced_session id="${sessionID}" title=${JSON.stringify((session?.data ?? session)?.title ?? "")}>
${transcript(messages?.data ?? messages)}
</referenced_session>`;
      })),
      wake: async (sessionID, name) => {
        const session = await ctx.session.get({ sessionID });
        if (KINDS[(session?.data ?? session)?.model?.providerID]?.name !== name) return;
        await ctx.session.synthetic({ sessionID, text: `[${name} went on by itself after a background task]`, description: `${name} continued` });
      }
    };
    void (async () => {
      if (await ctx.storage.get("auto.gone")) return;
      const found2 = await ctx.agent.list();
      if ((found2?.data ?? found2).some((agent) => agent.id === "auto")) return;
      let cursor;
      do {
        const page = await ctx.session.list(cursor ? { cursor } : { limit: 100 });
        for (const session of page.data ?? page) if (session.agent === "auto") await ctx.session.switchAgent({ sessionID: session.id, agent: "build" }).catch(() => {
        });
        cursor = page.cursor?.next;
      } while (cursor);
      await ctx.storage.set("auto.gone", true);
    })().catch(() => {
    });
    for (const kind of Object.values(KINDS)) {
      await ctx.aisdk.hook("sdk", (event) => {
        event.sdk = { languageModel: (id) => languageModel(kind.id, id, host) };
      }, { providerID: kind.id });
      await ctx.aisdk.hook("language", (event) => {
        event.language = languageModel(kind.id, String(event.model.modelID ?? event.model.id), host);
      }, { providerID: kind.id });
      await ctx.session.hook("model.request", (event) => {
        Object.assign(event.headers, { "x-opopencode-session": event.sessionID, "x-opopencode-kind": event.kind, "x-opopencode-agent": event.agent ?? "", "x-opopencode-effort": event.model.variant ?? "" });
      }, { providerID: kind.id });
      await ctx.session.hook("title", (event) => {
        const first2 = event.messages.find((message2) => message2.role === "user")?.content;
        const text2 = (typeof first2 === "string" ? first2 : (first2 ?? []).map((part) => part.text ?? "").join(" ")).trim();
        const said4 = titleOf(/<message>\s*([\s\S]*?)\s*<\/message>/.exec(text2)?.[1] ?? text2);
        if (said4) event.result = said4;
      }, { providerID: kind.id });
    }
    for (const name of ["context", "compaction", "generate", "title"]) await ctx.session.hook(name, (event) => {
      if (name === "compaction" || !(event.model.providerID in KINDS)) plainHistory(event.messages);
    });
    const open = new OpenSessions(ctx.storage, (sessionID) => ctx.session.get({ sessionID }), (state) => void registration.events.emit("open", state).catch(() => {
    }));
    const handlers = {
      "limits": async (input) => (await limits2(input?.refresh === true)).map((plan) => ({ ...plan, windows: plan.windows.map((window2) => ({ ...window2, clock: window2.resetsAt === null ? null : clock(window2.resetsAt) })) })),
      "github.list": ({ kind, search, state, limit }) => list(cwd, kind, search ?? "", state, limit),
      "github.diff": ({ number }) => diff(cwd, number),
      "github.act": async ({ kind, number, act: act2 }) => ({ text: await act(cwd, kind, number, act2) }),
      "github.choices": ({ kind }) => choices2(cwd, kind),
      "github.item": ({ kind, number }) => item(cwd, kind, number),
      "github.comment": async ({ kind, number, body }) => {
        await comment(cwd, kind, number, body);
        return {};
      },
      "computers.list": async () => (await computers.list()).map(({ name, url }) => ({ name, url })),
      // With an invite the other computer links back. When it can't, the link still works one way.
      "computers.link": async ({ link, invite }) => {
        const name = await computers.link(link);
        const problem2 = invite === void 0 ? "OpenCode here couldn't make a pairing code" : await computers.invite(name, invite).then(() => null, (error) => error instanceof Error ? error.message : String(error));
        return { name, problem: problem2 };
      },
      "computers.back": async (input) => {
        await computers.back(input);
        return {};
      },
      "computers.forget": async ({ name, told: told3 }) => {
        await (told3 === true ? computers.forget(name) : computers.part(name));
        return {};
      },
      // With the access tokens, for the window to open their sessions. Whoever may call this already has full access here.
      "computers.servers": () => computers.known(),
      "computers.sessions": async ({ name }) => sessionsOn(await computers.named(name)),
      "sessions.open": ({ ids, opened }) => {
        const again = Array.isArray(opened) ? opened : [];
        for (const id of again) keepOpen(id);
        return open.add(Array.isArray(ids) ? ids : [], again);
      },
      // Asked for a session at work, which goes on and is archived when it is done.
      "sessions.close": ({ id }) => {
        closeAfterTurn(ctx, id);
        return open.remove(id);
      },
      "sessions.snoozed": ({ dir }) => savedTabs(String(dir)),
      "projects.list": async () => {
        await projects.syncMissing().catch(() => {
        });
        return projects.list();
      },
      "projects.archive": ({ id, archived }) => projects.archive(id, archived !== false),
      "projects.remove": ({ id, onlyEmpty }) => projects.remove(id, { onlyEmpty: onlyEmpty === true }),
      "settings.get": () => settings.read(),
      "settings.set": async (input) => {
        const next = await settings.set(input ?? {});
        if (input && typeof input === "object" && "autoHideMissing" in input) await projects.syncMissing().catch(() => {
        });
        if (input && typeof input === "object" && "compactAt" in input) await relimit();
        return next;
      },
      // scripts/dev.mjs hands the window its half itself.
      "window.install": async ({ dir }) => process.env.OPOPENCODE_DEV ? null : installWindow(String(dir)),
      ...moveMethods(moves),
      ...updateHandlers(ctx, computers),
      ...Object.fromEntries(SKILLS.map((name) => [`skills.${name}`, (input) => skills[name](input ?? {})])),
      "name": () => ownName(),
      "scheme.get": () => ownScheme(ctx.storage),
      "scheme.set": ({ scheme, time: time2 }) => publishScheme(ctx.storage, { scheme, time: time2 }),
      "scheme.sync": async (input) => syncScheme(ctx.storage, await computers.list(), input),
      "sync.state": () => sync.state(),
      "sync.content": ({ keys }) => sync.content(keys),
      "sync.receive": ({ state, contents, more }) => sync.apply(state, contents, more === true),
      "sync.now": async ({ name }) => sync.run(await computers.named(name)),
      "sync.status": async () => sync.status(),
      "secrets.waiting": async () => [...waiting.values()].map(({ id, sessionID, title, command }) => ({ id, sessionID, title, command })),
      "agents.commands": () => agents.commands(),
      "permissions.get": (input) => switches.get(input),
      "permissions.set": (input) => switches.set(input),
      "permissions.native": ({ dir }) => savedAccept(String(dir)),
      "secrets.answer": async ({ id, secret }) => {
        waiting.get(id)?.answer(secret);
        return {};
      }
    };
    const registration = await ctx.rpc.register(Rpc, Object.fromEntries(methods.map((name) => [name, async (input) => {
      try {
        return JSON.parse(JSON.stringify({ value: await handlers[name](input ?? {}) }));
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    }])));
    const announce = (each) => void registration.events.emit("secret", each).catch(() => {
    });
    announcers.add(announce);
    let live = true;
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["form.replied", "form.cancelled", "session.deleted", "session.archived", "session.inbox.enqueued", "session.execution.interrupted", "session.execution.succeeded", "session.execution.failed", "session.step.ended", "session.step.failed", "project.updated"] })) {
        if (!live) return;
        if (event.type === "project.updated") {
          syncProjects();
          continue;
        }
        if (event.type === "session.step.ended") {
          const info = claudeRateLimitOf(event.data?.native);
          if (info !== void 0) await rememberClaude(info).catch(() => {
          });
          continue;
        }
        if (event.type === "session.step.failed") {
          const body = event.data?.error?.response?.body;
          if (typeof body === "string") {
            try {
              await rememberClaude(JSON.parse(body)).catch(() => {
              });
            } catch {
            }
          }
          continue;
        }
        if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed") {
          closeIfEnded(ctx, event.data.sessionID);
          left(event.data.sessionID, new Date(event.created ?? Date.now()).getTime());
          continue;
        }
        if (event.type === "session.execution.interrupted") {
          void host.settle(event.data.sessionID).catch(() => {
          });
          closeIfEnded(ctx, event.data.sessionID);
          left(event.data.sessionID, new Date(event.created ?? Date.now()).getTime());
          if (event.data.reason === "user" || event.data.reason === "inactivity") interrupt(event.data.sessionID, new Date(event.created ?? Date.now()).getTime());
          continue;
        }
        if (event.type === "session.inbox.enqueued") {
          if (event.data.item?.type === "user" && event.data.item.delivery === "steer" && !steered.has(event.data.inboxID)) {
            steered.add(event.data.inboxID);
            steer(event.data.sessionID, event.data.item.payload?.text ?? "");
          }
          if (event.data.item?.type === "user") keepOpen(event.data.sessionID);
          if (servesWindows() && event.data.item?.type === "user") void open.add([], [event.data.sessionID]).catch(() => {
          });
          continue;
        }
        if (event.type === "session.archived" || event.type === "session.deleted") void open.remove(event.data?.sessionID).catch(() => {
        });
        if (event.type === "session.archived") continue;
        const id = event.data?.id;
        const answer = event.type === "form.replied" ? event.data.answer?.answer : null;
        if (event.type.startsWith("form.")) {
          answers.get(id)?.(event.type === "form.replied" ? event.data.answer : null);
          answers.delete(id);
          const question = asked.get(id);
          asked.delete(id);
          if (question !== void 0 && answer !== null) await question.ctx.session.prompt({ sessionID: event.data.sessionID, text: `> ${question.question}

${answer}`, delivery: "steer" }).catch(() => {
          });
        } else {
          endChat(event.data?.sessionID);
          await switches.forget(event.data?.sessionID).catch(() => {
          });
        }
      }
    })().catch(() => {
    });
    return () => {
      if (syncTimer) clearInterval(syncTimer);
      stopSync();
      void stopLsp(cwd);
      live = false;
      stopRelock();
      stopLimit();
      announcers.delete(announce);
      agents.stop();
    };
  }
};
var answers = globalThis.__opopencode_answers2 ??= /* @__PURE__ */ new Map();
var steered = globalThis.__opopencode_steered ??= /* @__PURE__ */ new Set();
export {
  Rpc,
  index_default as default,
  limitWarning,
  mentioned,
  riskOf
};
