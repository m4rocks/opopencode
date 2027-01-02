import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

import { run } from "./run.ts";

type Json = any;

/** One agent process speaking JSON-RPC lines: ACP agents, and `codex app-server`, which frames the same way. */
export class Agent {
  private next = 0;
  private waiting = new Map<number, { resolve: (value: Json) => void; reject: (error: Error) => void }>();
  private child: ChildProcess;
  closed = false;
  onUpdate: (update: Json) => void = () => {};
  onRequest: (method: string, params: Json) => Promise<Json> = async () => { throw new Error("not supported"); };

  constructor(program: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
    this.child = spawn(program, args, { cwd: options.cwd, env: { ...process.env, ...options.env }, windowsHide: true, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "ignore"] });
    const end = (why: string) => {
      if (this.closed) return;
      this.closed = true;
      for (const { reject } of this.waiting.values()) reject(new Error(why));
      this.waiting.clear();
    };
    this.child.once("error", (error) => end(`${program} could not start: ${error.message}`));
    this.child.once("exit", (code) => end(`${program} stopped (${code})`));
    this.child.stdin!.on("error", () => {});
    createInterface({ input: this.child.stdout! }).on("line", (line) => this.read(line));
  }

  private read(line: string) {
    let message: Json;
    try { message = JSON.parse(line); } catch { return; }
    if (message.method !== undefined) {
      if (message.id === undefined) {
        if (message.method === "session/update") this.onUpdate(message.params?.update);
        return;
      }
      this.onRequest(message.method, message.params).then(
        (result) => this.write({ jsonrpc: "2.0", id: message.id, result }),
        (error) => this.write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: String(error?.message ?? error) } }),
      );
      return;
    }
    const waiting = this.waiting.get(message.id);
    if (waiting === undefined) return;
    this.waiting.delete(message.id);
    if (message.error !== undefined) waiting.reject(new Error(message.error.message ?? "request failed"));
    else waiting.resolve(message.result);
  }

  private write(message: Json) { if (!this.closed) this.child.stdin!.write(`${JSON.stringify(message)}\n`); }

  request(method: string, params: Json, timeout?: number): Promise<Json> {
    if (this.closed) return Promise.reject(new Error("the agent is not running"));
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = timeout === undefined ? undefined : setTimeout(() => { this.waiting.delete(id); reject(new Error(`${method} did not answer`)); }, timeout);
      this.waiting.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: Json) { this.write({ jsonrpc: "2.0", method, params }); }

  /** Ends it, and what it started, which can outlive it. */
  stop() {
    this.child.stdin!.end();
    const { pid } = this.child;
    if (pid === undefined) return;
    const end = (signal: NodeJS.Signals) => {
      if (process.platform !== "win32") { try { process.kill(-pid, signal); } catch { /* All gone. */ } return; }
      // The number of a program that has ended may be another one's by now.
      if (this.child.exitCode === null && this.child.signalCode === null) void run("taskkill", ["/pid", String(pid), "/T", "/F"]).catch(() => this.child.kill());
    };
    setTimeout(() => end("SIGTERM"), 500).unref();
    if (process.platform !== "win32") setTimeout(() => end("SIGKILL"), 3_000).unref();
  }
}

export const initialize = { protocolVersion: 1, clientInfo: { name: "opopencode", version: "0.0.1" }, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } } };
