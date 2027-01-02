import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { AGY, endChat, type Host, interrupt, KINDS, languageModel, left, offerCode } from "../src/acp.ts";
import { Agent } from "../src/acp-client.ts";
import { Computers } from "../src/computers.ts";
import { AGENT } from "./fake-agent.ts";
import { type Offered, ownCall, problemWith, ToolServer } from "../src/mcp.ts";
import { closeSessionTool } from "../src/more-tools.ts";

type Json = any;
const folder = mkdtempSync(join(tmpdir(), "opopencode-mcp-"));
after(() => rm(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
// Titles and summaries run from a settings folder in the user's home.
process.env.HOME = process.env.USERPROFILE = folder;

const tool = (name: string, execute: Offered["execute"], more: Partial<Offered> = {}): Offered => ({ name, description: `Does ${name}`, input: { type: "object", properties: { command: { type: "string" } }, required: [], additionalProperties: false }, execute, ...more });
const auth = (entry: Json) => ({ authorization: entry.headers[0].value, "content-type": "application/json" });
const post = (entry: Json, message: Json, headers: Json = {}, signal?: AbortSignal) => fetch(entry.url, { method: "POST", headers: { ...auth(entry), ...headers }, body: typeof message === "string" ? message : JSON.stringify(message), signal });
let ids = 0;
const rpc = async (entry: Json, method: string, params: Json = {}, signal?: AbortSignal): Promise<Json> => (await post(entry, { jsonrpc: "2.0", id: ++ids, method, params }, {}, signal)).json();
const callTool = async (entry: Json, name: string, input: Json = {}, signal?: AbortSignal) => (await rpc(entry, "tools/call", { name, arguments: input }, signal)).result;
const until = async (done: () => unknown) => { for (let tries = 0; !done(); tries++) { assert.ok(tries < 200, "it never happened"); await new Promise((resolve) => setTimeout(resolve, 20)); } };
/** A tool that ends only when told to, or when it is stopped. */
const slow = () => {
  const state = { stopped: false, runs: 0, finish: (_: string) => {} };
  return { state, tool: tool("slow", (_, call) => new Promise((resolve, reject) => { state.runs++; state.finish = (content) => resolve({ content }); call.signal.addEventListener("abort", () => { state.stopped = true; reject(new Error("aborted")); }); })) };
};
const serve = async (t: Json, tools: Offered[], patience = 10_000, context: Json = async () => ({ sessionID: "s" })) => {
  const server = await ToolServer.start({ tools: () => tools, context, patience });
  t.after(() => server.close());
  return server;
};

test("an MCP client can start, list and call", async (t) => {
  const { entry } = await serve(t, [tool("echo", async (input, call) => ({ content: `${input.command} for ${call.sessionID}` }), { reads: true }), tool("broken", async () => { throw new Error("It broke"); })]);
  assert.equal(entry.type, "http");
  assert.match(entry.url, /^http:\/\/127\.0\.0\.1:\d+\//);
  const started = (await rpc(entry, "initialize", { protocolVersion: "2025-06-18", capabilities: {} })).result;
  assert.equal(started.protocolVersion, "2025-06-18");
  assert.ok(started.capabilities.tools);
  // A client that wants a version this server lacks is offered one it has.
  assert.equal((await rpc(entry, "initialize", { protocolVersion: "1999-01-01" })).result.protocolVersion, "2025-11-25");
  const told = await post(entry, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.deepEqual([told.status, await told.text()], [202, ""]);
  assert.deepEqual((await rpc(entry, "ping")).result, {});
  const { tools } = (await rpc(entry, "tools/list")).result;
  assert.deepEqual(tools.map((each: Json) => each.name), ["echo", "broken", "wait_for_tool"]);
  assert.equal(tools[0].inputSchema.type, "object");
  assert.deepEqual(tools.map((each: Json) => each.annotations?.readOnlyHint === true), [true, false, true]);
  assert.deepEqual(await callTool(entry, "echo", { command: "hi" }), { content: [{ type: "text", text: "hi for s" }] });
  assert.deepEqual(await callTool(entry, "broken"), { content: [{ type: "text", text: "It broke" }], isError: true });
  assert.match((await callTool(entry, "echo", { command: 5 })).content[0].text, /command must be a string/);
  assert.equal((await rpc(entry, "tools/call", { name: "nope" })).error.code, -32602);
  assert.equal((await rpc(entry, "resources/list")).error.code, -32601);
});

test("session_close is offered and runs through MCP", async (t) => {
  const log: string[] = [];
  const asks: Json[] = [];
  let deny = false;
  const ctx: Json = { location: { directory: "." }, permission: { assert: async (input: Json) => { asks.push(input); if (deny) throw new Error("Permission denied"); } }, tool: { list: async () => [{ id: "opencode_session_interrupt", execute: async ({ sessionID }: Json) => { log.push(`stop ${sessionID}`); } }] }, session: {
    get: async ({ sessionID }: Json) => ({ id: sessionID, title: sessionID === "ses_other" ? "Other" : "Caller" }),
    update: async ({ sessionID, archived }: Json) => { log.push(`${archived ? "close" : "open"} ${sessionID}`); },
  } };
  const server = await serve(t, [closeSessionTool(ctx, new Computers({ get: async () => undefined, set: async () => {} }))]);
  const names = (await rpc(server.entry, "tools/list")).result.tools.map((each: Json) => each.name);
  assert.ok(names.includes("session_close"));
  const result = await callTool(server.entry, "session_close", { session: "ses_other" });
  assert.match(result.content[0].text, /^Closed “Other”\.$/);
  assert.deepEqual(log, ["stop ses_other", "close ses_other"]);
  assert.equal(asks[0].action, "opopencode_close_session");
  deny = true;
  assert.equal((await callTool(server.entry, "session_close", { session: "ses_other" })).isError, true);
  assert.deepEqual(log, ["stop ses_other", "close ses_other"]);
});

test("only the agent it was started for gets in", async (t) => {
  let ran = 0;
  const { entry } = await serve(t, [tool("run", async () => { ran++; return { content: "" }; })]);
  const other = await serve(t, []);
  const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run", arguments: {} } };
  assert.equal((await post(entry, call, { authorization: "" })).status, 401);
  assert.equal((await post(entry, call, { authorization: other.entry.headers[0].value })).status, 401);
  assert.equal((await post(entry, call, { origin: "http://127.0.0.1" })).status, 403);
  // fetch won't send another Host, which a page under a rebound name would.
  const rebound = await new Promise((resolve, reject) => request(entry.url, { method: "POST", headers: { ...auth(entry), host: "evil.example" } }, (answer) => { answer.resume(); resolve(answer.statusCode); }).on("error", reject).end(JSON.stringify(call)));
  assert.equal(rebound, 403);
  assert.equal((await fetch(entry.url, { headers: auth(entry) })).status, 405);
  assert.equal((await post(entry, "{")).status, 400);
  assert.equal((await post(entry, [call])).status, 400);
  assert.equal((await post(entry, call, { "mcp-protocol-version": "1999-01-01" })).status, 400);
  assert.equal(ran, 0);
  assert.equal((await post(entry, call, { "mcp-protocol-version": "2025-11-25" })).status, 200);
  assert.equal(ran, 1);
});

test("a tool that outlasts the agent's patience is handed over, not run twice", async (t) => {
  const { tool: waiting, state } = slow();
  const { entry } = await serve(t, [waiting], 60);
  const first = await callTool(entry, "slow");
  assert.notEqual(first.isError, true);
  const id = /id "(\w+)"/.exec(first.content[0].text)![1]!;
  assert.match((await callTool(entry, "wait_for_tool", { id })).content[0].text, new RegExp(`id "${id}"`));
  state.finish("done at last");
  assert.equal((await callTool(entry, "wait_for_tool", { id })).content[0].text, "done at last");
  assert.equal(state.runs, 1);
  assert.equal((await callTool(entry, "wait_for_tool", { id })).isError, true);
});

test("cancelling a call stops its tool; cancelling a wait doesn't", async (t) => {
  const { tool: waiting, state } = slow();
  const server = await serve(t, [waiting], 300);
  const { entry } = server;
  const hungUp = new AbortController();
  const lost = callTool(entry, "slow", {}, hungUp.signal).catch(() => {});
  await until(() => state.runs === 1);
  hungUp.abort();
  await lost;
  await until(() => state.stopped);

  state.stopped = false;
  const told = post(entry, { jsonrpc: "2.0", id: "x1", method: "tools/call", params: { name: "slow", arguments: {} } });
  await until(() => state.runs === 2);
  await post(entry, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "x1" } });
  await told;
  assert.equal(state.stopped, true);

  state.stopped = false;
  const id = /id "(\w+)"/.exec((await callTool(entry, "slow")).content[0].text)![1]!;
  const left = new AbortController();
  const wait = callTool(entry, "wait_for_tool", { id }, left.signal).catch(() => {});
  setTimeout(() => left.abort(), 50);
  await wait;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(state.stopped, false);
  server.close();
  assert.equal(state.stopped, true);
  await assert.rejects(rpc(entry, "ping"));
});

test("only the plugin's own tools are taken for its own", () => {
  const name = (call: Json) => ownCall(call)?.name;
  assert.deepEqual(ownCall({ title: "x", rawInput: { code: "1" }, _meta: { tool_name: "opopencode_execute", effect_kind: "tool" } }), { name: "execute", input: { code: "1" } });
  assert.equal(name({ title: "opopencode_execute", _meta: { tool_name: "bash" } }), undefined);
  assert.deepEqual(ownCall({ name: "mcp_opopencode_run_check", rawInput: { command: "npm test", toolSummary: "Test" } }), { name: "run_check", input: { command: "npm test" } });
  assert.equal(name({ name: "call_mcp_tool", rawInput: { ServerName: "opopencode", ToolName: "usage_limits", Arguments: {} } }), "usage_limits");
  assert.equal(name({ name: "call_mcp_tool", rawInput: { ServerName: "other", ToolName: "usage_limits" } }), undefined);
  assert.equal(name({ name: "run_command", title: "Run mcp_opopencode_usage_limits", rawInput: { CommandLine: "mcp_opopencode_usage_limits" } }), undefined);
  assert.equal(name({ title: "mcp_opopencode_usage_limits" }), undefined);
  assert.equal(name({ name: "mcp_other_opopencode_run_check" }), undefined);
});

test("input is checked as deep as the schema goes", () => {
  const schema = { type: "object", properties: { options: { type: "array", items: { type: "object", properties: { label: { type: "string" } }, required: ["label"] } }, count: { type: "integer" } }, required: ["options"], additionalProperties: false };
  assert.equal(problemWith(schema, { options: [{ label: "a" }], count: 2 }), null);
  for (const bad of [{}, { options: "a" }, { options: [{}] }, { options: [], count: 1.5 }, { options: [], extra: 1 }, { options: null }, [], null]) assert.notEqual(problemWith(schema, bad), null, JSON.stringify(bad));
});

// An agent that does as the prompt says: {"call": tool, "input": …} calls a tool of the first MCP server, after asking.
const script = join(folder, "agent.mjs");
writeFileSync(script, AGENT);
Object.assign(KINDS[AGY]!, { program: process.execPath, args: [script] });

const lend = (tools: Offered[], permit: Host["permit"] = async () => {}) => {
  const stored = new Map<string, Json>();
  const host: Host = { cwd: folder, instructions: async () => "", keepAlive: async () => "stay warm", load: async (key) => stored.get(key), save: async (key, value) => { stored.set(key, value); }, permit, ask: async () => null, settle: async () => {}, refer: async () => [], wake: async () => {}, tools: () => tools, auto: async () => false, locked: async () => null, holding: async () => null, messageOf: async (sessionID) => `message of ${sessionID}` };
  return host;
};
/** One turn of a chat, as OpenCode runs it: the whole conversation goes along every time. */
const chat = (t: Json, sessionID: string, host: Host) => {
  t.after(() => endChat(sessionID));
  const prompt: Json[] = [];
  return async (text: string, agent = "build", kind = "primary") => {
    prompt.push({ role: "user", content: [{ type: "text", text }] });
    const done = await languageModel(AGY, "default", host).doGenerate({ prompt: [...prompt], headers: { "x-opopencode-session": sessionID, "x-opopencode-kind": kind, "x-opopencode-agent": agent } });
    prompt.push({ role: "assistant", content: done.content });
    return done.content[0].text as string;
  };
};

test("an agent's call to a plugin tool runs as its session, and only the tool itself asks", async (t) => {
  const asked: string[] = [];
  const calls: Json[] = [];
  const say = chat(t, "ses_a", lend([tool("run_check", async (_, call) => { calls.push(call); return { content: "Passed" }; })], async (_, __, request) => { asked.push(request.action); }));
  assert.equal(await say('{"call":"run_check","input":{"command":"x"}}'), "Passed");
  assert.deepEqual(asked, []);
  const { signal, id, ...call } = calls[0];
  // "Ask first" is what Build means with Antigravity, so the tool's own question has to carry it.
  assert.deepEqual(call, { sessionID: "ses_a", agent: "build", messageID: "message of ses_a", metadata: { opopencode: true, askFirst: true } });
  assert.match(id, /^op_c\d+_1$/);
  assert.ok(signal instanceof AbortSignal);
  // Another server's tool, and a name the plugin doesn't offer, are the user's to allow.
  assert.equal(await say('{"call":"run_check","server":"other"}'), "ran elsewhere");
  await say('{"call":"invented"}');
  assert.equal(asked.length, 2);
  assert.equal(calls.length, 1);
});

test("an agent's own shell knows the OpenCode session it is in", async (t) => {
  assert.equal(await chat(t, "ses_shell", lend([]))("session"), "ses_shell");
});

test("in Plan mode only tools that read run", async (t) => {
  let ran = 0;
  const say = chat(t, "ses_plan", lend([tool("change", async () => { ran++; return { content: "changed" }; }), tool("look", async () => ({ content: "looked" }), { reads: true })]));
  assert.match(await say('{"call":"change"}', "plan"), /Plan mode/);
  assert.equal(ran, 0);
  assert.equal(await say('{"call":"look"}', "plan"), "looked");
  assert.equal(await say('{"call":"change"}', "build"), "changed");
});

test("a resumed session gets the new server, and nothing is left listening", async (t) => {
  const host = lend([tool("look", async () => ({ content: "looked" }), { reads: true })]);
  const say = chat(t, "ses_r", host);
  const first = JSON.parse(await say("opened"));
  assert.equal(first.method, "session/new");
  assert.deepEqual(first.meta.antigravity.eagerMcpServers, ["opopencode"]);
  endChat("ses_r");
  await assert.rejects(rpc(first.servers[0], "ping"));
  const second = JSON.parse(await say("opened"));
  assert.equal(second.method, "session/resume");
  assert.notEqual(second.servers[0].headers[0].value, first.servers[0].headers[0].value);
  assert.equal(await say('{"call":"look"}'), "looked");
  endChat("ses_r");
  await assert.rejects(rpc(second.servers[0], "ping"));
});

test("titles, summaries and agents without HTTP get no tools", async (t) => {
  const host = lend([tool("look", async () => ({ content: "looked" }))]);
  for (const kind of ["title", "compaction"]) assert.deepEqual(JSON.parse(await chat(t, `ses_${kind}`, host)("opened", "build", kind)).servers, []);
  KINDS[AGY]!.env.NO_HTTP = "1";
  t.after(() => { delete KINDS[AGY]!.env.NO_HTTP; });
  assert.deepEqual(JSON.parse(await chat(t, "ses_plain", host)("opened")).servers, []);
});

test("a keep-alive costs nothing, and only that is taken for one", async (t) => {
  const say = chat(t, "ses_warm", lend([]));
  const { program } = KINDS[AGY]!;
  t.after(() => { KINDS[AGY]!.program = program; });
  KINDS[AGY]!.program = "no-such-program";
  assert.equal(await say("stay warm", "build", "generate"), "OK");
  await assert.rejects(say("stay warm", "build", "primary"), /could not start/);
  await assert.rejects(say("a summary, please", "build", "generate"), /could not start/);
});

test("Stop ends the tool that is running", async (t) => {
  const { tool: waiting, state } = slow();
  const say = chat(t, "ses_stop", lend([waiting]));
  const turn = say('{"call":"slow"}').catch(() => {});
  await until(() => state.runs === 1);
  interrupt("ses_stop", Date.now());
  await turn;
  assert.equal(state.stopped, true);
});

/** OpenCode's loop around a model: it runs the calls a step ends with, and comes back with their results. */
const loop = (t: Json, sessionID: string, host: Host | (() => Host), run: (code: string) => Promise<Json>, code = true) => {
  t.after(() => endChat(sessionID));
  const prompt: Json[] = [];
  return async (text: string, agent = "build") => {
    prompt.push({ role: "user", content: [{ type: "text", text }] });
    for (let steps = 1; ; steps++) {
      offerCode({ sessionID, tools: code ? { execute: { description: "Runs scripts." } } : {}, system: [{ text: "", metadata: { experimental: { instructions: [{ key: "core/codemode", text: "THE CATALOG" }] } } }] });
      const parts: Json[] = [];
      for await (const part of (await languageModel(AGY, "default", typeof host === "function" ? host() : host).doStream({ prompt: [...prompt], headers: { "x-opopencode-session": sessionID, "x-opopencode-kind": "primary", "x-opopencode-agent": agent } })).stream as Json) parts.push(part);
      const said = parts.filter((part) => part.type === "text-delta").map((part) => part.delta).join("");
      const calls = parts.filter((part) => part.type === "tool-call" && !part.providerExecuted);
      prompt.push({ role: "assistant", content: [{ type: "text", text: said }, ...calls] });
      const reason = parts.find((part) => part.type === "finish")?.finishReason.unified;
      if (calls.length === 0) return { said, steps, reason, cards: parts.filter((part) => part.type === "tool-call").map((part) => part.toolName) };
      assert.equal(reason, "tool-calls");
      for (const call of calls) {
        assert.equal(call.toolName, "execute");
        assert.match(call.toolCallId, /^[\w-]{1,64}$/);
        const output = await run(JSON.parse(call.input).code);
        if (output === null) return { said, steps, reason: "stopped", cards: [] };
        prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "execute", output }] });
      }
    }
  };
};
const script1 = JSON.stringify({ call: "execute", input: { code: "return 1" } });

