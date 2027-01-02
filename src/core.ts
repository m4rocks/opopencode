// The plugin's logic is written in Blood (core/) and built into one WebAssembly file. This starts it, hands it what it
// is asked about as JSON, and does for it what only JavaScript can: wait, read files, run programs and ask OpenCode.
import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

import type { CoreName } from "./core-names.ts";

export type { CoreName };
/** The names of one part of the core: `limits` for `command.limits`. */
export type Of<Part extends string> = CoreName extends infer Name ? Name extends `${Part}.${infer Rest}` ? Rest : never : never;
type Json = any;
type Work = (...args: Json[]) => Json;
/** What Blood may ask for during one call, beside what every call has. */
export type Hands = Record<string, Work>;
interface Instance { exports: Json; hands: Hands; result: string; kept: Uint8Array }

// The built plugin is one file beside it; the tests run from src/.
const place = new URL(import.meta.url.endsWith("/dist/server.js") ? "./core.wasm" : "../dist/core.wasm", import.meta.url);
const WASM = WebAssembly as Json;
const module = (() => {
  // Waiting inside WebAssembly is younger than the rest of it.
  if (typeof WASM.Suspending !== "function") throw new Error("OPopencode needs a newer OpenCode: this one's runtime can't pause WebAssembly");
  return new WebAssembly.Module(readFileSync(place));
})();
const [encoder, decoder] = [new TextEncoder(), new TextDecoder()];
/** Past this an instance that held a large chat is let go, as its memory never shrinks. */
const LARGE = 64 * 1024 * 1024;

const usual: Hands = {
  now: () => Date.now(),
  sleep: (ms: number) => new Promise<void>((done) => setTimeout(done, ms)),
  fetch: async (url: string, { method, headers, body, timeout }: Json) => {
    const answer = await fetch(url, { method, headers, ...(body == null ? {} : { body }), signal: AbortSignal.timeout(timeout) })
      .catch((error) => { throw Object.assign(new Error(error?.message ?? String(error)), { code: error?.name ?? "" }); });
    return { ok: answer.ok, status: answer.status, text: await answer.text() };
  },
  url: (text: string) => { if (!URL.canParse(text)) return null; const { host, hostname, origin, pathname, protocol } = new URL(text); return { host, hostname, origin, pathname, protocol }; },
  "path.place": (cwd: string, given: string) => {
    const path = resolve(cwd, given.replace(/^\/(?=[A-Za-z]:)/, ""));
    const inside = relative(cwd, path);
    const outside = inside.startsWith("..") || isAbsolute(inside);
    return { path, shown: (outside ? path : inside || ".").replaceAll("\\", "/"), outside };
  },
};

const bytes = (instance: Instance, at: number, length: number) => new Uint8Array(instance.exports.memory.buffer, at >>> 0, length >>> 0);
/** Does one thing Blood asked for. `all` does several at once, and `flow` is one of Blood's own, in an instance of its own. */
function work(own: Instance, op: string, args: Json[]): Json {
  if (op === "flow") return flow(args[0], args[1], own.hands);
  if (op === "all") return Promise.all(args[0].map(async (each: Json) => { try { return { value: await work(own, each.op, each.args) }; } catch (error) { return failure(error); } }));
  const hand = own.hands[op] ?? usual[op];
  if (hand === undefined) throw new Error(`Nothing here does ${op}`);
  return hand(...args);
}
/** As JSON. Half a character, which cutting a text can leave, would make all of it unreadable for Blood. */
const written = (value: Json): Uint8Array => {
  const text = JSON.stringify(value);
  return encoder.encode(/\\ud[89a-f]/.test(text) ? JSON.stringify(value, (_, each) => (typeof each === "string" ? (each as Json).toWellFormed() : each)) : text);
};
const failure = (error: unknown) => ({ error: error instanceof Error ? error.message : String(error), code: (error as Json)?.code ?? "" });

function start(waits: boolean): Instance {
  const own: Instance = { exports: null, hands: {}, result: "", kept: new Uint8Array() };
  const keep = (answer: Json) => { own.kept = written(answer); return own.kept.length; };
  const ask = (at: number, length: number): number | Promise<number> => {
    const { op, args } = JSON.parse(decoder.decode(bytes(own, at, length)));
    try {
      const value = work(own, op, args);
      if (!(value instanceof Promise)) return keep({ value });
      if (!waits) throw new Error(`${op} can't be waited for here`);
      return value.then((value) => keep({ value }), (error) => keep(failure(error)));
    } catch (error) { return keep(failure(error)); }
  };
  own.exports = new WebAssembly.Instance(module, { env: {
    op_host_ask: waits ? new WASM.Suspending(ask) : ask,
    op_host_take: (at: number, length: number) => { bytes(own, at, length).set(own.kept); return length; },
    op_host_answer: (at: number, length: number) => { own.result = decoder.decode(bytes(own, at, length)); },
  } }).exports;
  own.exports.__wasm_call_ctors?.();
  return own;
}

/** Instances at rest. One that waits is nobody else's, since its stack is in its memory. */
const idle: Record<"waits" | "answers", Instance[]> = { waits: [], answers: [] };
const take = (kind: "waits" | "answers", hands: Hands) => { const own = idle[kind].pop() ?? start(kind === "waits"); own.hands = hands; return own; };
const rest = (kind: "waits" | "answers", own: Instance) => { own.hands = {}; if (idle[kind].length < 8 && own.exports.memory.buffer.byteLength < LARGE) idle[kind].push(own); };

function send(own: Instance, name: CoreName, args: Json[]): [number, number] {
  const input = written({ name, args });
  const at = own.exports.blood_alloc(input.length, 16) >>> 0;
  if (at === 0) throw new Error("WebAssembly is out of memory");
  bytes(own, at, input.length).set(input);
  return [at, input.length];
}
function receive(own: Instance, at: number, length: number): Json {
  own.exports.blood_free(at, length);
  const answer = JSON.parse(own.result);
  own.result = "";
  if (answer.error !== undefined) throw Object.assign(new Error(answer.error), answer.code ? { code: answer.code } : {});
  return answer.value;
}

/** Asks Blood something it can answer at once. One that trapped isn't used again. */
export function blood(name: CoreName, args: Json[], hands: Hands = {}): Json {
  const own = take("answers", hands);
  const [at, length] = send(own, name, args);
  own.exports.op_call(at, length);
  try { return receive(own, at, length); } finally { rest("answers", own); }
}

/** Has Blood do something that waits. Any number may run at once. */
export async function flow(name: CoreName, args: Json[], hands: Hands = {}): Promise<Json> {
  const own = take("waits", hands);
  const [at, length] = send(own, name, args);
  await WASM.promising(own.exports.op_call)(at, length);
  try { return receive(own, at, length); } finally { rest("waits", own); }
}
