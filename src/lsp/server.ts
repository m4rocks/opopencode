import { type ChildProcess, spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { run } from "../run.ts";
import { type Language, languageID, type Start } from "./servers.ts";

type Json = any;
const WINDOWS = process.platform === "win32";
const MAX_MESSAGE = 64 * 1024 * 1024;
const MAX_HEADER = 64 * 1024;
const MAX_FILE = 5 * 1024 * 1024;
/** How long to wait, in milliseconds: for a server to start, to load the project, to answer; and unused before it is stopped. */
export const TIMES = { start: 15_000, load: 60_000, answer: 15_000, idle: 10 * 60_000 };

export const frame = (message: Json): Buffer => {
  const body = Buffer.from(JSON.stringify(message));
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
};

/** Reads messages out of a server's output. Lengths count bytes, and a message may arrive cut anywhere, inside a character too. Throws on anything else. */
export function reader(onMessage: (message: Json) => void): (chunk: Buffer) => void {
  let chunks: Buffer[] = [];
  let size = 0;
  let need: number | null = null;
  return (chunk) => {
    chunks.push(chunk);
    size += chunk.length;
    while (size > 0 && (need === null || size >= need)) {
      const all: Buffer = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
      let rest: Buffer;
      if (need === null) {
        const end = all.indexOf("\r\n\r\n");
        chunks = [all];
        if (end < 0 && size <= MAX_HEADER) return;
        const length = end < 0 ? undefined : /^content-length: *(\d+) *$/im.exec(all.toString("latin1", 0, end))?.[1];
        if (length === undefined || Number(length) > MAX_MESSAGE) throw new Error("not a language server message");
        need = Number(length);
        rest = all.subarray(end + 4);
      } else {
        const body = all.toString("utf8", 0, need);
        rest = all.subarray(need);
        need = null;
        onMessage(JSON.parse(body));
      }
      chunks = [rest];
      size = rest.length;
    }
  };
}

/** One spelling for a file, since servers write the same URI in different ways. */
const keyOf = (uri: string) => { try { const path = fileURLToPath(uri); return WINDOWS ? path.toLowerCase() : path; } catch { return uri; } };

interface Doc { file: string; uri: string; languageId: string; version: number; stamp: string; text: string; /** What had been published, and edited, when the server was last told of this file. */ published: number; edits: number }

export class Server {
  /** The project folders using it. It stops when the last one is unloaded. */
  readonly users = new Set<string>();
  readonly ready: Promise<void>;
  dead = false;
  private readonly language: Language;
  private readonly start: Start;
  private readonly child: ChildProcess;
  private readonly onEnd: () => void;
  private readonly started = Date.now();
  private readonly waiting = new Map<number, { resolve: (value: Json) => void; reject: (error: Error) => void }>();
  private readonly docs = new Map<string, Doc>();
  private readonly found = new Map<string, { at: number; items: Json[] }>();
  private readonly loading = new Set<string>();
  private quiet: boolean;
  private published = 0;
  private edits = 0;
  private ids = 0;
  private said = "";
  private can: Json = {};
  private syncing: Promise<unknown> = Promise.resolve();
  /** Calls to open a file, and how many had come when all files were last looked at. */
  private asked = 0;
  private looked = 0;
  private idle: NodeJS.Timeout | undefined;

  constructor(language: Language, start: Start, onEnd: () => void) {
    this.language = language;
    this.start = start;
    this.onEnd = onEnd;
    // rust-analyzer answers with nothing until it has loaded the project, and says when it has.
    this.quiet = language.program !== "rust-analyzer";
    // Its own group where there are groups, so stopping it stops what it started too.
    this.child = spawn(start.command[0]!, start.command.slice(1), { cwd: start.root, windowsHide: true, detached: !WINDOWS, stdio: "pipe" });
    this.child.once("error", (error) => this.end(error.message));
    // "close" comes once its last words are read, but a program it left behind can hold that back.
    this.child.once("close", () => this.end());
    this.child.once("exit", () => setTimeout(() => this.end(), 300));
    this.child.stdin!.on("error", () => {});
    this.child.stderr!.setEncoding("utf8").on("data", (text: string) => { this.said = (this.said + text).slice(-2000); });
    const read = reader((message) => this.receive(message));
    this.child.stdout!.on("data", (chunk: Buffer) => { if (!this.dead) try { read(chunk); } catch { void this.stop("It wrote something that isn't a language server message"); } });
    this.ready = this.initialize();
    this.ready.catch(() => {});
  }

  get pid() { return this.child.pid; }
  get busy() { return !this.quiet || this.loading.size > 0; }

  private async initialize() {
    const uri = pathToFileURL(this.start.root).href;
    try {
      const answer = await this.request("initialize", {
        processId: process.pid, rootUri: uri, rootPath: this.start.root, workspaceFolders: [{ uri, name: basename(this.start.root) }], initializationOptions: this.start.options,
        capabilities: {
          workspace: { workspaceFolders: true, symbol: {} }, window: { workDoneProgress: true }, experimental: { serverStatusNotification: true },
          textDocument: {
            synchronization: {}, hover: { contentFormat: ["markdown", "plaintext"] }, definition: { linkSupport: true }, references: {}, diagnostic: {},
            documentSymbol: { hierarchicalDocumentSymbolSupport: true }, publishDiagnostics: {},
          },
        },
      }, undefined, TIMES.start);
      this.can = answer?.capabilities ?? {};
      this.notify("initialized", {});
    } catch (error) {
      await this.stop();
      throw new Error(`${this.language.name}'s language server did not start. ${error instanceof Error ? error.message : error}. If it keeps failing, install it again: ${this.language.install}`);
    }
  }

  private end(why?: string) {
    if (this.dead) return;
    this.dead = true;
    clearTimeout(this.idle);
    const reason = why ?? this.said.trim().split("\n").at(-1)?.trim();
    for (const { reject } of this.waiting.values()) reject(new Error(`${this.language.name}'s language server stopped${reason ? ` (${reason})` : ""}. The next call starts it again`));
    this.waiting.clear();
    this.onEnd();
  }

  /** Ends it and everything it started. Done once they are gone. */
  async stop(why = "It was stopped") {
    const { pid, exitCode, signalCode } = this.child;
    this.end(why);
    if (pid === undefined) return;
    if (!WINDOWS) { try { process.kill(-pid, "SIGKILL"); } catch { /* Gone already. */ } return; }
    // The number of a program that has ended may be another one's by now.
    if (exitCode === null && signalCode === null) await run("taskkill", ["/pid", String(pid), "/T", "/F"]).catch(() => this.child.kill());
  }

  private send(message: Json) { if (!this.dead) this.child.stdin!.write(frame({ jsonrpc: "2.0", ...message })); }
  private notify(method: string, params: Json) { this.send({ method, params }); }

  request(method: string, params: Json, signal?: AbortSignal, timeout?: number): Promise<Json> {
    if (this.dead) return Promise.reject(new Error(`${this.language.name}'s language server stopped. The next call starts it again`));
    signal?.throwIfAborted();
    // A server may hold its first answers back until it has loaded the project.
    const allowed = timeout ?? Math.max(TIMES.answer, this.started + TIMES.load - Date.now());
    clearTimeout(this.idle);
    this.idle = setTimeout(() => void this.stop(), TIMES.idle + allowed);
    this.idle.unref();
    const id = ++this.ids;
    return new Promise<Json>((resolve, reject) => {
      const giveUp = (why: string) => { this.notify("$/cancelRequest", { id }); done(); reject(new Error(why)); };
      const abort = () => giveUp("Stopped");
      const timer = setTimeout(() => giveUp(`${this.language.name}'s language server took too long to answer. Search the files instead, or try again later`), allowed);
      const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); this.waiting.delete(id); };
      signal?.addEventListener("abort", abort, { once: true });
      this.waiting.set(id, { resolve: (value) => { done(); resolve(value); }, reject: (error) => { done(); reject(error); } });
      this.send({ id, method, params });
    });
  }

  private receive(message: Json) {
    const { id, method, params } = message ?? {};
    if (method === undefined) {
      const waiter = this.waiting.get(id);
      if (message?.error) waiter?.reject(new Error(`${this.language.name}'s language server answered: ${message.error.message}`));
      else waiter?.resolve(message?.result ?? null);
    } else if (id !== undefined) {
      // A server may wait for these. None of our answers carries a setting.
      this.send({ id, result: method === "workspace/configuration" ? (params?.items ?? []).map(() => null) : method === "workspace/workspaceFolders" ? [{ uri: pathToFileURL(this.start.root).href, name: basename(this.start.root) }] : null });
    } else if (method === "textDocument/publishDiagnostics") {
      // About the file as it was before the last change.
      if (params.version < (this.docs.get(keyOf(params.uri))?.version ?? 0)) return;
      this.found.set(keyOf(params.uri), { at: ++this.published, items: params.diagnostics ?? [] });
    }
    else if (method === "experimental/serverStatus") this.quiet = params.quiescent === true;
    else if (method === "$/progress") {
      if (params.value?.kind === "begin") this.loading.add(String(params.token));
      if (params.value?.kind === "end") this.loading.delete(String(params.token));
    }
  }

  private async until(done: () => boolean, deadline: number, signal?: AbortSignal): Promise<boolean> {
    while (!done()) {
      signal?.throwIfAborted();
      if (this.dead || Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return true;
  }

  /** Tells the server what `file`, and every file it was told of before, holds on disk now, then gives it time to load the project. */
  async open(file: string, signal?: AbortSignal): Promise<string> {
    const asked = ++this.asked;
    const turn = this.syncing.then(async () => {
      const key = keyOf(pathToFileURL(file).href);
      // Two edits can fall in one tick of the disk's clock, so the file that matters is read every time.
      // The others are looked at once for all the calls that wait, not once for each.
      const others = this.looked < asked;
      if (others) this.looked = this.asked;
      for (const [at, doc] of this.docs) if (others || at === key) await this.update(doc, at === key);
      if (!this.docs.has(key)) await this.update({ file, uri: pathToFileURL(file).href, languageId: languageID(this.language, file), version: 0, stamp: "", text: "", published: 0, edits: 0 });
      const doc = this.docs.get(key);
      if (doc === undefined) throw new Error(`${file} can't be read, or is over 5 MB`);
      return doc.uri;
    });
    this.syncing = turn.catch(() => {});
    const uri = await turn;
    await this.loaded(signal);
    return uri;
  }

  /** Waits for the project to load, counted from when the server started, so one that never finishes doesn't hold up every call. */
  async loaded(signal?: AbortSignal) { await this.until(() => !this.busy, this.started + TIMES.load, signal); }
  get hasOpen() { return this.docs.size > 0; }

  private async update(doc: Doc, sure = false) {
    const key = keyOf(doc.uri);
    const info = await stat(doc.file).catch(() => null);
    const stamp = info === null ? "" : `${info.mtimeMs} ${info.size}`;
    if (!sure && stamp !== "" && stamp === doc.stamp) return;
    const text = info === null || info.size > MAX_FILE ? null : await readFile(doc.file, "utf8").catch(() => null);
    if (text === doc.text && doc.version > 0) { doc.stamp = stamp; return; }
    this.edits++;
    if (text === null) {
      if (this.docs.delete(key)) this.notify("textDocument/didClose", { textDocument: { uri: doc.uri } });
      return;
    }
    doc.stamp = stamp;
    this.docs.set(key, doc);
    this.tell(doc, text);
  }

  private tell(doc: Doc, text: string) {
    doc.version++;
    doc.text = text;
    doc.published = this.published;
    doc.edits = this.edits;
    if (doc.version === 1) this.notify("textDocument/didOpen", { textDocument: { uri: doc.uri, languageId: doc.languageId, version: 1, text } });
    else this.notify("textDocument/didChange", { textDocument: { uri: doc.uri, version: doc.version }, contentChanges: [{ text }] });
  }

  /** The problems in an open file as it is now, or null when the server hasn't finished looking. */
  async diagnostics(uri: string, signal?: AbortSignal): Promise<Json[] | null> {
    const textDocument = { uri };
    if (this.start.tsserver) {
      // It publishes what it found in parts, and nothing says which part is the last. Asking its tsserver gets all of it at once.
      const ask = (command: string) => this.request("workspace/executeCommand", { command: "typescript.tsserverRequest", arguments: [command, { file: uri }] }, signal);
      const parts = [await ask("syntacticDiagnosticsSync"), await ask("semanticDiagnosticsSync")];
      return parts.flatMap((part) => part?.body ?? []).map((each: Json) => ({
        severity: each.category === "error" ? 1 : each.category === "warning" ? 2 : 4, message: each.text, range: { start: { line: each.start.line - 1, character: each.start.offset - 1 } },
      }));
    }
    if (this.can.diagnosticProvider) return (await this.request("textDocument/diagnostic", { textDocument }, signal))?.items ?? null;
    const key = keyOf(uri);
    const doc = this.docs.get(key);
    if (doc === undefined) return null;
    // Another file changed since the server last looked at this one, so it is asked to look again.
    if (doc.edits !== this.edits) this.tell(doc, await readFile(doc.file, "utf8"));
    const fresh = () => (this.found.get(key)?.at ?? 0) > doc.published;
    return (await this.until(fresh, Date.now() + TIMES.answer, signal)) ? this.found.get(key)!.items : null;
  }
}

/** The running servers. Shared by every project folder, and by the next version of this plugin after a reload. */
const servers: Map<string, Server> = ((globalThis as Json).__opopencode_lsp ??= new Map());

/** The one server for a language and root, started when there is none. */
export async function serverFor(directory: string, language: Language, start: Start): Promise<Server> {
  const key = `${language.name} ${WINDOWS ? start.root.toLowerCase() : start.root}`;
  let server = servers.get(key);
  if (server === undefined || server.dead) {
    const fresh: Server = new Server(language, start, () => { if (servers.get(key) === fresh) servers.delete(key); });
    servers.set(key, server = fresh);
  }
  server.users.add(directory);
  await server.ready;
  return server;
}

/** Stops the servers only `directory` uses. For when its plugin unloads. */
export async function stopLsp(directory: string): Promise<void> {
  await Promise.all([...servers.values()].map(async (server) => { if (server.users.delete(directory) && server.users.size === 0) await server.stop(); }));
}
