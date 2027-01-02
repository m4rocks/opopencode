/** An ACP agent that says what it is told, and calls a tool of the plugin's when told `{"call": name, "input": {…}}`. */
export const AGENT = `
import { createInterface } from "node:readline";
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const update = (update) => write({ method: "session/update", params: { update } });
const answers = new Map();
let server, opened, calls = 0;
const post = (method, params) => fetch(server.url, { method: "POST", headers: { "content-type": "application/json", [server.headers[0].name]: server.headers[0].value }, body: JSON.stringify({ jsonrpc: "2.0", id: ++calls, method, params }) }).then((answer) => answer.json());
const prompt = async (id, text) => {
  let said = text;
  try {
    const { call, input = {}, server: named = "opopencode" } = JSON.parse(text);
    const toolCall = { toolCallId: "c" + process.pid + "_" + (calls + 1), name: "mcp_" + named + "_" + call, kind: "other", title: "Run " + call, rawInput: { ...input, toolSummary: "x" } };
    update({ sessionUpdate: "tool_call", status: "in_progress", ...toolCall });
    const ask = "ask" + toolCall.toolCallId;
    const answer = await new Promise((resolve) => { answers.set(ask, resolve); write({ id: ask, method: "session/request_permission", params: { toolCall, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } }); });
    const result = answer.outcome.optionId !== "yes" ? "denied" : named !== "opopencode" ? "ran elsewhere" : (await post("tools/call", { name: call, arguments: input })).result.content[0].text;
    update({ sessionUpdate: "tool_call_update", status: "completed", toolCallId: toolCall.toolCallId, name: toolCall.name, content: [{ content: { text: result } }] });
    said = result;
  } catch (error) { if (text.startsWith("{")) said = "error " + error.message; }
  if (text === "session") said = String(process.env.OPENCODE_SESSION_ID);
  if (text === "opened") said = JSON.stringify(opened);
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: said } });
  write({ id, result: { stopReason: "end_turn" } });
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (method === undefined) { answers.get(id)?.(result); return; }
  if (method === "initialize") return write({ id, result: { agentCapabilities: { mcpCapabilities: { http: !process.env.NO_HTTP }, sessionCapabilities: { resume: {} } } } });
  if (method === "session/new" || method === "session/resume") { server = params.mcpServers[0]; opened = { method, servers: params.mcpServers, meta: params._meta }; return write({ id, result: { sessionId: "one" } }); }
  if (method === "session/prompt") return void prompt(id, params.prompt.at(-1).text);
  if (id !== undefined) write({ id, result: {} });
}).on("close", () => process.exit());
`;
