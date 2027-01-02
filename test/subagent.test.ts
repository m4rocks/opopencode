import assert from "node:assert/strict";
import test from "node:test";

import { ToolServer } from "../src/mcp.ts";
import { modelFor, subagentTool } from "../src/subagent.ts";

type Json = any;
const MODELS = [
  { providerID: "opencode-go", id: "deepseek-v4-pro", variants: [{ id: "high" }] },
  { providerID: "openrouter", id: "deepseek/deepseek-r1-distill-llama-70b-instruct" },
  { providerID: "openai", id: "gpt-5.5" },
];
const ALLOW = { action: "*", resource: "*", effect: "allow" };
const TASK = { agent: "general", description: "Say hi", prompt: "Say hi" };

/** OpenCode as far as the tool goes, and an MCP client as the agent is one. */
async function setup(t: Json, { rules = [ALLOW] as Json[], metadata = {} as Json, off = false, refuse = null as Json } = {}) {
  const log: Json[] = [];
  const tool = subagentTool({
    agent: { list: async () => ({ data: [
      { id: "build", mode: "primary", permissions: rules }, { id: "general", mode: "subagent", description: "Does\n  anything" },
      { id: "explore", mode: "subagent" }, { id: "secret", mode: "subagent", hidden: true },
    ] }) },
    model: { list: async () => ({ data: MODELS }) },
    permission: { assert: async (input: Json) => { log.push({ asked: input }); if (refuse) throw refuse; } },
    tool: { list: async () => (off ? [] : [{ id: "subagent", execute: async (input: Json, context: Json) => {
      // OpenCode's own tool reports before it starts the child.
      await context.progress({ status: "running" });
      log.push({ ran: input, by: context.sessionID });
      return { output: {}, content: "started ses_child", metadata: {} };
    } }]) },
  });
  const server = await ToolServer.start({ tools: () => [tool], context: async () => ({ sessionID: "ses_parent", agent: "build", messageID: "m", id: "op_1", metadata }), agent: () => "build", patience: 5000 });
  t.after(() => server.close());
  const rpc = async (method: string, params: Json) => (await (await fetch(server.entry.url, { method: "POST", headers: { authorization: server.entry.headers[0].value, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json() as Json).result;
  const call = async (input: Json) => { const result = await rpc("tools/call", { name: "subagent", arguments: input }); return { text: result.content[0].text as string, failed: result.isError === true }; };
  return { log, rpc, call };
}

test("an ACP agent starts OpenCode's subagent on another provider's model", async (t) => {
  const { log, call } = await setup(t);
  assert.deepEqual(await call({ ...TASK, model: "opencode-go/deepseek-v4-pro#high" }), { text: "started ses_child", failed: false });
  assert.deepEqual(log, [{ ran: { ...TASK, model: "opencode-go/deepseek-v4-pro#high" }, by: "ses_parent" }]);
});

test("blank choices count as none, and a follow-up keeps its session", async (t) => {
  const { log, call } = await setup(t);
  await call({ ...TASK, model: "", sessionID: "" });
  await call({ ...TASK, model: "  ", sessionID: " " });
  await call({ ...TASK, sessionID: "ses_child" });
  assert.deepEqual(log.map((each) => each.ran), [TASK, TASK, { ...TASK, sessionID: "ses_child" }]);
});

test("a part of a model's name answers with the models that have it, and starts nothing", async (t) => {
  const { log, call } = await setup(t);
  const { text, failed } = await call({ ...TASK, model: "DeepSeek" });
  assert.equal(failed, true);
  assert.ok(text.includes("opencode-go/deepseek-v4-pro") && text.includes("openrouter/deepseek/deepseek-r1-distill-llama-70b-instruct") && !text.includes("gpt"), text);
  assert.deepEqual(log, []);
  assert.throws(() => modelFor(MODELS, "opencode-go/deepseek-v4-pro#huge"), /these efforts: high/);
  assert.throws(() => modelFor(MODELS, "zzz"), /Providers here/);
  assert.throws(() => modelFor(MODELS, "/"), /No model is called/);
  assert.equal(modelFor(MODELS, " openai/gpt-5.5# "), "openai/gpt-5.5");
  assert.equal(modelFor(MODELS, "opencode-go/deepseek-v4-pro # high"), "opencode-go/deepseek-v4-pro#high");
  assert.throws(() => modelFor(MODELS, "opencode-go/deepseek-v4-pro#high#low"), /more than one effort/);
});

test("under Ask first the user is asked once, and a no starts nothing", async (t) => {
  const metadata = { opopencode: true, askFirst: true };
  const yes = await setup(t, { metadata });
  await yes.call(TASK);
  assert.equal(yes.log.length, 2);
  const { asked } = yes.log[0];
  assert.deepEqual([asked.action, asked.resources, asked.metadata.askFirst, asked.metadata.prompt, asked.source.id], ["subagent", ["general"], true, "Say hi", "op_1"]);
  const no = await setup(t, { metadata, refuse: new Error("") });
  assert.deepEqual(await no.call(TASK), { text: "The user did not allow this subagent", failed: true });
  assert.equal(no.log.length, 1);
  // Words that came with the no are for the agent.
  const words = await setup(t, { metadata, refuse: { error: { feedback: "use explore" }, message: "" } });
  assert.deepEqual(await words.call(TASK), { text: "use explore", failed: true });
  // One that can't be started is OpenCode's to refuse, and nothing to ask the user about.
  for (const agent of ["build", "secret", "nope"]) {
    const { log, call } = await setup(t, { metadata });
    await call({ ...TASK, agent });
    assert.ok(!log.some((each) => each.asked), agent);
  }
  // OpenCode's own tool asks or refuses by these rules itself.
  for (const effect of ["ask", "deny"]) {
    const { log, call } = await setup(t, { metadata, rules: [ALLOW, { action: "subagent", resource: "*", effect }] });
    await call(TASK);
    assert.ok(!log.some((each) => each.asked), effect);
  }
});

test("the description lists the agents that may be started", async (t) => {
  const { rpc } = await setup(t, { rules: [ALLOW, { action: "subagent", resource: "expl*", effect: "deny" }] });
  const tool = (await rpc("tools/list", {})).tools.find((each: Json) => each.name === "subagent");
  assert.deepEqual(tool.description.split("\n").filter((line: string) => line.startsWith("- ")), ["- general: Does anything"]);
  // It can change things, so Plan mode refuses it.
  assert.equal(tool.annotations, undefined);
});

test("with OpenCode's tool off it says so", async (t) => {
  const { call } = await setup(t, { off: true });
  assert.deepEqual(await call(TASK), { text: "OpenCode's subagent tool is off", failed: true });
});

test("stop during agent lookup does not open a new question",async ()=>{
  const stop = new AbortController();
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const asks:any[]=[];
  const tool = subagentTool({
    tool:{list:async()=>[{id:"subagent",execute:async()=>{throw Error("unexpected child")}}]},
    agent:{list:async()=>{entered.resolve(); await finish.promise; return [
      {id:"build",mode:"primary",permissions:[{action:"*",resource:"*",effect:"allow"}]},
      {id:"general",mode:"subagent"}
    ]}},
    permission:{assert:async (request:any)=>{asks.push(request)}}
  });
  const result = tool.execute({agent:"general",prompt:"hello",description:"say hello"}, {agent:"build",metadata:{askFirst:true},signal:stop.signal});
  await entered.promise;
  stop.abort();
  assert.equal(asks.length,0);
  finish.resolve();
  await assert.rejects(result,/Stopped/);
  assert.equal(asks.length,0);
});
test("native refusal with feedback reaches ACP",async t=>{
  const err = Object.assign(new Error(""),{error:{feedback:"Use explore instead"}});
  const tool=subagentTool({tool:{list:async()=>[{id:"subagent",execute:async()=>{throw err}}]}});
  const server=await ToolServer.start({tools:()=>[tool],context:async()=>({agent:"build",metadata:{}}),patience:1000});
  t.after(()=>server.close());
  const response=await fetch(server.entry.url,{method:"POST",headers:{authorization:server.entry.headers[0].value,"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"subagent",arguments:{agent:"general",prompt:"hello",description:"say hello"}}})});
  const reply:any=await response.json();
  assert.equal(reply.result.content[0].text,"Use explore instead");
});
