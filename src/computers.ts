import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join, relative } from "node:path";

import { run } from "./run.ts";

type Json = any;
/** `urls`: its other addresses that are its alone, to know it again where the user added it by one of them. */
export interface Computer { name: string; url: string; token: string; urls?: string[] }
export interface Store { get(key: string): Promise<any>; set(key: string, value: any): Promise<void> }

const KEY = "computers";
const isAddress = (name: string) => /^[\d.]+$|:/.test(name);

/** What this computer is called. A Mac can take its network address for its host name, but keeps its own name beside it. */
export async function ownName(): Promise<string> {
  const own = process.platform === "darwin" ? (await run("scutil", ["--get", "LocalHostName"])).stdout.trim() : "";
  return own || hostname();
}

/** A one-time code for a computer, and the addresses it listens on. */
export interface Invite { code: string; urls: string[] }

const isLoopback = (url: string) => /^(localhost|127\..*|\[::1\])$/.test(new URL(url).hostname);
/** Tailscale's addresses work from any network, so they are tried before the home network's. */
const isTailscale = (url: string) => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(new URL(url).hostname);
const isPrivate = (url: string) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[f[cde])/.test(new URL(url).hostname);
/** The addresses another computer can use, the best first. */
export const reachable = (urls: string[]): string[] => urls.filter((url) => !isLoopback(url)).sort((a, b) => Number(isTailscale(b)) - Number(isTailscale(a)));

export class Computers {
  private readonly store: Store;
  constructor(store: Store) { this.store = store; }

  async list(): Promise<Computer[]> { return (await this.store.get(KEY)) ?? []; }

  /** The linked computers with all addresses they go by now. One that is off keeps those it had. */
  async known(): Promise<Computer[]> {
    const found = new Map<string, string[]>();
    await Promise.all((await this.list()).map(async (computer) => {
      const info = await ask(computer, "GET", "/api/info", undefined, 3_000).catch(() => null);
      // A home network's address may be another computer's elsewhere.
      if (Array.isArray(info?.urls)) found.set(computer.url, info.urls.filter((url: Json) => typeof url === "string" && URL.canParse(url) && (isTailscale(url) || (url.startsWith("https:") && !isLoopback(url) && !isPrivate(url)))));
    }));
    if ((await this.list()).some((each) => found.has(each.url) && found.get(each.url)!.join() !== (each.urls ?? []).join())) {
      await this.change((all) => all.map((each) => (found.has(each.url) ? { ...each, urls: found.get(each.url)! } : each)));
    }
    return this.list();
  }

