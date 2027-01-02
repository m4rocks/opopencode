import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { type Computer, configFolder, plugin } from "./computers.ts";
import { matchesInstalled } from "./skills.ts";

type Json = any;
/** One synced thing: `skill/<name>`, `file/<path in the config folder>` or `config/<top-level key>`. */
export interface Item { hash: string; time: number; origin: string; deleted: boolean; size: number; /** Config fields its computer kept back. */ left?: Left[] }
interface Left { path: string[]; whole: boolean }
export interface State { id: string; met: string[]; items: Record<string, Item>; skipped: Skipped[] }
export interface Skipped { key: string; why: string }
export interface Applied { changed: string[]; deleted: string[]; kept: string[]; skipped: Skipped[]; /** Config fields the other computer kept back and this one lacks, such as an MCP server's token. */ missing: string[] }
/** `skipped` is everything that stayed where it was, on either computer. */
export interface Report { received: Applied; sent: Applied; skipped: Skipped[] }
/** A config value or a file's bytes in base64; for a skill, one of those per file. */
type Content = Json;
type Ask = (computer: Computer, method: string, input?: Json, timeout?: number) => Promise<Json>;

/** The file in a skill's folder that says where it is from and what was installed. Without it a skill can't be updated. */
export const META = ".opopencode-skill.json";
const MAX_FILE = 1024 * 1024;
const MAX_ITEM = 4 * MAX_FILE;
const MAX_ENTRIES = 300;
const NONE: Applied = { changed: [], deleted: [], kept: [], skipped: [], missing: [] };

// ---- Order -----------------------------------------------------------------

/**
 * The newest change wins; the computer's id settles a tie. Times are kept exactly as their computer wrote them, and a
 * new change always gets one past the change it replaces (`after`), so an edit made on a slow clock still wins.
 */
const newer = (item: Item, than: Item | undefined) => than === undefined || item.time > than.time || (item.time === than.time && item.origin > than.origin);
const after = (before: number, time = 0) => Math.max(time > before ? Math.min(time, Date.now()) : Date.now(), before + 1);

// ---- What stays on this computer -------------------------------------------

const HIDDEN = Symbol("hidden");
/** Settings about the computer itself. The other one may not even have that shell. */
const OWN = new Set(["shell"]);
/** `whole` marks an entry that only this computer knows about, rather than a field of a shared one. */
interface Held extends Left { value: Json; at?: number }
const plain = (value: Json): value is Record<string, Json> => typeof value === "object" && value !== null && !Array.isArray(value);
const isPlugins = (path: string[]) => path.length === 1 && (path[0] === "plugins" || path[0] === "plugin");
const pluginName = (entry: Json): string => String(Array.isArray(entry) ? entry[0] : plain(entry) ? entry.package : entry);
const isLocalPlugin = (entry: Json) => /^-?(file:|[.~/\\]|[a-z]:[\\/])/i.test(pluginName(entry));

