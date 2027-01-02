// A script OpenCode runs for an agent, when something else happens meanwhile.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { AGY, endChat, type Host, KINDS, languageModel, left, offerCode } from "../src/acp.ts";
import { AGENT as fixture } from "./fake-agent.ts";

type Json = any;
const fake = (t: Json, id: number, src = fixture) => {
  const sessionID = "ses_review_" + id;
  const pre = { ...KINDS[AGY]! };
  Object.assign(KINDS[AGY]!, { program: process.execPath, args: ["--input-type=module", "-e", src], patience: 220 });
  t.after(() => {
    endChat(sessionID);
    Object.assign(KINDS[AGY]!, pre);
  });
  const host: Host = {
    cwd: process.cwd(),
    instructions: async () => "",
    keepAlive: async () => "",
    load: async () => undefined,
    save: async () => {},
    permit: async () => {},
    ask: async () => null,
    settle: async () => {},
    refer: async () => [],
    wake: async () => {},
    tools: () => [],
    auto: async () => false,
    locked: async () => null,
    holding: async () => null,
    messageOf: async () => `msg`,
  };
  const headers = { "x-opopencode-session": sessionID, "x-opopencode-kind": "primary", "x-opopencode-agent": "build" };
  const prompt: Json[] = [{ role: "user", content: JSON.stringify({ call: "execute", input: { code: "return 123" } }) }];
  offerCode({ sessionID, tools: { execute: { description: "Run script" } }, system: [] });
  const stream = async (moved = false) => (await languageModel(AGY, "default", { ...host, cwd: moved ? join(process.cwd(), "test") : process.cwd() }).doStream({ headers, prompt: [...prompt] })).stream;
  const step = async (moved = false) => {
    const parts: Json[] = [];
    for await (const p of await stream(moved)) parts.push(p);
    const calls = parts.filter((p) => p.type === "tool-call" && !p.providerExecuted);
    const said = parts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("");
    const finish = parts.find((p) => p.type === "finish")?.finishReason.unified;
    return { calls, said, finish };
  };
  const add = (call: Json, result = "123") =>
    prompt.push({ role: "assistant", content: [call] }, { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "execute", output: { type: "text", value: result } }] });
  return { host, step, stream, prompt, add, sessionID };
};

test("ordinary script control", async (t) => {
  const { step, add } = fake(t, 1);
  const first = await step();
  add(first.calls[0]);
  assert.equal((await step()).said, "123");
});

test("move and new message: restarted agent gets result too", async (t) => {
  const { step, add, prompt } = fake(
    t,
    2,
    fixture.replace("return void prompt(id, params.prompt.at(-1).text);", `return void prompt(id, params.prompt.at(-1).text==="follow up"?params.prompt.map(b=>b.text).join(" | "):params.prompt.at(-1).text);`),
  );
  const first = await step();
  add(first.calls[0], "moved successfully");
  prompt.push({ role: "user", content: "follow up" });
  const second = await step(true);
  assert.match(second.said, /moved successfully/);
});

test("move when agent cannot resume: do not run the script twice", async (t) => {
  const { step, add } = fake(t, 3, fixture.replace("resume: {}", ""));
  const first = await step();
  add(first.calls[0], "moved successfully");
  const second = await step(true);
  assert.equal(second.calls.length, 0);
});

test("a successful script can return an error field with content", async (t) => {
  const { step, add } = fake(t, 4);
  const first = await step();
  const text = '{"error":{"message":"our report"},"content":["data"]}';
  add(first.calls[0], text);
  assert.equal((await step()).said, text);
});

test("Vibe's calls, which have no name, hold nothing up", async (t) => {
  const { step, add } = fake(t, 5, fixture.replace("...toolCall });", "...toolCall, name: undefined, _meta: { tool_name: toolCall.name } });").replace("name: toolCall.name, content", "_meta: { tool_name: toolCall.name }, content"));
  const first = await step();
  add(first.calls[0]);
  const second = await step();
  assert.equal(second.said, "123");
});

test("a late stream cancel belongs to the old stream", async (t) => {
  const { stream, add } = fake(t, 6);
  const old = (await stream()).getReader();
  let call: Json;
  do {
    call = ((await old.read()) as Json).value;
  } while (call.type !== "tool-call");
  add(call);
  const next = await stream();
  await old.cancel();
  const parts: Json[] = [];
  for await (const p of next as Json) parts.push(p);
  assert.ok(parts.some((p) => p.delta === "123"));
});

