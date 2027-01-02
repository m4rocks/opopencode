import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, test } from "node:test";

import { Computers } from "../src/computers.ts";
import { closeAfterTurn, closeIfEnded, closeSessionTool, closest, keepOpen, moreTools, pickModel, snippet } from "../src/more-tools.ts";

type Json = any;
const made: (() => unknown)[] = [];
after(async () => { for (const undo of made) await undo(); });
const call = (more: Json = {}) => ({ sessionID: "ses_me", agent: "build", messageID: "msg", id: `call_${Math.random()}`, ...more });

const MODELS = [{ providerID: "openai", id: "gpt-5.5", variants: [{ id: "low" }, { id: "high" }] }, { providerID: "openai", id: "gpt-5.5-mini", variants: [] }, { providerID: "router", id: "z-ai/glm-5" }];
test("a model is picked by its exact name, and a wrong one names what is close", () => {
  const now = { providerID: "openai", id: "gpt-5.5", variant: "low" };
  assert.deepEqual(pickModel(MODELS, now, "router/z-ai/glm-5"), { providerID: "router", id: "z-ai/glm-5" });
  assert.deepEqual(pickModel(MODELS, now, undefined, "high"), { providerID: "openai", id: "gpt-5.5", variant: "high" });
  assert.throws(() => pickModel(MODELS, now, "openai/gpt5.5"), /No model.*openai\/gpt-5\.5, openai\/gpt-5\.5-mini/);
  assert.throws(() => pickModel(MODELS, now, "zzz"), /Providers here: openai, router/);
  assert.throws(() => pickModel(MODELS, now, "openai/gpt-5.5", "max"), /low, high/);
  assert.throws(() => pickModel(MODELS, now, "openai/gpt-5.5-mini", "low"), /no efforts/);
  assert.throws(() => pickModel(MODELS, now), /Give a model/);
  assert.deepEqual(closest("glm5", MODELS.map((model) => model.id)), ["z-ai/glm-5"]);
});

test("closing stops a session first, and never the one that asks", async () => {
  const log: string[] = [];
  const asks: Json[] = [];
  const parents: Json = { ses_me: "ses_top", ses_top: undefined, ses_other: undefined };
  let idle = () => {};
  let refuse = false;
  let deny = false;
  const ctx: Json = { location: { directory: "." }, permission: { assert: async (input: Json) => { asks.push(input); if (deny) throw new Error("Permission denied"); } },
    tool: { list: async () => [{ id: "opencode_session_interrupt", execute: async ({ sessionID }: Json) => { if (refuse) throw new Error("Permission denied"); log.push(`stop ${sessionID}`); } }] }, session: {
    get: async ({ sessionID }: Json) => { if (!(sessionID in parents)) throw new Error("404"); return { id: sessionID, title: sessionID, parentID: parents[sessionID] }; },
    update: async ({ sessionID, archived }: Json) => { log.push(`${archived ? "close" : "open"} ${sessionID}`); },
    wait: () => new Promise<void>((resolve) => { idle = resolve; }),
  } };
  const tool = moreTools(ctx, new Computers({ get: async () => undefined, set: async () => {} })).find((each) => each.name === "session_close")!;
  await tool.execute({ session: "ses_other" }, call());
  await tool.execute({ session: "ses_other", closed: false }, call());
  assert.deepEqual(asks.map((each) => each.action), ["opopencode_close_session", "opopencode_reopen_session"]);
  assert.deepEqual(log.splice(0), ["stop ses_other", "close ses_other", "open ses_other"]);
  assert.match((await tool.execute({ session: "ses_top" }, call())).content, /when its turn ends/);
  assert.deepEqual(log, []);
  idle();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(log, ["close ses_top"]);
  refuse = true;
  await assert.rejects(tool.execute({ session: "ses_other" }, call()), /denied/);
  assert.equal(log.length, 1);
  refuse = false;
  deny = true;
  await assert.rejects(tool.execute({ session: "ses_other" }, call()), /Permission denied/);
  assert.equal(log.length, 1);
  deny = false;
  await assert.rejects(tool.execute({ session: "ses_none" }, call()), /No session here.*name the computer/);
});

