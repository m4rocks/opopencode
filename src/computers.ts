import { homedir, hostname } from "node:os";
import { join } from "node:path";

import { blood, flow, type CoreName, type Of } from "./core.ts";
import { run } from "./run.ts";

type Json = any;
/** `urls`: its other addresses that are its alone, to know it again where the user added it by one of them. */
export interface Computer { name: string; url: string; token: string; urls?: string[] }
export interface Store { get(key: string): Promise<any>; set(key: string, value: any): Promise<void> }

const KEY = "computers";

/** What this computer is called. A Mac can take its network address for its host name, but keeps its own name beside it. */
export async function ownName(): Promise<string> {
  const own = process.platform === "darwin" ? (await run("scutil", ["--get", "LocalHostName"])).stdout.trim() : "";
  return own || hostname();
}

/** A one-time code for a computer, and the addresses it listens on. */
export interface Invite { code: string; urls: string[] }

/** The addresses another computer can use, the best first. */
export const reachable = (urls: string[]): string[] => blood("computers.reachable", [urls]);

export class Computers {
  private readonly store: Store;
  constructor(store: Store) { this.store = store; }

  async list(): Promise<Computer[]> { return (await this.store.get(KEY)) ?? []; }

  private do(name: Of<"computers">, ...args: Json[]): Promise<Json> {
    return flow(`computers.${name}`, args, {
      "computers.list": () => this.list(), "own.name": ownName,
      "computers.change": (work: CoreName, ...rest: Json[]) => this.change((all) => blood(work, [all, ...rest])),
    });
  }

  /** The linked computers with all addresses they go by now. One that is off keeps those it had. */
  async known(): Promise<Computer[]> { await this.do("known"); return this.list(); }

  /** Redeems a one-time link from `opencode pair` (or Settings, Pairing) on the other computer. */
  link(text: string): Promise<string> { return this.do("link", text); }

  /** Lets a computer linked here link back with this one's invite, so one link works both ways. */
  async invite(name: string, invite: Invite): Promise<void> { await this.do("invite", name, invite); }

  /** The other side of `invite`: links the computer that just linked this one. */
  async back(input: Invite & { name: string }): Promise<void> { await this.do("back", input); }

  forget(name: string): Promise<void> { return this.change((all) => blood("computers.drop", [all, name])); }

  // One at a time, however many project folders have the plugin open, or two links at once would lose one.
  private change(work: (all: Computer[]) => Computer[]): Promise<void> {
    const next = lock.last.catch(() => {}).then(async () => this.store.set(KEY, work(await this.list())));
    lock.last = next;
    return next;
  }

  /** Forgets a computer and has it forget this one. One that is off keeps its side until it is removed there too. */
  async part(name: string): Promise<void> { await this.do("part", name); }

  named(name: string): Promise<Computer> { return this.do("named", name); }
}

const lock: { last: Promise<unknown> } = ((globalThis as Json).__opopencode_computers ??= { last: Promise.resolve() });

export const ask = (computer: Computer, method: string, path: string, body?: Json, timeout = 20_000): Promise<Json> => flow("computers.ask", [computer, method, path, body ?? null, timeout]);

export const sessionsOn = (computer: Computer): Promise<Json[]> => flow("computers.sessions", [computer]);

/** A session's conversation in plain text, newest part when it is long. */
export const transcript = (messages: Json[]): string => blood("computers.transcript", [messages]);

export const read = (computer: Computer, sessionID: string): Promise<string> => flow("computers.read", [computer, sessionID]);

export const send = (computer: Computer, sessionID: string, text: string, wait: boolean): Promise<string> => flow("computers.send", [computer, sessionID, text, wait]);

export const start = (computer: Computer, directory: string, text: string): Promise<string> => flow("computers.start", [computer, directory, text]);

/** Calls this same plugin on another computer. Its plugins load on first use, so a cold one is asked again. */
export const plugin = (computer: Computer, method: string, input: Json = {}, timeout = 20_000, patience = 15): Promise<Json> => flow("computers.plugin", [computer, method, input, timeout, patience]);

/** OpenCode's global config folder, found the way OpenCode finds it. */
export const configFolder = () => process.env.OPENCODE_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");