test("an agent's script is run by OpenCode, between two steps of the same turn", async (t) => {
  const ran: string[] = [], asked: Json[] = [];
  let output: Json = { type: "text", value: "1" };
  const host = lend([tool("plain", async () => ({ content: "" })), tool("limits_used", async () => ({ content: "" }), { group: "limits" })], async (_, __, request) => { asked.push(request); });
  const say = loop(t, "ses_code", host, async (code) => { ran.push(code); return output; });
  assert.deepEqual(await say(script1), { said: "1", steps: 2, reason: "stop", cards: [] });
  assert.deepEqual(ran, ["return 1"]);
  // "Ask first" asks once, for the script as a whole.
  assert.deepEqual(asked.map((each) => [each.action, each.metadata.askFirst, each.metadata.code]), [["execute", true, "return 1"]]);
  for (const broken of [{ type: "error-text", value: "it broke" }, { type: "text", value: JSON.stringify({ error: { type: "tool.execution", message: "it broke" }, content: [] }) }]) {
    output = broken;
    assert.equal((await say(script1)).said, "it broke");
  }
  // What only looks like it is the script's own.
  output = { type: "text", value: '{"error":"mine"}' };
  assert.equal((await say(script1)).said, '{"error":"mine"}');
  output = { type: "content", value: [{ type: "text", text: "a" }, { type: "media", mediaType: "image/png", data: "" }] };
  assert.equal((await say(script1)).said, "a\n[image/png, not shown here]");
  // The same conversation goes on, and Plan stays what it is.
  assert.equal((await say("hello")).said, "hello");
  assert.match((await say(script1, "plan")).said, /Plan mode/);
  assert.equal(ran.length, 5);
});

