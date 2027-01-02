import assert from "node:assert/strict";
import { test } from "node:test";

import { unseen } from "../src/acp.ts";
import { bufferIn, inputFor, limitModels, relimit } from "../src/compact.ts";
import { Settings } from "../src/settings.ts";

type Json = any;
/** As OpenCode counts it. */
const starts = (window: number, buffer?: string | number) => window - (typeof buffer === "string" ? Math.round((window * parseFloat(buffer)) / 100) : typeof buffer === "number" && buffer < window ? buffer : Math.max(Math.floor(window * 0.15), window >= 32_000 ? 16_000 : 0));

test("the input limit makes OpenCode compact where the user said, whatever its buffer", () => {
  for (const buffer of [undefined, "20%", "12.5%", "1%", 20_000, 0]) for (const tokens of [20_000, 50_000, 200_000, 400_000, 833_333]) {
    const input = inputFor(tokens, { context: 2_000_000 }, buffer)!;
    assert.ok(Math.abs(starts(input, buffer) - tokens) <= 1, `${buffer} ${tokens}: ${starts(input, buffer)}`);
  }
});

test("a model that compacts sooner by itself keeps its limit, and one without a limit gets one", () => {
  assert.equal(inputFor(400_000, { context: 200_000 }), undefined);
  assert.equal(inputFor(400_000, { context: 1_000_000, input: 272_000 }), undefined);
  assert.equal(inputFor(400_000, { context: 470_000 }), undefined);
  assert.ok(inputFor(400_000, { context: 1_000_000, input: 900_000 })! < 900_000);
  assert.ok(Math.abs(starts(inputFor(400_000, { context: 0 })!) - 400_000) <= 1);
});

test("the limit is on every provider's models, and a change reaches them at once", async () => {
  const base = () => [
    { providerID: "openai", id: "big", limit: { context: 1_000_000, output: 64_000 } },
    { providerID: "google-antigravity", id: "gemini", limit: { context: 1_000_000, output: 64_000 } },
    { providerID: "mistral-vibe", id: "small", limit: { context: 200_000, output: 64_000 } },
  ];
  let change: (editor: Json) => void = () => {};
  let models: Json[] = [];
  const reload = async () => {
    models = base();
    change({ list: () => structuredClone(models), update: (providerID: string, id: string, edit: (model: Json) => void) => edit(models.find((each) => each.providerID === providerID && each.id === id)) });
  };
  let edited: () => void = () => {};
  const event = { subscribe: async function* () { for (;;) { await new Promise<void>((resolve) => { edited = resolve; }); yield {}; } } };
  const ctx = { event, model: { transform: async (edit: typeof change) => { change = edit; await reload(); }, reload } };
  const data = new Map<string, Json>();
  const settings = new Settings({ get: async (key) => data.get(key), set: async (key, value) => void data.set(key, value) });
  const at = () => models.map((each) => starts(Math.min(each.limit.input ?? Infinity, each.limit.context), buffer));
  let buffer: string | undefined;
  let config: Json = [{ type: "directory" }, { type: "document", info: { compaction: { auto: true } } }];
  const stop = await limitModels(ctx, async () => (await settings.read()).compactAt, async () => config);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(at(), [400_000, 400_000, 170_000]);
  // The context wheel goes by this one: it is as full when a limited model compacts as when any other does.
  assert.deepEqual(models.map((each) => Math.round((at()[models.indexOf(each)]! / each.limit.context) * 100)), [85, 85, 85]);
  assert.deepEqual(models.map((each) => each.limit.output), [64_000, 64_000, 64_000]);

  await settings.set({ compactAt: 100 });
  await relimit();
  assert.deepEqual(at(), [100_000, 100_000, 100_000]);
  buffer = "50%";
  config = [{ info: { compaction: { buffer: "20%" } } }, { info: { compaction: { buffer } } }, { info: {} }];
  // The user edited OpenCode's config.
  edited();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(at(), [100_000, 100_000, 100_000]);
  await settings.set({ compactAt: null });
  await relimit();
  assert.deepEqual(models, base());
  stop();
  await settings.set({ compactAt: 50 });
  await relimit();
  assert.deepEqual(models, base());
});

test("an answer about the config that makes no sense is no buffer", () => {
  for (const config of [undefined, null, {}, [], [null, {}, { info: {} }]]) assert.equal(bufferIn(config), undefined);
});

test("an agent's new session keeps OpenCode's summary, and a summary is of everything", () => {
  const say = (role: string, text: string) => ({ role, content: [{ type: "text", text }] });
  const prompt = [say("user", "SUMMARY of all before"), ...Array.from({ length: 20 }, (_, n) => say(n % 2 ? "user" : "assistant", `<${n}>${"x".repeat(10_000)}`)), say("assistant", "last"), say("user", "go on")];
  const nothing = { count: 0, hash: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945" };
  const some = unseen(prompt, nothing)!;
  assert.match(some.before, /^user: SUMMARY of all before[\s\S]*left out[\s\S]*assistant: last$/);
  assert.ok(some.before.length < 101_000);
  assert.deepEqual(some.parts.map((part) => part.text), ["go on"]);
  // One very long message keeps its end too.
  assert.match(unseen([say("user", `${"y".repeat(150_000)}END`), say("assistant", "ok"), say("user", "go on")], nothing)!.before, /left out[\s\S]*yEND\n\nassistant: ok$/);
  const all = unseen(prompt, nothing, true)!;
  for (let n = 0; n < 20; n++) assert.ok(all.before.includes(`<${n}>`));
});

test("an older config read finishing late doesn't change the new threshold",async t=>{
  let edit:any, input=0;
  const ctx = { event:{subscribe:async function*(){}},model:{transform:async (fn:any)=>{edit=fn},reload:async()=>{
    const m={providerID:"p",id:"m",limit:{context:1000000,input:1000000}};
    edit({list:()=>[m],update:(_:any,__:any,f:any)=>f(m)});
    input=m.limit.input;
  }}};
  const config=(buffer:string)=>[{info:{compaction:{buffer}}}];
  const old = Promise.withResolvers<any>();
  let calls=0;
  t.after(await limitModels(ctx,async()=>400,async()=> ++calls===1?old.promise:config("50%")));
  await relimit();
  const fresh=input;
  old.resolve(config("20%"));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(input,fresh);
});

test("a buffer that makes no sense counts as none", () => {
  const usual = inputFor(400_000, { context: 1_000_000 });
  for (const buffer of ["bad", "", "-5%", "100%", -1, NaN]) assert.equal(inputFor(400_000, { context: 1_000_000 }, buffer), usual, String(buffer));
});