const SECRET_WORD = "(key|token|secret|password|passwd|passphrase|authorization|credentials?|cookie)";
const SECRET_NAME = new RegExp(`(^|[_\\-. ])(${SECRET_WORD}|auth|secrets|apikey)$`, "i");
const SECRET_FLAG = new RegExp(`^--?[\\w-]*(${SECRET_WORD}|auth|header|env)$|^-[He]$`, "i");
const KNOWN_KEY = /\b(sk-(?=[\w-]*\d)[\w-]{20,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{20,}|xox[a-z]-[\w-]{10,}|AKIA[A-Z0-9]{16}|AIza[\w-]{30,}|ya29\.[\w-]{20,}|hf_\w{20,}|npm_[A-Za-z\d]{30,}|eyJ[\w-]{10,}\.eyJ[\w-]{10,})|-----BEGIN [A-Z ]*PRIVATE KEY/;
const looksSecret = (text: string) =>
  KNOWN_KEY.test(text) || /^(bearer|basic)\s|\b(bearer\s+[\w.-]{16}|authorization:)/i.test(text) || /https?:\/\/[^/\s@]+@|:\/\/[^/\s:@]*:[^/\s@]+@/.test(text) || new RegExp(`${SECRET_WORD}\\w*=\\S`, "i").test(text) || /^--?[\w-]*(auth|header|env)=\S/i.test(text) ||
  (text.match(/[\w+=-]{32,}/g) ?? []).some((run) => /\d/.test(run) && (/^[\da-f-]+$/i.test(run) || (/[a-z]/.test(run) && /[A-Z]/.test(run))));

// A file is mostly prose and examples, so on top of known keys only a literal that reads as a real password counts.
const LITERALS = [
  /(?:api|access|private|secret)[_-]?key["']?\s*[=:]\s*["']?([^\s"'`,;)]{8,})/gi,
  /(?:token|secret|password|passwd|passphrase)["']?\s*[=:]\s*["']?([^\s"'`,;)]{8,})/gi,
  /--[\w-]*(?:token|secret|password|api-?key)[ =]["']?([^\s"'`,;)]{8,})/gi,
  /\bBearer\s+([\w.+/=-]{16,})/gi,
  /\b[a-z][\w+.-]*:\/\/[^/\s:@"'`]+:([^/\s@"'`]{6,})@/gi,
];
/** Not a variable, a placeholder, a piece of code or a path. */
const real = (value: string) => /\d/.test(value) && /[a-z]/i.test(value) && !/^[$<{[%*~./\\]|[(\[{]|\.\.|x{4}|\*{3}|example|your|change.?me|^(my|test)?(pass(word)?|secret|token)\d{0,4}$|^[a-z_]\w*(\.[a-z_]\w*)+$/i.test(value);
const leaks = (text: string) => KNOWN_KEY.test(text) || LITERALS.some((pattern) => [...text.matchAll(pattern)].some((match) => real(match[1]!)));
const secretName = (name: string) => SECRET_NAME.test(name.replace(/([a-z\d])([A-Z])/g, "$1_$2"));

/** Splits a config value into what other computers may have and what stays here. */
export function share(key: string, value: Json): { value: Json; held: Held[] } {
  const held: Held[] = [];
  if (OWN.has(key)) return { value: HIDDEN, held };
  const walk = (node: Json, path: string[]): Json => {
    const before = held.length;
    /** Keeps the whole node back, in place of whatever was kept back inside it. */
    const hide = () => { held.length = before; return HIDDEN; };
    if (typeof node === "string") return looksSecret(node) ? HIDDEN : node;
    if (Array.isArray(node)) {
      if (isPlugins(path)) return node.flatMap((entry, at) => {
        const inside = [...path, pluginName(entry)];
        const from = held.length;
        const shared = isLocalPlugin(entry) ? HIDDEN : walk(entry, inside);
        if (shared !== HIDDEN && (plain(entry) ? shared.package === entry.package : held.length === from)) return [shared];
        held.length = from;
        held.push({ path: inside, value: entry, whole: true, at });
        return [];
      });
      // A list with a hole in it means something else, so one secret keeps the whole list back.
      const shared = node.map((each, at) => (at > 0 && typeof node[at - 1] === "string" && SECRET_FLAG.test(node[at - 1]) ? HIDDEN : walk(each, [...path, String(at)])));
      return shared.includes(HIDDEN) || held.length > before ? hide() : shared;
    }
    if (!plain(node)) return node;
    const entries: [string, Json][] = [];
    for (const [name, child] of Object.entries(node)) {
      const inside = [...path, name];
      const secret = plain(child) ? /^(env|environment|headers|auth|credentials?|secrets)$/i.test(name) && Object.keys(child).length > 0 : secretName(name) && child !== "" && child !== null && typeof child !== "boolean";
      const shared = secret ? HIDDEN : walk(child, inside);
      if (shared !== HIDDEN) { entries.push([name, shared]); continue; }
      // An MCP server is useless without its command or address, so it stays here as a whole.
      if (path[0] === "mcp" && path.length > 1 && (name === "command" || name === "url")) return hide();
      held.push({ path: inside, value: child, whole: path[0] === "mcp" && plain(child) && ("command" in child || "url" in child) });
    }
    return Object.fromEntries(entries);
  };
  return { value: walk(value, [key]), held };
}

const child = (node: Json, name: string): Json => (Array.isArray(node) ? node.find((entry) => pluginName(entry) === name) : plain(node) && Object.hasOwn(node, name) ? node[name] : undefined);

const find = (config: Json, path: string[]): Json => path.reduce(child, config);

/** Puts what this computer kept back into a shared value. A field whose owner is gone goes with it. */
export function restore(value: Json, held: Held[]): Json {
  const result = structuredClone(value);
  for (const { path, value: own, whole, at } of held) {
    let node = result;
    for (const name of path.slice(1, -1)) {
      if (whole && plain(node) && !Object.hasOwn(node, name)) node[name] = {};
      node = child(node, name);
    }
    const name = path.at(-1)!;
    if (Array.isArray(node)) node.splice(Math.min(at ?? node.length, node.length), 0, own);
    else if (plain(node)) node[name] = own;
  }
  return result;
}

/** For a first link, where neither side may lose an entry: both, with the newer one winning what they share. */
export function union(older: Json, recent: Json, top = false): Json {
  if (plain(older) && plain(recent)) return Object.fromEntries([...new Set([...Object.keys(older), ...Object.keys(recent)])].map((name) => [name, !Object.hasOwn(recent, name) ? older[name] : !Object.hasOwn(older, name) ? recent[name] : union(older[name], recent[name])]));
  if (top && Array.isArray(older) && Array.isArray(recent)) return [...recent, ...older.filter((entry) => child(recent, pluginName(entry)) === undefined)];
  return recent;
}

const hollow = (value: Json): boolean => typeof value === "object" && value !== null && Object.values(value).every(hollow);

// ---- JSONC -----------------------------------------------------------------

/** Comments become spaces, so every offset still fits the original text. */
const blank = (text: string) => text.replace(/^\uFEFF/, " ").replace(/"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (part) => (part.startsWith('"') ? part : part.replace(/[^\r\n]/g, " ")));
export function parseJsonc(text: string): Record<string, Json> {
  const value = JSON.parse(blank(text).replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, (part) => (part === "," ? " " : part)));
  if (!plain(value)) throw new Error("The config is not an object");
  return value;
}

interface Span { name: string; start: number; value: number; end: number; comma: number }
function spans(text: string): { all: Span[]; close: number } {
  const clean = blank(text);
  const all: Span[] = [];
  let depth = 0;
  let open: Span | null = null;
  let close = -1;
  const finish = (at: number, comma: number) => {
    if (open === null) return;
    all.push({ ...open, end: open.value + clean.slice(open.value, at).trimEnd().length, comma });
    open = null;
  };
  for (const { 0: part, index } of clean.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],:]/g)) {
    if (part === "{" || part === "[") depth++;
    else if (part === "}" || part === "]") { if (--depth === 0) { finish(index, -1); close = index; } }
    else if (depth !== 1) continue;
    else if (part === ",") finish(index, index);
    else if (part === ":" && open !== null) (open as Span).value = index + 1 + clean.slice(index + 1).search(/\S/);
    else if (open === null) open = { name: JSON.parse(part), start: index, value: 0, end: 0, comma: -1 };
  }
  return { all, close };
}

/** Sets or removes one top-level key. Comments outside that key's value stay. */
export function editJsonc(text: string, key: string, value: Json | undefined): string {
  const expected = parseJsonc(text);
  const line = text.includes("\r\n") ? "\r\n" : "\n";
  const indent = /\n([ \t]+)"/.exec(text)?.[1] ?? "  ";
  const body = JSON.stringify(value, null, indent)?.replaceAll("\n", `${line}${indent}`);
  const { all, close } = spans(text);
  const at = all.findLastIndex((span) => span.name === key);
  const found = all[at];
  let result: string;
  if (value !== undefined) {
    const last = all.at(-1);
    if (found !== undefined) result = text.slice(0, found.value) + body + text.slice(found.end);
    else {
      const comma = last !== undefined && last.comma < 0;
      const from = last === undefined ? close : last.end;
      const between = text.slice(from, close).trimEnd();
      result = `${text.slice(0, from)}${comma ? "," : ""}${between}${line}${indent}${JSON.stringify(key)}: ${body}${line}${text.slice(close)}`;
    }
    Object.defineProperty(expected, key, { value, enumerable: true, configurable: true, writable: true });
  } else {
    if (found === undefined) return text;
    const previous = all[at - 1];
    const end = found.comma < 0 ? found.end : found.comma + 1;
    const head = found.comma < 0 && previous !== undefined ? text.slice(0, previous.comma) + text.slice(previous.comma + 1, found.start) : text.slice(0, found.start);
    const alone = /\n[ \t]*$/.test(head) && /^[ \t]*\r?\n/.test(text.slice(end));
    result = alone ? head.replace(/[ \t]*$/, "") + text.slice(end).replace(/^[ \t]*\r?\n/, "") : head + text.slice(end);
    delete expected[key];
    if (all.filter((span) => span.name === key).length > 1) return editJsonc(result, key, undefined);
  }
  if (!isDeepStrictEqual(parseJsonc(result), expected)) throw new Error(`Couldn't change ${key} in the config safely`);
  return result;
}

// ---- Files -----------------------------------------------------------------

const digest = (...parts: (string | Buffer)[]) => { const hash = createHash("sha256"); for (const part of parts) hash.update(part).update("\0"); return hash.digest("hex"); };
const sorted = (value: Json): Json => (Array.isArray(value) ? value.map(sorted) : plain(value) ? Object.fromEntries(Object.keys(value).sort().map((name) => [name, sorted(value[name])])) : value);
const hashValue = (value: Json) => digest(JSON.stringify(sorted(value)));
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const hashFiles = (files: Record<string, Buffer>) => digest(...Object.keys(files).sort(byName).flatMap((name) => [name, digest(files[name]!)]));
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const ifMissing = <A>(value: A) => (error: unknown): A => { if (missing(error)) return value; throw error; };

/** One name that means the same single file or folder on every system. */
const safeName = (name: string) => name.length <= 200 && !/^\.{1,2}$|[\\/:*?"<>|\u0000-\u001f]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name) && name !== "";
const safePath = (path: string) => path.length <= 400 && path.split("/").every(safeName);
const PRIVATE_FILE = /^(\.env.*|.*\.(pem|key|p12|pfx)|credentials?(\..*)?|auth\.json|\.npmrc|\.netrc|id_(rsa|ed25519|ecdsa).*|\.ds_store|thumbs\.db|\.opopencode-.*)$/i;
const PRIVATE_FOLDER = /^(\.git|node_modules|__pycache__|\.venv)$/i;
/** Where a skill is from, which its updates need. An item of its own: an older OPopencode leaves out a key it doesn't know, but would refuse a skill with this file in it. */
const RECORD = /^skills\/[^/]+\/\.opopencode-skill\.json$/;
const isPrivate = (path: string) => { if (RECORD.test(path)) return false; const names = path.split("/"); return PRIVATE_FILE.test(names.pop()!) || names.some((name) => PRIVATE_FOLDER.test(name)); };
const FILE_KEY = /^(AGENTS\.md|(agents?|commands?)\/.+\.md|skills\/[^/]+\.md|skills\/[^/]+\/\.opopencode-skill\.json)$/;

export function validKey(key: string): boolean {
  const [, kind, name] = /^(skill|file|config)\/([\s\S]+)$/.exec(key) ?? [];
  if (kind === "skill") return safeName(name!) && !name!.startsWith(".") && !PRIVATE_FOLDER.test(name!);
  if (kind === "file") return (!RECORD.test(name!) || validKey(`skill/${name!.split("/")[1]}`)) && FILE_KEY.test(name!) && safePath(name!) && !isPrivate(name!);
  return kind === "config" && name!.length <= 100 && name !== "__proto__";
}

/** Refuses a path that a link could lead out of `root`. */
async function guard(root: string, path: string) {
  let at = root;
  for (const name of path.split("/")) {
    at = join(at, name);
    if ((await lstat(at).catch(ifMissing(null)))?.isSymbolicLink()) throw new Error(`${path} goes through a link`);
  }
}

async function writeAtomic(path: string, content: string | Buffer, mode?: number) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.opopencode-${randomUUID()}.tmp`);
  try {
    const old = (await stat(path).catch(ifMissing(null)))?.mode;
    await writeFile(temporary, content, { mode: mode ?? 0o644 });
    if (old !== undefined) await chmod(temporary, old);
    for (let tries = 0; ; tries++) {
      // Windows refuses while another program holds the file open for a moment.
      try { await rename(temporary, path); return; } catch (error) {
        if (tries === 10 || !["EPERM", "EBUSY", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  } finally { await rm(temporary, { force: true }); }
}

// ---- Sync ------------------------------------------------------------------

interface Found { hash: string; mtime: number; size: number; left?: Left[]; content: () => Content }
interface Scan { found: Map<string, Found>; /** Present here but not shared, so neither missing nor replaceable. */ skipped: Map<string, string>; /** Present here with nothing to share. */ hollow: Set<string>; config: ConfigFile[] | null; gone: boolean }
interface ConfigFile { path: string; text: string; original: string; values: Record<string, Json> }
/** `seen` is the hash of what is here, when it isn't the item's own because a side keeps a field back. */
type Kept = Item & { seen?: string };
interface Saved { id: string; met: string[]; items: Record<string, Kept>; /** Items being written; cut short, they aren't the user's edits. */ pending: string[] }

const running: { locks: Map<string, Promise<unknown>>; timer?: NodeJS.Timeout; owners: Set<() => Promise<void>>; syncs: Map<string, Promise<Report>>; last: Map<string, Json> } =
  ((globalThis as Json).__opopencode_sync ??= { locks: new Map(), owners: new Set(), syncs: new Map(), last: new Map() });

/** Whether a skill's record is about the files in `folder`. */
async function describes(folder: string, record: Buffer | undefined): Promise<boolean> {
  try { const { files } = JSON.parse(String(record)); return plain(files) && matchesInstalled(folder, files); } catch { return false; }
}

export class Sync {
  private readonly config: string;
  private readonly data: string;
  private readonly ask: Ask;
  /** `config` is OpenCode's config folder and `data` is the plugin's own, for its records and backups. */
  constructor(config = configFolder(), data = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "opopencode"), ask: Ask = plugin) {
    this.config = config; this.data = data; this.ask = ask;
  }

  /** What this computer has, with when and where each thing last changed. */
  state(): Promise<State> {
    return this.alone(async () => {
      const saved = await this.load();
      const scan = await this.scan();
      await this.record(saved, scan);
      const items = Object.fromEntries(Object.entries(saved.items).filter(([key]) => !saved.pending.includes(key) && ((saved.items[key]!.deleted && !scan.skipped.has(key)) || scan.found.has(key))).map(([key, { seen: _, ...item }]) => [key, { ...item, ...(scan.found.get(key)?.left?.length ? { left: scan.found.get(key)!.left } : {}) }]));
      return { id: saved.id, met: saved.met, items, skipped: [...scan.skipped].map(([key, why]) => ({ key, why })) };
    });
  }

  content(keys: string[]): Promise<Record<string, Content>> {
    return this.alone(async () => {
      const { found } = await this.scan();
      return Object.fromEntries(keys.flatMap((key) => (found.has(key) ? [[key, found.get(key)!.content()]] : [])));
    });
  }

  /** Takes what is newer in another computer's state. Safe to repeat. `more` says that state isn't all of it yet. */
  apply(input: Json, contents: Record<string, Content> = {}, more = false): Promise<Applied> {
    return this.alone(async () => {
      const theirs = checked(input);
      const saved = await this.load();
      if (theirs.id === saved.id) throw new Error("That is this same computer");
      const scan = await this.scan();
      await this.record(saved, scan);
      const first = !saved.met.includes(theirs.id);
      const report: Applied = { changed: [], deleted: [], kept: [], skipped: [], missing: [] };
      const backup = join(this.data, "backups", `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 4)}`);
      // A first link is only over once both configs have been merged, or an entry only one side has could be lost.
      let partial = more || scan.config === null || theirs.skipped.some((each) => each.key === "config");
      /** Config changes, written together at the end. */
      const edits = new Map<string, Kept>();

      // A record says what its skill is, so the skill goes first.
      for (const [key, { left = [], ...item }] of Object.entries(theirs.items).sort(([a], [b]) => Number(RECORD.test(a.slice(5))) - Number(RECORD.test(b.slice(5))))) {
        const mine = saved.items[key];
        const here = scan.found.get(key);
        const name = key.slice(key.indexOf("/") + 1);
        const isConfig = key.startsWith("config/");
        const skip = (why: string) => report.skipped.push({ key, why });
        try {
          if (here !== undefined && !item.deleted && item.hash === mine?.hash) {
            if (newer(item, mine)) saved.items[key] = { ...item, ...(mine.seen === undefined ? {} : { seen: mine.seen }) };
            continue;
          }
          const joins = first && isConfig && here !== undefined && !item.deleted;
          if (!newer(item, mine) && !joins) continue;
          const why = scan.skipped.get(key) ?? (isConfig && scan.config === null ? "this computer's config can't be read" : undefined);
          if (why !== undefined) { skip(why); continue; }
          if (isConfig && OWN.has(name)) { skip("each computer has its own"); continue; }

          if (item.deleted) {
            if (here === undefined) { saved.items[key] = item; continue; }
            // A first link never deletes: what is here counts as newer, so it goes back to the other computer.
            if (first) { saved.items[key] = { hash: here.hash, size: here.size, deleted: false, time: after(item.time), origin: saved.id }; report.kept.push(key); continue; }
            if (isConfig) { this.editConfig(scan.config!, name, undefined, []); edits.set(key, item); continue; }
            if (await this.replace(saved, key, here.hash, backup, {})) { this.end(saved, key, item); report.deleted.push(key); }
            else skip("it changed during the sync");
            continue;
          }

          const content = contents[key];
          if (content === undefined) { partial ||= isConfig; continue; }
          if (isConfig) {
            const arrived = share(name, content);
            if (arrived.value === HIDDEN || arrived.held.length > 0) { skip("what arrived holds a secret or a local path"); continue; }
            const local = here?.content();
            const value = !joins ? content : newer(item, mine) ? union(local, content, isPlugins([name])) : union(content, local, isPlugins([name]));
            const seen = this.editConfig(scan.config!, name, value, left);
            // Only entries the sender lacks make this a new value to send back; fields kept here alone don't.
            if (joins && seen !== item.hash && (hashValue(value) !== item.hash || !newer(item, mine))) edits.set(key, { ...item, hash: seen, time: after(Math.max(item.time, mine!.time)), origin: saved.id });
            else edits.set(key, { ...(newer(item, mine) ? item : mine!), ...(seen === item.hash ? {} : { seen }) });
            continue;
          }
          const files = decode(key, content);
          if (hashFiles(files) !== item.hash) { skip("it changed on the way"); continue; }
          // That of another skill by the same name, or of none here, would name the wrong source or keep the name taken.
          if (RECORD.test(name) && !(await describes(join(this.config, dirname(name)), files[""]))) continue;
          if (await this.replace(saved, key, here?.hash, backup, files)) { this.end(saved, key, item); report.changed.push(key); }
          else skip("it changed during the sync");
        } catch (error) {
          partial ||= isConfig;
          skip(error instanceof Error ? error.message : String(error));
        }
      }

      const written = await this.writeConfig((scan.config ?? []).filter((file) => file.text !== file.original), backup);
      // OpenCode or the user wrote it meanwhile; the next round starts from that.
      if (!written) report.skipped.push({ key: "config", why: "the config changed during the sync" });
      else for (const [key, item] of edits) {
        saved.items[key] = item;
        report[item.deleted ? "deleted" : "changed"].push(key);
      }
      if (first && written && !partial) saved.met.push(theirs.id);
      await this.save(saved);

      const config = Object.assign({}, ...(scan.config ?? []).map((file) => parseJsonc(file.text)));
      report.missing = Object.values(theirs.items).flatMap((item) => (item.deleted ? [] : (item.left ?? []))).filter(({ path }) => find(config, path) === undefined).map(({ path }) => path.join("."));
      return report;
    });
  }

  /** Brings this computer and a linked one to the same state, both ways, so one link is enough. */
  run(computer: Computer): Promise<Report> {
    const busy = running.syncs.get(computer.url);
    if (busy !== undefined) return busy;
    const run = this.both(computer).then(
      (report) => { running.last.set(computer.name, { at: Date.now(), ...report }); return report; },
      (error) => { running.last.set(computer.name, { at: Date.now(), error: error instanceof Error ? error.message : String(error) }); throw error; },
    ).finally(() => running.syncs.delete(computer.url));
    running.syncs.set(computer.url, run);
    return run;
  }

  /** How the last round with each computer went, by its name. */
  status(): Record<string, Json> { return Object.fromEntries(running.last); }

  /** Syncs with every linked computer now and then. Each open project folder runs the plugin; they share one timer. */
  start(computers: () => Promise<Computer[]>, every = 60_000): () => void {
    const round = async () => { for (const computer of await computers()) await this.run(computer).catch(() => {}); };
    running.owners.add(round);
    running.timer ??= setInterval(() => void [...running.owners].at(-1)?.().catch(() => {}), every).unref();
    return () => {
      running.owners.delete(round);
      if (running.owners.size === 0) { clearInterval(running.timer); delete running.timer; }
    };
  }

  private async both(computer: Computer): Promise<Report> {
    const theirs = checked(await this.ask(computer, "sync.state"));
    const mine = await this.state();
    const contents: Record<string, Content> = {};
    for (const keys of batches(wanted(theirs.items, mine.items, !mine.met.includes(theirs.id)), theirs.items)) Object.assign(contents, await this.ask(computer, "sync.content", { keys }, 60_000));
    const received = await this.apply(theirs, contents);

    const now = await this.state();
    // Items with something kept back go every time, so the report keeps naming what the other computer lacks.
    const news = Object.keys(now.items).filter((key) => newer(now.items[key]!, theirs.items[key]) || now.items[key]!.left !== undefined);
    const refused = (key: string) => theirs.skipped.some((each) => each.key === key || (each.key === "config" && key.startsWith("config/")));
    const heavy = wanted(now.items, theirs.items, !theirs.met.includes(now.id)).filter((key) => !refused(key));
    const light = news.filter((key) => !heavy.includes(key) && !refused(key));
    // Deletions go in the first call. The other computer counts the first link as made only at the last one.
    const calls = [...(light.length > 0 || !theirs.met.includes(now.id) ? [{ keys: light, full: false }] : []), ...batches(heavy, now.items).map((keys) => ({ keys, full: true }))];
    // This computer's own config being unreadable also leaves the link unfinished.
    const unread = now.skipped.filter((each) => each.key === "config");
    const answers: Applied[] = [];
    for (const [at, { keys, full }] of calls.entries()) {
      const state = { ...now, skipped: unread, items: Object.fromEntries(keys.map((key) => [key, now.items[key]])) };
      answers.push(await this.ask(computer, "sync.receive", { state, contents: full ? await this.content(keys) : {}, more: at < calls.length - 1 }, 60_000));
    }
    const sent = answers.reduce((all, each) => ({ changed: [...all.changed, ...each.changed], deleted: [...all.deleted, ...each.deleted], kept: [...all.kept, ...each.kept], skipped: [...all.skipped, ...each.skipped], missing: [...new Set([...all.missing, ...each.missing])] }), NONE);
    // One line per thing, whichever side it stayed on.
    const stayed = new Map<string, Skipped>();
    const note = (list: Skipped[], where: string) => { for (const { key, why } of list) if (!stayed.has(key) && !(RECORD.test(key.slice(5)) && stayed.has(`skill/${key.split("/")[2]}`))) stayed.set(key, { key, why: where === "" ? why : `${why} (${where})` }); };
    note(now.skipped, "");
    note(theirs.skipped, `on ${computer.name}`);
    note(received.skipped, "");
    note(sent.skipped, `on ${computer.name}`);
    return { received, sent, skipped: [...stayed.values()] };
  }

  // One at a time per data folder, however many project folders have the plugin open.
  private alone<A>(work: () => Promise<A>): Promise<A> {
    const next = (running.locks.get(this.data) ?? Promise.resolve()).catch(() => {}).then(work);
    running.locks.set(this.data, next);
    return next;
  }

  private async load(): Promise<Saved> {
    const text = await readFile(join(this.data, "sync.json"), "utf8").catch(ifMissing(null));
    try { if (text !== null) return JSON.parse(text); } catch { /* A broken record starts over as a first link, which deletes nothing. */ }
    return { id: randomUUID(), met: [], items: {}, pending: [] };
  }
  private save(saved: Saved) { return writeAtomic(join(this.data, "sync.json"), JSON.stringify(saved), 0o600); }
  /** Backs an item up and rewrites it, unless the user changed it since the round looked. */
  private async replace(saved: Saved, key: string, seen: string | undefined, backup: string, files: Record<string, Buffer>): Promise<boolean> {
    const pending = saved.pending.includes(key);
    if (!pending) saved.pending.push(key);
    await this.save(saved);
    await this.keep(backup, key);
    const now = await this.look(saved, key);
    if (now.found.get(key)?.hash !== seen || now.skipped.has(key)) {
      if (!pending) saved.pending = saved.pending.filter((each) => each !== key);
      return false;
    }
    await this.writeFiles(key, files);
    return true;
  }
  private end(saved: Saved, key: string, item: Item) { saved.items[key] = item; saved.pending = saved.pending.filter((each) => each !== key); }

  /** Notes what the user changed since the last look. */
  private async record(saved: Saved, { found, skipped, hollow: empty, config, gone }: Scan) {
    // A change cut short that left nothing behind is forgotten: the other computer's state says again what belongs
    // here, and forgetting can't delete anything there.
    for (const key of [...saved.pending]) {
      if (found.has(key) || skipped.has(key) || gone) continue;
      delete saved.items[key];
      saved.pending = saved.pending.filter((each) => each !== key);
    }
    // The whole folder went, which is no deletion. Forgotten, all of it comes back, in however many calls: the first
    // one makes the folder again, and what is still to come would look deleted.
    if (gone) for (const [key, old] of Object.entries(saved.items)) if (!old.deleted) delete saved.items[key];
    for (const [key, { hash, mtime, size }] of found) {
      const old = saved.items[key];
      if (saved.pending.includes(key) || (old !== undefined && !old.deleted && (old.seen ?? old.hash) === hash)) continue;
      saved.items[key] = { hash, size, deleted: false, origin: saved.id, time: old === undefined ? Math.min(Math.round(mtime), Date.now()) : after(old.time, Math.round(mtime)) };
    }
    for (const [key, old] of Object.entries(saved.items)) {
      if (old.deleted || found.has(key) || saved.pending.includes(key) || skipped.has(key) || empty.has(key) || (key.startsWith("config/") && config === null)) continue;
      saved.items[key] = { hash: "", size: 0, deleted: true, origin: saved.id, time: after(old.time) };
    }
    await this.save(saved);
  }

  private async scan(): Promise<Scan> {
    const scan = await this.blank();
    const saved = await this.load();
    await this.addFile(scan, "AGENTS.md");
    for (const folder of ["agent", "agents", "command", "commands"]) {
      const walk = async (path: string) => {
        const info = await lstat(join(this.config, path)).catch(ifMissing(null));
        if (info?.isSymbolicLink()) {
          // Everything known inside it is out of reach, not deleted.
          for (const key of [`file/${path}`, ...Object.keys(saved.items).filter((each) => each.startsWith(`file/${path}/`))]) scan.skipped.set(key, "its folder is a link");
          return;
        }
        if (!info?.isDirectory()) return this.addFile(scan, path);
        for (const entry of await readdir(join(this.config, path))) await walk(`${path}/${entry}`);
      };
      await walk(folder);
    }

    const skills = join(this.config, "skills");
    if ((await lstat(skills).catch(ifMissing(null)))?.isSymbolicLink()) for (const key of ["skill/*", ...Object.keys(saved.items).filter((each) => /^(skill|file\/skills)\//.test(each))]) scan.skipped.set(key, "the skills folder is a link");
    else for (const entry of await readdir(skills, { withFileTypes: true }).catch(ifMissing([]))) {
      const key = `skill/${entry.name}`;
      if (entry.isFile()) { await this.addFile(scan, `skills/${entry.name}`); continue; }
      if (!validKey(key)) continue;
      const record = `skills/${entry.name}/${META}`;
      if (entry.isSymbolicLink()) { for (const each of [key, `file/${record}`]) scan.skipped.set(each, "it is a link"); continue; }
      await this.addSkill(scan, entry.name);
      // Without its files it would say the wrong thing about those on the other computer, or take the name there.
      const why = scan.skipped.get(key);
      if (scan.found.has(key)) await this.addFile(scan, record);
      else if (why !== undefined) scan.skipped.set(`file/${record}`, why);
      else scan.hollow.add(`file/${record}`);
    }

    await this.scanConfig(scan, saved);
    return scan;
  }

  private async blank(): Promise<Scan> {
    return { found: new Map(), skipped: new Map(), hollow: new Set(), config: null, gone: (await stat(this.config).catch(ifMissing(null))) === null };
  }

  /** One file or skill, looked at again. */
  private async look(saved: Saved, key: string): Promise<Scan> {
    const scan = await this.blank();
    if (key.startsWith("file/")) await this.addFile(scan, key.slice(5));
    else if ((await lstat(join(this.config, "skills", key.slice(6))).catch(ifMissing(null)))?.isDirectory()) await this.addSkill(scan, key.slice(6));
    return scan;
  }

  private async addFile(scan: Scan, path: string) {
    const key = `file/${path}`;
    if (!validKey(key)) return;
    const info = await lstat(join(this.config, path)).catch(ifMissing(null));
    if (info === null) return;
    if (info.isSymbolicLink()) return void scan.skipped.set(key, "it is a link");
    if (!info.isFile()) return;
    if (info.size > MAX_FILE) return void scan.skipped.set(key, "it is too large");
    const bytes = await readFile(join(this.config, path));
    if (leaks(bytes.toString("utf8"))) return void scan.skipped.set(key, "it holds what looks like a key");
    scan.found.set(key, { hash: hashFiles({ "": bytes }), mtime: info.mtimeMs, size: bytes.length, content: () => bytes.toString("base64") });
  }

  private async addSkill(scan: Scan, folder: string) {
    const key = `skill/${folder}`;
    const skills = join(this.config, "skills");
    const files: Record<string, Buffer> = {};
    let size = 0;
    let mtime = 0;
    const walk = async (path: string): Promise<string | undefined> => {
      mtime = Math.max(mtime, (await lstat(join(skills, folder, path))).mtimeMs);
      for (const inside of await readdir(join(skills, folder, path), { withFileTypes: true })) {
        const name = path === "" ? inside.name : `${path}/${inside.name}`;
        if (inside.isDirectory() ? PRIVATE_FOLDER.test(inside.name) : isPrivate(name)) continue;
        if (!safePath(name)) return `${name} has a name other systems refuse`;
        if (inside.isSymbolicLink()) return `${name} is a link`;
        if (inside.isDirectory()) { const why = await walk(name); if (why !== undefined) return why; continue; }
        if (!inside.isFile()) continue;
        const info = await lstat(join(skills, folder, name));
        size += info.size;
        mtime = Math.max(mtime, info.mtimeMs);
        if (info.size > MAX_FILE || size > MAX_ITEM || Object.keys(files).length >= MAX_ENTRIES) return "it is too large";
        files[name] = await readFile(join(skills, folder, name));
        if (leaks(files[name].toString("utf8"))) return `${name} holds what looks like a key`;
      }
    };
    const why = await walk("");
    if (why !== undefined) scan.skipped.set(key, why);
    else if (Object.keys(files).length > 0) scan.found.set(key, { hash: hashFiles(files), mtime, size, content: () => Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, bytes.toString("base64")])) });
  }

  private async scanConfig(scan: Scan, saved: Saved) {
    const files: ConfigFile[] = [];
    try {
      for (const name of ["opencode.json", "opencode.jsonc"]) {
        const path = join(this.config, name);
        const info = await lstat(path).catch(ifMissing(null));
        if (info === null) continue;
        if (info.isSymbolicLink()) throw new Error("it is a link");
        if (info.size > MAX_FILE) throw new Error("it is too large");
        const text = await readFile(path, "utf8");
        const values = parseJsonc(text);
        files.push({ path, text, original: text, values });
        for (const [key, value] of Object.entries(values)) {
          if (!validKey(`config/${key}`)) continue;
          // OpenCode reads the .jsonc last, so its value is the one that counts.
          for (const set of [scan.found, scan.skipped, scan.hollow]) set.delete(`config/${key}`);
          const { value: shared, held } = share(key, value);
          const before = saved.items[`config/${key}`];
          if (shared === HIDDEN) scan.skipped.set(`config/${key}`, OWN.has(key) ? "each computer has its own" : "it holds what looks like a key");
          // Only this computer's own entries are left, so there is nothing to share.
          else if (held.length > 0 && hollow(shared) && (before === undefined ? held.every((each) => each.whole) : before.deleted)) scan.hollow.add(`config/${key}`);
          else scan.found.set(`config/${key}`, { hash: hashValue(shared), mtime: info.mtimeMs, size: JSON.stringify(shared).length, left: held.filter((each) => !(isPlugins(each.path.slice(0, 1)) && each.whole && isLocalPlugin(each.value)) && !each.path.some((name) => looksSecret(name) || leaks(name))).map(({ path: at, whole }) => ({ path: at, whole })), content: () => shared });
        }
      }
    } catch (error) {
      for (const key of [...scan.found.keys()].filter((each) => each.startsWith("config/"))) scan.found.delete(key);
      scan.skipped.set("config", error instanceof SyntaxError ? "the config file has a syntax error" : error instanceof Error ? error.message : String(error));
      return;
    }
    // With no config file at all, nothing counts as removed. With no folder either, all of it comes back.
    if (!scan.gone && files.length === 0 && Object.entries(saved.items).some(([key, item]) => key.startsWith("config/") && !item.deleted)) { scan.skipped.set("config", "the config file is gone"); return; }
    scan.config = files;
  }

  /** Changes one key in the texts to be written, and says what this computer then shares of it. */
  private editConfig(files: ConfigFile[], key: string, shared: Json | undefined, left: Left[]): string {
    if (files.length === 0) files.push({ path: join(this.config, "opencode.jsonc"), text: "{}\n", original: "", values: {} });
    const file = files.findLast((each) => Object.hasOwn(each.values, key)) ?? files.at(-1)!;
    const held = Object.hasOwn(file.values, key) ? share(key, file.values[key]).held : [];
    // What the other computer keeps back isn't gone there, so this computer's own stays as well.
    const theirs = left.map((each) => ({ ...each, value: find(file.values, each.path) })).filter(({ path, value }) => value !== undefined && !held.some((each) => isDeepStrictEqual(each.path, path)));
    const whole = held.filter((each) => each.whole);
    const only = (own: Held[]) => (own.length > 0 ? restore(isPlugins([key]) ? [] : {}, own) : undefined);
    const value = shared !== undefined ? restore(shared, [...held, ...theirs]) : only(whole);
    file.text = editJsonc(file.text, key, value);
    // Gone from the file that counts, the other one's would count. What it alone has of this computer stays.
    if (shared === undefined) for (const each of files) if (each !== file && Object.hasOwn(each.values, key)) each.text = editJsonc(each.text, key, only(share(key, each.values[key]).held.filter((one) => one.whole)));
    return hashValue(share(key, value ?? null).value);
  }

  /** False, with nothing written, when a file is no longer what was read. */
  private async writeConfig(files: ConfigFile[], backup: string): Promise<boolean> {
    for (const file of files) if ((await readFile(file.path, "utf8").catch(ifMissing(""))) !== file.original) return false;
    for (const file of files) {
      if (file.original !== "") { await mkdir(backup, { recursive: true }); await copyFile(file.path, join(backup, basename(file.path))); }
      await writeAtomic(file.path, file.text);
    }
    return true;
  }

  private place(key: string): string { return key.startsWith("skill/") ? `skills/${key.slice(6)}` : key.slice(5); }

  private async keep(backup: string, key: string) {
    const place = this.place(key);
    for (const path of await this.files(place)) {
      await mkdir(dirname(join(backup, path)), { recursive: true });
      await copyFile(join(this.config, path), join(backup, path));
    }
  }

  /** Every file at a place, private ones too. */
  private async files(place: string): Promise<string[]> {
    const info = await lstat(join(this.config, place)).catch(ifMissing(null));
    if (info?.isFile()) return [place];
    if (!info?.isDirectory()) return [];
    return (await Promise.all((await readdir(join(this.config, place))).filter((name) => !PRIVATE_FOLDER.test(name)).map((name) => this.files(`${place}/${name}`)))).flat();
  }

  /** Makes an item hold exactly these files, apart from the private ones, which are this computer's own. */
  private async writeFiles(key: string, files: Record<string, Buffer>) {
    const place = this.place(key);
    const at = (name: string) => (name === "" ? place : `${place}/${name}`);
    const wanted = new Set(Object.keys(files).map(at));
    for (const path of wanted) await guard(this.config, path);
    await guard(this.config, place);
    for (const path of await this.files(place)) {
      if (wanted.has(path) || isPrivate(path.slice(place.length + 1) || path)) continue;
      await rm(join(this.config, path));
      // The record can be the last thing in its skill's folder, and a folder left there would keep the name taken.
      if (RECORD.test(path)) await rmdir(join(this.config, dirname(path))).catch(() => {});
      for (let folder = dirname(path); key.startsWith("skill/") && folder.length >= place.length; folder = dirname(folder)) if (!(await rmdir(join(this.config, folder)).then(() => true, () => false))) break;
    }
    for (const [name, bytes] of Object.entries(files)) await writeAtomic(join(this.config, at(name)), bytes);
  }
}

// ---- Between computers -----------------------------------------------------

function checked(input: Json): State {
  if (!plain(input) || typeof input.id !== "string" || input.id === "" || !plain(input.items) || !Array.isArray(input.met)) throw new Error("That computer's OPopencode sent something this one doesn't understand");
  const items: Record<string, Item> = {};
  for (const [key, item] of Object.entries(input.items)) {
    if (!validKey(key) || !plain(item) || typeof item.hash !== "string" || typeof item.origin !== "string" || typeof item.deleted !== "boolean") continue;
    // A later change must still be able to go past this one.
    if (!Number.isSafeInteger(item.time) || item.time < 0 || item.time > 8.64e15) continue;
    items[key] = { hash: item.hash, origin: item.origin, deleted: item.deleted, time: item.time, size: Number(item.size) || 0, ...(Array.isArray(item.left) ? { left: item.left.filter((each: Json) => plain(each) && Array.isArray(each.path) && !each.path.includes("__proto__")).map((each: Json) => ({ path: each.path.map(String), whole: each.whole === true })) } : {}) };
  }
  return { id: input.id, met: input.met.map(String), items, skipped: Array.isArray(input.skipped) ? input.skipped.filter(plain).map(({ key, why }: Json) => ({ key: String(key), why: String(why) })) : [] };
}

/** The items whose content `here` needs from `there`. */
function wanted(there: Record<string, Item>, here: Record<string, Item>, first: boolean): string[] {
  return Object.entries(there).filter(([key, item]) => {
    const mine = here[key];
    if (item.deleted || (mine !== undefined && !mine.deleted && mine.hash === item.hash)) return false;
    return newer(item, mine) || (first && key.startsWith("config/") && !mine!.deleted);
  }).map(([key]) => key);
}

function batches(keys: string[], items: Record<string, Item>): string[][] {
  const all: string[][] = [];
  let size = Infinity;
  for (const key of keys) {
    if (size + items[key]!.size > MAX_ITEM) { all.push([]); size = 0; }
    all.at(-1)!.push(key);
    size += items[key]!.size;
  }
  return all;
}

function decode(key: string, content: Content): Record<string, Buffer> {
  const entries: [string, Json][] = key.startsWith("skill/") ? (plain(content) ? Object.entries(content) : []) : [["", content]];
  if (entries.length === 0 || entries.length > MAX_ENTRIES) throw new Error("it is empty or too large");
  let size = 0;
  return Object.fromEntries(entries.map(([name, text]) => {
    if (typeof text !== "string") throw new Error("it isn't readable");
    if (key.startsWith("skill/") && (!safePath(name) || isPrivate(name))) throw new Error(`${name} isn't a path a skill may write`);
    const bytes = Buffer.from(text, "base64");
    size += bytes.length;
    if (bytes.length > MAX_FILE || size > MAX_ITEM) throw new Error("it is too large");
    return [name, bytes];
  }));
}