test("the tools in Code Mode are offered by themselves only where there is none", async (t) => {
  const host = lend([tool("plain", async () => ({ content: "" })), tool("limits_used", async () => ({ content: "" }), { group: "limits" })]);
  const offered = async (code: boolean) => {
    const opened = JSON.parse((await loop(t, `ses_offer_${code}`, host, async () => null, code)("opened")).said);
    return (await rpc(opened.servers[0], "tools/list")).result.tools.map((each: Json) => [each.name, each.description]);
  };
  const [on, off] = [await offered(true), await offered(false)];
  assert.deepEqual(on.map(([name]: string[]) => name), ["plain", "execute", "wait_for_tool"]);
  assert.match(on[1][1], /Runs scripts[\s\S]*THE CATALOG/);
  assert.deepEqual(off.map(([name]: string[]) => name), ["plain", "limits_used", "wait_for_tool"]);
});

test("a script that moves the session still reaches its agent, which starts anew for that", async (t) => {
  let moved = false;
  const host = lend([]);
  const say = loop(t, "ses_moves", () => ({ ...host, cwd: moved ? tmpdir() : folder }), async () => { moved = true; return { type: "text", value: "moved" }; });
  const { said, steps } = await say(script1);
  assert.deepEqual([steps, /its result:\nmoved\n/i.test(said)], [2, true], said);
});