test("ended turn cannot hand over a pending script on next user request", async (t) => {
  const { step, host, prompt, sessionID } = fake(t, 7);
  const permission = Promise.withResolvers<void>();
  host.permit = () => permission.promise;
  const first = await step();
  assert.equal(first.finish, "stop");
  left(sessionID, Date.now());
  permission.resolve();
  prompt.push({ role: "assistant", content: first.said }, { role: "user", content: "next question" });
  const second = await step();
  assert.equal(second.calls.length, 0);
});

test("two overlapping scripts delivered on consecutive steps", async (t) => {
  const { step, add } = fake(
    t,
    8,
    fixture
      .replace(
        "const result = answer.outcome",
        `const second = post("tools/call",{name:"execute",arguments:{code:"return 987"}});
    const result = answer.outcome`,
      )
      .replace("said = result;", `said = result + " | " + (await second).result.content[0].text;`),
  );
  const first = await step();
  add(first.calls[0], JSON.parse(first.calls[0].input).code);
  const second = await step();
  add(second.calls[0], JSON.parse(second.calls[0].input).code);
  const third = await step();
  assert.equal(third.said, "return 123 | return 987");
});

test("result after an MCP cancellation before next step", async (t) => {
  const { step, add } = fake(
    t,
    9,
    fixture.replace(
      "const result = answer.outcome",
      `const next = calls+1;
    setTimeout(()=>fetch(server.url, { method: "POST", headers: { "content-type": "application/json", [server.headers[0].name]: server.headers[0].value }, body: JSON.stringify({ jsonrpc:"2.0",method:"notifications/cancelled",params:{requestId:next}})}),20);
    const result = answer.outcome`,
    ),
  );
  const first = await step();
  add(first.calls[0]);
  await new Promise((r) => setTimeout(r, 90));
  const second = await step();
  assert.equal(second.calls.length, 0);
});

test("noCredits instruction reaches Vibe at least once", async (t) => {
  const vibe = KINDS["mistral-vibe"]!,
    saved = { ...vibe },
    sessionID = "ses_review_vibe";
  const script = fixture.replace("return void prompt(id, params.prompt.at(-1).text);", `return void prompt(id, "observed: "+JSON.stringify([opened.meta,params.prompt]));`);
  Object.assign(vibe, { program: process.execPath, args: ["--input-type=module", "-e", script] });
  t.after(() => {
    endChat(sessionID);
    Object.assign(vibe, saved);
  });
  const { host } = fake(t, 10);
  host.instructions = async () => "NO_CREDITS";
  const headers = { "x-opopencode-session": sessionID, "x-opopencode-kind": "primary", "x-opopencode-agent": "build" };
  const prompt = [
    { role: "system", content: "NO_CREDITS" },
    { role: "user", content: "commit" },
  ];
  const result = await languageModel("mistral-vibe", "default", host).doGenerate({ prompt, headers });
  assert.match(result.content[0].text, /NO_CREDITS/);
});

test("an agent that runs when Code Mode is switched gets its tools anew", async (t) => {
  const { step, prompt, sessionID, host } = fake(t, 11);
  host.tools = () => [{ name: "limits_used", group: "limits", description: "", input: { type: "object", properties: {}, required: [] }, execute: async () => ({ content: "12%" }) }];
  const say = async (text: string) => { prompt.push({ role: "user", content: text }); const { said } = await step(); prompt.push({ role: "assistant", content: said }); return said; };
  prompt.length = 0;
  offerCode({ sessionID, tools: {}, system: [] });
  const limits = JSON.stringify({ call: "limits_used", input: {} });
  assert.equal(await say(limits), "12%");
  offerCode({ sessionID, tools: { execute: { description: "Run script" } }, system: [] });
  assert.equal(JSON.parse(await say("opened")).method, "session/resume");
  offerCode({ sessionID, tools: {}, system: [] });
  assert.equal(await say(limits), "12%");
});

test("a call that says only later what it is holds nothing up", async (t) => {
  const late = fixture.replace("...toolCall });", `toolCallId: toolCall.toolCallId, name: "call_mcp_tool", rawInput: {} });
    update({ sessionUpdate: "tool_call_update", ...toolCall });`);
  assert.notEqual(late, fixture);
  const { step, add } = fake(t, 12, late);
  const first = await step();
  assert.equal(first.calls.length, 1);
  add(first.calls[0]);
  assert.equal((await step()).said, "123");
});