test("reopening a session cancels the close that waits for its turn to end", async () => {
  const log: string[] = [];
  let waits: (() => void)[] = [];
  const ctx: Json = { location: { directory: "." }, permission: { assert: async () => {} }, session: {
    get: async ({ sessionID }: Json) => ({ id: sessionID, title: sessionID }),
    update: async ({ sessionID, archived }: Json) => { log.push(`${archived ? "close" : "open"} ${sessionID}`); },
    wait: () => new Promise<void>((resolve) => { waits.push(resolve); }),
  } };
  const tool = closeSessionTool(ctx, new Computers({ get: async () => undefined, set: async () => {} }));
  const endTurn = async () => { const all = waits; waits = []; for (const resolve of all) resolve(); await new Promise((resolve) => setTimeout(resolve, 10)); };
  assert.match((await tool.execute({ session: "ses_pending" }, call({ sessionID: "ses_pending" }))).content, /when its turn ends/);
  await tool.execute({ session: "ses_pending", closed: false }, call({ sessionID: "ses_pending" }));
  await endTurn();
  assert.deepEqual(log, ["open ses_pending"]);
  assert.match((await tool.execute({ session: "ses_pending" }, call({ sessionID: "ses_pending" }))).content, /when its turn ends/);
  await endTurn();
  assert.deepEqual(log, ["open ses_pending", "close ses_pending"]);
});

test("without an id an agent closes the session it is in, and a wrong one is told so", async () => {
  const log: string[] = [];
  let idle = () => {};
  const ctx: Json = { location: { directory: "." }, permission: { assert: async ({ resources }: Json) => { log.push(`ask ${resources}`); } }, session: {
    get: async ({ sessionID }: Json) => { if (!sessionID.startsWith("ses_")) throw new Error("404"); return { id: sessionID, title: "Mine" }; },
    update: async ({ sessionID, archived }: Json) => { log.push(`${archived ? "close" : "open"} ${sessionID}`); },
    wait: () => new Promise<void>((resolve) => { idle = resolve; }),
  } };
  const tool = closeSessionTool(ctx, new Computers({ get: async () => [{ name: "mac", url: "http://127.0.0.1:1", token: "t" }], set: async () => {} }));
  // Models fill in what they leave out with "".
  for (const input of [{}, { session: " " }]) {
    assert.match((await tool.execute(input, call({ sessionID: "ses_own" }))).content, /when its turn ends/);
    idle();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(log.splice(0), ["ask ses_own", "close ses_own"]);
  }
  // Antigravity gave the id of its own conversation.
  await assert.rejects(tool.execute({ session: "754cd193-c2ab-467c-8878-6318d0a573a7" }, call({ sessionID: "ses_own" })), /leave `session` out/);
  await assert.rejects(tool.execute({ computer: "mac" }, call({ sessionID: "ses_own" })), /id of the session on mac/);
  assert.deepEqual(log, []);
});

test("a close outlives the folder that took it, and a new message calls it off", async () => {
  const closed: string[] = [];
  const folder = (wait: () => Promise<void>): Json => ({ session: { wait, update: async ({ sessionID }: Json) => { closed.push(sessionID); } } });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  // OpenCode lets go of a folder nobody uses, and its plugin stops hearing anything.
  closeAfterTurn(folder(async () => { throw new Error("gone"); }), "ses_away");
  await settle();
  assert.deepEqual(closed, []);
  for (let each = 0; each < 2; each++) closeIfEnded(folder(async () => {}), "ses_away");
  await settle();
  assert.deepEqual(closed, ["ses_away"]);
  let idle = () => {};
  closeAfterTurn(folder(() => new Promise<void>((resolve) => { idle = resolve; })), "ses_kept");
  keepOpen("ses_kept");
  idle();
  closeIfEnded(folder(async () => {}), "ses_kept");
  await settle();
  assert.deepEqual(closed, ["ses_away"]);
});

test("a close that fails after the turn tells the session", async () => {
  const notes: string[] = [];
  let wait = () => {};
  const ctx: Json = { location: { directory: "." }, permission: { assert: async () => {} }, session: {
    get: async ({ sessionID }: Json) => ({ id: sessionID, title: "Mine" }),
    wait: () => new Promise<void>((resolve) => { wait = resolve; }),
    update: async () => { throw new Error("disk full"); },
    synthetic: async ({ text }: Json) => { notes.push(text); },
  } };
  const tool = closeSessionTool(ctx, new Computers({ get: async () => undefined, set: async () => {} }));
  await tool.execute({ session: "ses_fail" }, call({ sessionID: "ses_fail" }));
  wait();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.match(notes[0]!, /could not be closed: disk full/);
});