test("a refused script runs nothing, and a stop while OpenCode runs one ends the agent's turn", async (t) => {
  let ran = 0;
  const no = loop(t, "ses_no", lend([], async (_, __, request) => { if (request.action === "execute") throw new Error(); }), async () => { ran++; return { type: "text", value: "" }; });
  assert.match((await no(script1)).said, /did not allow/);
  assert.equal(ran, 0);
  for (const stop of [interrupt, left]) {
    const id = `ses_${stop.name}`;
    let gone = true;
    const say = loop(t, id, lend([]), async () => { if (gone) { stop(id, Date.now()); return null; } return { type: "text", value: "fine" }; });
    assert.equal((await say(script1)).reason, "stopped");
    gone = false;
    // What the stopped turn still says must not reach the next one.
    assert.deepEqual([(await say("next")).said, (await say(script1)).said], ["next", "fine"]);
  }
});

test("a request that was stopped before it began starts nothing, and a deleted chat's answer ends", async (t) => {
  const host = lend([]);
  let started = 0;
  const load = host.load;
  host.load = async (key) => { started++; return load(key); };
  const ask = (sessionID: string, text: string, abortSignal?: AbortSignal) => languageModel(AGY, "default", host).doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text }] }], headers: { "x-opopencode-session": sessionID, "x-opopencode-kind": "primary" }, abortSignal });
  t.after(() => { endChat("ses_stopped"); endChat("ses_gone"); });
  await ask("ses_stopped", "x", AbortSignal.abort());
  assert.equal(started, 0);
  let begun = () => {};
  const began = new Promise<void>((resolve) => { begun = resolve; });
  host.tools = () => [tool("wait", async () => { begun(); await new Promise(() => {}); return { content: "" }; }, { reads: true })];
  const answer = ask("ses_gone", '{"call":"wait"}');
  await began;
  endChat("ses_gone");
  await Promise.race([answer, new Promise((_, reject) => setTimeout(() => reject(new Error("still waiting")), 3_000).unref())]);
});