  /** Redeems a one-time link from `opencode pair` (or Settings, Pairing) on the other computer. */
  async link(text: string): Promise<string> {
    const match = /(https?:\/\/[^\s/]+)\/(?:auth\/connect\/|#pair=)([\w-]+)/.exec(text.trim());
    if (match === null) throw new Error("Paste the whole link that `opencode pair` prints on the other computer");
    return this.redeem(match[1]!, match[2]!);
  }

  /** Lets a computer linked here link back with this one's invite, so one link works both ways. */
  async invite(name: string, { code, urls }: Invite): Promise<void> {
    const open = reachable(urls);
    if (open.length === 0) throw new Error("OpenCode here only accepts connections from this computer. Run `opencode service set hostname 0.0.0.0`, then link again");
    await plugin(await this.named(name), "computers.back", { name: await ownName(), code, urls: open }, 60_000);
  }

  /** The other side of `invite`: links the computer that just linked this one. */
  async back({ name, code, urls }: Invite & { name: string }): Promise<void> {
    for (const url of reachable(urls)) {
      try { await this.redeem(url, code, name); return; } catch (error) { if (!(error instanceof Unreachable)) throw error; }
    }
    throw new Error(`${await ownName()} can't reach ${name} at ${reachable(urls).join(" or ")}. A firewall may be in the way`);
  }

  private async redeem(url: string, code: string, called?: string): Promise<string> {
    const answer = await fetch(`${url}/auth/connect/${code}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) })
      .catch(() => { throw new Unreachable(`${new URL(url).host} can't be reached. Is it on, with OpenCode running?`); });
    if (!answer.ok) throw new Error(answer.status === 401 ? "That link expired or was already used" : `That computer answered ${answer.status}`);
    const { token } = (await answer.json()) as { token: string };
    const name = called ?? await this.nameOf(url, token);
    await this.change((all) => [...all.filter((each) => each.url !== url && each.name.toLowerCase() !== name.toLowerCase()), { name, url, token }]);
    return name;
  }

  private async nameOf(url: string, token: string): Promise<string> {
    const info = await ask({ name: "", url, token }, "GET", "/api/info");
    const told = String(info?.hostname ?? info?.data?.hostname ?? new URL(url).hostname);
    return isAddress(told) ? await plugin({ name: told, url, token }, "name").catch(() => told) : told.split(".")[0]!;
  }

  forget(name: string) { return this.change((all) => all.filter((each) => each.name.toLowerCase() !== name.toLowerCase())); }

  // One at a time, however many project folders have the plugin open, or two links at once would lose one.
  private change(work: (all: Computer[]) => Computer[]): Promise<void> {
    const next = lock.last.catch(() => {}).then(async () => this.store.set(KEY, work(await this.list())));
    lock.last = next;
    return next;
  }

  /** Forgets a computer and has it forget this one. One that is off keeps its side until it is removed there too. */
  async part(name: string): Promise<void> {
    const computer = await this.named(name);
    await this.forget(name);
    await plugin(computer, "computers.forget", { name: await ownName(), told: true }, 5_000).catch(() => {});
  }

  async named(name: string): Promise<Computer> {
    const all = await this.list();
    const found = all.find((each) => each.name.toLowerCase() === name.toLowerCase());
    if (found === undefined) throw new Error(all.length === 0 ? "No computer is linked yet" : `No linked computer is called ${name}. Linked: ${all.map((each) => each.name).join(", ")}`);
    return found;
  }
}

class Unreachable extends Error {}

const lock: { last: Promise<unknown> } = ((globalThis as Json).__opopencode_computers ??= { last: Promise.resolve() });

export async function ask(computer: Computer, method: string, path: string, body?: Json, timeout = 20_000): Promise<Json> {
  const answer = await fetch(`${computer.url}${path}`, {
    method,
    headers: { authorization: `Basic ${Buffer.from(`opencode:${computer.token}`).toString("base64")}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeout),
  }).catch((error) => { throw new Error(error?.name === "TimeoutError" ? `${computer.name || computer.url} took too long to answer` : `${computer.name || computer.url} can't be reached. Is it on, with OpenCode running?`); });
  const text = await answer.text();
  if (!answer.ok) throw new Error(`${computer.name || computer.url} answered ${answer.status}: ${text.slice(0, 200)}`);
  return text === "" ? null : JSON.parse(text);
}

export const sessionsOn = async (computer: Computer): Promise<Json[]> =>
  ((await ask(computer, "GET", "/api/session?limit=30"))?.data ?? []).map((session: Json) => ({ id: session.id, title: session.title, directory: session.location?.directory, updated: session.time?.updated }));

/** A session's conversation in plain text, newest part when it is long. */
export function transcript(messages: Json[], max = 12_000): string {
  const lines = messages.flatMap((message) => {
    if (message.type === "user") return [`User: ${message.text}`];
    if (message.type !== "assistant") return [];
    return [`Agent: ${(message.content ?? []).map((part: Json) => (part.type === "text" ? part.text : part.type === "tool" ? `[${part.name ?? part.tool}]` : "")).filter(Boolean).join("\n")}`];
  });
  return lines.join("\n\n").slice(-max);
}

export async function read(computer: Computer, sessionID: string): Promise<string> {
  const page = await ask(computer, "GET", `/api/session/${encodeURIComponent(sessionID)}/message?limit=50&order=desc`);
  return transcript([...(page?.data ?? [])].reverse());
}

export async function send(computer: Computer, sessionID: string, text: string, wait: boolean): Promise<string> {
  const path = `/api/session/${encodeURIComponent(sessionID)}`;
  await ask(computer, "POST", `${path}/prompt`, { text });
  if (!wait) return "Sent. The agent there is working on it.";
  await ask(computer, "POST", `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`, undefined, 10 * 60_000);
  const messages: Json[] = (await ask(computer, "GET", `${path}/message?limit=10&order=desc`))?.data ?? [];
  const reply = messages.find((message) => message.type === "assistant");
  return reply === undefined ? "It finished without a reply." : transcript([reply]);
}

export async function start(computer: Computer, directory: string, text: string): Promise<string> {
  const created = await ask(computer, "POST", "/api/session", { agent: "build", location: { directory } });
  await ask(computer, "POST", `/api/session/${created.data.id}/prompt`, { text });
  return created.data.id;
}

/** Calls this same plugin on another computer. Its plugins load on first use, so a cold one is asked again. */
export async function plugin(computer: Computer, method: string, input: Json = {}, timeout?: number, patience = 15): Promise<Json> {
  for (let tries = 0; ; tries++) {
    try {
      const { output } = await ask(computer, "POST", `/api/rpc/opopencode/${method}`, { input }, timeout);
      if (output.error) throw new Error(output.error);
      return output.value;
    } catch (error) {
      if (String(error).includes("rpc.method_not_found")) throw new Error(`${computer.name} runs an older OPopencode. Update it below.`);
      if (!String(error).includes("rpc.unavailable")) throw error;
      if (tries === patience) throw new Error(`${computer.name} doesn't have OPopencode`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

/** OpenCode's global config folder, found the way OpenCode finds it. */
export const configFolder = () => process.env.OPENCODE_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");