test("linked computers are searched together, and one that is off doesn't fail the rest", async () => {
  const sessions = [{ id: "ses_a", title: "Fix the login page", location: { directory: "/a" }, time: { updated: 2 } }, { id: "ses_b", title: "Other", location: { directory: "/b" }, time: { updated: 3, archived: 1 } }, { id: "ses_c", title: "Third", location: { directory: "/c" }, time: { updated: 1 } }];
  const asked: string[] = [];
  const server = createServer((request, response) => {
    asked.push(request.url!);
    const id = /session\/(\w+)\/message/.exec(request.url!)?.[1];
    if (id === "ses_c") { response.writeHead(500); return response.end("{}"); }
    const data = id === undefined ? sessions.filter((each) => !request.url!.includes("search=") || each.title.toLowerCase().includes("login")) : id === "ses_b" ? [{ type: "user", text: `${"x ".repeat(200)}the LOGIN\npage is slow` }] : [];
    response.end(JSON.stringify({ data }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  made.push(() => { server.closeAllConnections(); server.close(); });
  const list = [{ name: "mac", url: `http://127.0.0.1:${(server.address() as Json).port}`, token: "t" }, { name: "off", url: "http://127.0.0.1:1", token: "t" }];
  const tool = moreTools({ location: { directory: "." } }, new Computers({ get: async () => list, set: async () => {} })).find((each) => each.name === "computers_search")!;
  const { content } = await tool.execute({ query: "page login" }, call());
  assert.match(content, /^mac:\nses_b  Other  \(\/b\)  closed\n    …[^\n]*the LOGIN page is slow\nses_a  Fix the login page  \(\/a\)\n1 sessions could not be read\n\noff:\nNot searched: off can't be reached/);
  await assert.rejects(tool.execute({ query: "x", computer: "nope" }, call()), /No linked computer/);
  await assert.rejects(tool.execute({ query: "  " }, call()), /some words/);
  asked.length = 0;
  await tool.execute({ query: "login", computer: "mac" }, call({ signal: AbortSignal.abort() }));
  assert.equal(asked.some((url) => url.includes("/message")), false);
  assert.equal(snippet("login", ["login", "page"]), null);
});

test("a session's model is switched, and only another session's asks", async () => {
  const asks: Json[] = [], switched: Json[] = [], folders: string[] = [];
  const ctx: Json = {
    location: { directory: "." },
    permission: { assert: async (input: Json) => { asks.push(input); } },
    model: { list: async ({ location }: Json) => { folders.push(location.directory); return { data: MODELS }; } },
    session: {
      get: async ({ sessionID }: Json) => ({ data: { id: sessionID, title: sessionID, location: { directory: `/${sessionID}` }, model: { providerID: "openai", id: "gpt-5.5" } } }),
      switchModel: async (input: Json) => { switched.push(input); },
    },
  };
  const tool = moreTools(ctx, new Computers({ get: async () => undefined, set: async () => {} })).find((each) => each.name === "session_set_model")!;
  // Models fill in what they leave out with "".
  await tool.execute({ model: "", effort: "high", session: "" }, call());
  assert.equal(asks.length, 0);
  await tool.execute({ model: "router/z-ai/glm-5", effort: "", session: "ses_other" }, call());
  assert.deepEqual(asks.map((each) => [each.action, each.resources]), [["opopencode_set_model", ["ses_other"]]]);
  assert.deepEqual(switched, [{ sessionID: "ses_me", model: { providerID: "openai", id: "gpt-5.5", variant: "high" } }, { sessionID: "ses_other", model: { providerID: "router", id: "z-ai/glm-5" } }]);
  assert.deepEqual(folders, ["/ses_me", "/ses_other"]);
  // While the user is asked, it may be stopped, or the other session switched by hand.
  const stop = new AbortController();
  ctx.permission.assert = async () => { stop.abort(); };
  await assert.rejects(tool.execute({ model: "router/z-ai/glm-5", session: "ses_other" }, call({ signal: stop.signal })), /Stopped/);
  const get = ctx.session.get;
  ctx.permission.assert = async () => { ctx.session.get = async (input: Json) => { const { data } = await get(input); return { data: { ...data, model: { providerID: "router", id: "z-ai/glm-5" } } }; }; };
  await assert.rejects(tool.execute({ effort: "high", session: "ses_other" }, call()), /another model meanwhile/);
  ctx.session.get = get;
  ctx.permission.assert = async () => { throw new Error("Permission denied"); };
  await assert.rejects(tool.execute({ model: "router/z-ai/glm-5", session: "ses_other" }, call()), /denied/);
  assert.equal(switched.length, 2);
});