test("a stopped request leaves the turn that runs alone, and a chat deleted while it starts starts nothing", async (t) => {
  const host = lend([]);
  const ask = (sessionID: string, text: string, abortSignal?: AbortSignal) => languageModel(AGY, "default", host).doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text }] }], headers: { "x-opopencode-session": sessionID, "x-opopencode-kind": "primary" }, abortSignal });
  t.after(() => { endChat("ses_runs"); endChat("ses_early"); });
  let finish = () => {}, stopped = false, begun = () => {};
  const began = new Promise<void>((resolve) => { begun = resolve; });
  host.tools = () => [tool("wait", async (_: unknown, call: { signal: AbortSignal }) => { call.signal.addEventListener("abort", () => { stopped = true; }); begun(); await new Promise<void>((resolve) => { finish = resolve; }); return { content: "" }; }, { reads: true })];
  const running = ask("ses_runs", '{"call":"wait"}');
  await began;
  await ask("ses_runs", "x", AbortSignal.abort());
  assert.equal(stopped, false);
  finish();
  await running;

  const { instructions } = host;
  let go = () => {}, asked = () => {};
  const waiting = new Promise<void>((resolve) => { asked = resolve; });
  host.instructions = async () => { asked(); await new Promise<void>((resolve) => { go = resolve; }); return instructions(); };
  let looked = 0;
  const { load } = host;
  host.load = async (key) => { looked++; return load(key); };
  const early = ask("ses_early", "x");
  await waiting;
  endChat("ses_early");
  go();
  await early;
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(looked, 0);
});

test("a chat of an older version of this plugin can be ended", () => {
  let stops = 0;
  (globalThis as any).__opopencode_chats6.set(`${AGY}:ses_older`, { stop: () => { stops++; } });
  endChat("ses_older");
  assert.deepEqual([stops, (globalThis as any).__opopencode_chats6.has(`${AGY}:ses_older`)], [1, false]);
});

test("stopping an agent ends what it started too", { skip: process.platform === "win32" }, async () => {
  const marker = join(folder, "child");
  const agent = new Agent("/bin/sh", ["-c", `sleep 60 & echo $! > '${marker}'; wait`]);
  while (!existsSync(marker) || readFileSync(marker, "utf8") === "") await new Promise((resolve) => setTimeout(resolve, 20));
  const pid = Number(readFileSync(marker, "utf8"));
  agent.stop();
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let tries = 0; alive() && tries < 100; tries++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(alive(), false);
});
