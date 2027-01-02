// The rules that keep a user's work and secrets safe are written in Blood (core/) and built into one WebAssembly file.
// This asks them, in JSON. They only answer: what has to be looked up, they are given.
import { readFileSync } from "node:fs";

import type { Core } from "./core-types.ts";

// The built plugin is one file beside it; the tests run from src/.
const module = new WebAssembly.Module(readFileSync(new URL(import.meta.url.endsWith("/dist/server.js") ? "./core.wasm" : "../dist/core.wasm", import.meta.url)));
const [encoder, decoder] = [new TextEncoder(), new TextDecoder()];
/** Past this it is started anew, since the memory of WebAssembly never shrinks. */
const LARGE = 64 * 1024 * 1024;

interface Exports { memory: WebAssembly.Memory; blood_alloc(size: number, align: number): number; blood_free(at: number, size: number): void; op_call(name: number, length: number, input: number, size: number, describe: number): void; __wasm_call_ctors?(): void }
let own: Exports | null = null;
let answer = { ok: false, text: "" };

function start(): Exports {
  const { exports } = new WebAssembly.Instance(module, { env: {
    op_answer: (ok: number, at: number, length: number) => { answer = { ok: ok === 1, text: decoder.decode(new Uint8Array((exports.memory as WebAssembly.Memory).buffer, at >>> 0, length >>> 0)) }; },
  } });
  const made = exports as unknown as Exports;
  made.__wasm_call_ctors?.();
  return made;
}

/** As JSON. Half a character, which cutting a text can leave, would make all of it unreadable. */
function written(value: unknown): Uint8Array {
  const text = JSON.stringify(value);
  return encoder.encode(/\\ud[89a-f]/.test(text) ? JSON.stringify(value, (_, each) => (typeof each === "string" ? each.toWellFormed() : each)) : text);
}

/** What the core says in JSON, or an error with its words. Asked to `describe`, it tells the types of a rule instead. */
export function told(name: string, input: unknown, describe = false): string {
  const [asked, given] = [encoder.encode(name), written(input)];
  // Kept only when it came back: one that stopped halfway isn't asked again.
  const using = own ?? start();
  own = null;
  const at = using.blood_alloc(asked.length + given.length, 16) >>> 0;
  if (at === 0) throw new Error("WebAssembly is out of memory");
  const into = new Uint8Array(using.memory.buffer, at, asked.length + given.length);
  into.set(asked);
  into.set(given, asked.length);
  using.op_call(at, asked.length, at + asked.length, given.length, describe ? 1 : 0);
  using.blood_free(at, asked.length + given.length);
  if (using.memory.buffer.byteLength < LARGE) own = using;
  if (!answer.ok) throw new Error(answer.text);
  return answer.text;
}

export const core = <Name extends keyof Core>(name: Name, input: Core[Name]["in"]): Core[Name]["out"] => JSON.parse(told(name, input));
