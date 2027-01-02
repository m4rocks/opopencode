import { createHash, randomUUID } from "node:crypto";
import { constants, copyFile, lstat, mkdir, readdir, readFile, rm, rmdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import { type Computer, configFolder, plugin } from "./computers.ts";
import { core } from "./core.ts";
import type { Core } from "./core-types.ts";
import { ifMissing, inLine, plain, said, writeAtomic } from "./shared.ts";
import { configuring, isSafeRelPath, matchesInstalled } from "./skills.ts";

type Json = any;
/** What a computer has: `skill/<name>`, `file/<path in the config folder>` and `config/<top-level key>`. */
export type State = Core["sync.checked"]["out"];
export type Item = State["items"][string];
export type Skipped = State["skipped"][number];
type Shared = Core["secrets.share"]["out"];
type Left = Shared["left"][number];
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

// ---- What the core decides ---------------------------------------------------

const newer = (item: Item, than: Item | undefined): boolean => core("sync.newer", { item, than: than ?? null });
const after = (before: number, time = 0): number => core("sync.after", { before, time, now: Date.now() });
/** Settings about the computer itself. */
const OWN = new Set(["shell"]);
const isPlugins = (key: string) => key === "plugins" || key === "plugin";

/** Splits a config value into what other computers may have and what stays here. */
export const share = (key: string, value: Json): Shared => core("secrets.share", { key, value });

export function parseJsonc(text: string): Record<string, Json> {
  const value = JSON.parse(core("jsonc.clean", text));
  if (!plain(value)) throw new Error("The config is not an object");
  return value;
}
/** Sets or removes one top-level key. Comments outside that key's value stay. */
export const editJsonc = (text: string, key: string, value: Json | undefined): string => core("jsonc.edit", { text, key, gone: value === undefined, value: value ?? null });

// ---- Files -----------------------------------------------------------------

const digest = (...parts: (string | Buffer)[]) => { const hash = createHash("sha256"); for (const part of parts) hash.update(part).update("\0"); return hash.digest("hex"); };
const sorted = (value: Json): Json => (Array.isArray(value) ? value.map(sorted) : plain(value) ? Object.fromEntries(Object.keys(value).sort().map((name) => [name, sorted(value[name])])) : value);
const hashValue = (value: Json) => digest(JSON.stringify(sorted(value)));
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const hashFiles = (files: Record<string, Buffer>) => digest(...Object.keys(files).sort(byName).flatMap((name) => [name, digest(files[name]!)]));
const PRIVATE_FOLDER = /^(\.git|node_modules|__pycache__|\.venv)$/i;
/** Where a skill is from, which its updates need. */
const isRecord = (path: string): boolean => core("names.record", path);
const isPrivate = (path: string): boolean => core("names.private", path);

export const validKey = (key: string): boolean => core("names.key", key);

/** Refuses a path that a link could lead out of `root`. */
async function guard(root: string, path: string) {
  let at = root;
  for (const name of path.split("/")) {
    at = join(at, name);
    if ((await lstat(at).catch(ifMissing(null)))?.isSymbolicLink()) throw new Error(`${path} goes through a link`);
  }
}

// ---- Sync ------------------------------------------------------------------

interface Found { hash: string; mtime: number; size: number; left?: Left[]; content: () => Content }
interface Scan { found: Map<string, Found>; /** Present here but not shared, so neither missing nor replaceable. */ skipped: Map<string, string>; /** Present here with nothing to share. */ hollow: Set<string>; config: ConfigFile[] | null; gone: boolean }
interface ConfigFile { path: string; text: string; original: string; values: Record<string, Json> }
/** `seen` is the hash of what is here, when it isn't the item's own because a side keeps a field back. */
interface Saved { id: string; met: string[]; items: Record<string, Item>; /** Items being written; cut short, they aren't the user's edits. */ pending: string[] }

const running: { timer?: NodeJS.Timeout; owners: Set<() => Promise<void>>; syncs: Map<string, Promise<Report>>; last: Map<string, Json>; /** One line per data folder. */ locks: Map<string, Promise<unknown>> } =
  ((globalThis as Json).__opopencode_sync ??= { owners: new Set(), syncs: new Map(), last: new Map(), locks: new Map() });
const hashesOf = (state: { items: Record<string, Item> }, keys: string[]) => Object.fromEntries(keys.flatMap((key) => (state.items[key] === undefined ? [] : [[key, state.items[key].hash]])));

/** Whether a skill's record is about the files in `folder`. */
async function describes(folder: string, record: Buffer | undefined): Promise<boolean> {
  try { const { files } = JSON.parse(String(record)); return plain(files) && matchesInstalled(folder, files); } catch { return false; }
}

export class Sync {
  private readonly config: string;
  private readonly data: string;
  private readonly ask: Ask;
  /** What the record's file holds, to leave it alone when nothing changed. */
  private stored: string | null = null;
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

  /** `asked`: the hashes the state gave for them, which another look may have replaced since. 0.1.3 doesn't send them. */
  content(keys: string[], asked?: Record<string, string>): Promise<Record<string, Content>> {
    return this.alone(async () => {
      const { items } = await this.load();
      const { found } = await this.scan();
      // Changed since the state was asked for, it isn't what that state says. The next round has the new one.
      const same = (key: string) => found.get(key)?.hash === (items[key]?.seen ?? items[key]?.hash) && (asked === undefined || asked[key] === items[key]?.hash);
      return Object.fromEntries(keys.flatMap((key) => (found.has(key) && same(key) ? [[key, found.get(key)!.content()]] : [])));
    });
  }

  /** Takes what is newer in another computer's state. Safe to repeat. `more` says that state isn't all of it yet. */
  apply(input: Json, contents: Record<string, Content> = {}, more = false): Promise<Applied> {
    return this.alone(async () => {
      const theirs = core("sync.checked", input ?? null);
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
      const edits = new Map<string, Item>();

      // A record says what its skill is, so the skill goes first.
      for (const [key, { left, ...item }] of Object.entries(theirs.items).sort(([a], [b]) => Number(isRecord(a.slice(5))) - Number(isRecord(b.slice(5))))) {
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
            if (arrived.hidden || arrived.held.length > 0) { skip("what arrived holds a secret or a local path"); continue; }
            const local = here?.content();
            const value = !joins ? content : core("secrets.merge", { ...(newer(item, mine) ? { older: local, recent: content } : { older: content, recent: local }), plugins: isPlugins(name) });
            const seen = this.editConfig(scan.config!, name, value, left ?? []);
            // Only entries the sender lacks make this a new value to send back; fields kept here alone don't.
            if (joins && seen !== item.hash && (hashValue(value) !== item.hash || !newer(item, mine))) edits.set(key, { ...item, hash: seen, time: after(Math.max(item.time, mine!.time)), origin: saved.id });
            else edits.set(key, { ...(newer(item, mine) ? item : mine!), ...(seen === item.hash ? {} : { seen }) });
            continue;
          }
          const files = decode(key, content);
          if (hashFiles(files) !== item.hash) { skip("it changed on the way"); continue; }
          // That of another skill by the same name, or of none here, would name the wrong source or keep the name taken.
          if (isRecord(name) && !(await describes(join(this.config, dirname(name)), files[""]))) continue;
          if (await this.replace(saved, key, here?.hash, backup, files)) { this.end(saved, key, item); report.changed.push(key); }
          else skip("it changed during the sync");
        } catch (error) {
          partial ||= isConfig;
          skip(said(error));
        }
      }

      const written = await configuring(() => this.writeConfig((scan.config ?? []).filter((file) => file.text !== file.original), backup));
      // OpenCode or the user wrote it meanwhile; the next round starts from that.
      if (!written) report.skipped.push({ key: "config", why: "the config changed during the sync" });
      else for (const [key, item] of edits) {
        saved.items[key] = item;
        report[item.deleted ? "deleted" : "changed"].push(key);
      }
      if (first && written && !partial) saved.met.push(theirs.id);
      await this.save(saved);

      const config = Object.assign({}, ...(scan.config ?? []).map((file) => parseJsonc(file.text)));
      const left = Object.values(theirs.items).flatMap((item) => (item.deleted ? [] : (item.left ?? [])));
      report.missing = left.length === 0 ? [] : core("secrets.lacks", { config, left });
      return report;
    });
  }

  /** Brings this computer and a linked one to the same state, both ways, so one link is enough. */
  run(computer: Computer): Promise<Report> {
    const busy = running.syncs.get(computer.url);
    if (busy !== undefined) return busy;
    const run = this.both(computer).then(
      (report) => { running.last.set(computer.name, { at: Date.now(), ...report }); return report; },
      (error) => { running.last.set(computer.name, { at: Date.now(), error: said(error) }); throw error; },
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
    const theirs = core("sync.checked", (await this.ask(computer, "sync.state")) ?? null);
    const mine = await this.state();
    const before = this.stored;
    const contents: Record<string, Content> = {};
    for (const keys of core("sync.wanted", { mine, theirs })) Object.assign(contents, await this.ask(computer, "sync.content", { keys, hashes: hashesOf(theirs, keys) }, 60_000));
    const received = await this.apply(theirs, contents);

    // Most rounds change nothing here, and then there is nothing new to read.
    const now = this.stored === before && received.changed.length + received.deleted.length + received.kept.length + received.skipped.length === 0 && mine.met.includes(theirs.id) ? mine : await this.state();
    const calls = core("sync.handover", { mine: now, theirs });
    // This computer's own config being unreadable also leaves the link unfinished.
    const unread = now.skipped.filter((each) => each.key === "config");
    const answers: Applied[] = [];
    for (const [at, { keys, full }] of calls.entries()) {
      const state = { ...now, skipped: unread, items: Object.fromEntries(keys.map((key) => [key, now.items[key]])) };
      answers.push(await this.ask(computer, "sync.receive", { state, contents: full ? await this.content(keys, hashesOf(now, keys)) : {}, more: at < calls.length - 1 }, 60_000));
    }
    const sent = answers.reduce((all, each) => ({ changed: [...all.changed, ...each.changed], deleted: [...all.deleted, ...each.deleted], kept: [...all.kept, ...each.kept], skipped: [...all.skipped, ...each.skipped], missing: [...new Set([...all.missing, ...each.missing])] }), NONE);
    // One line per thing, whichever side it stayed on.
    const stayed = new Map<string, Skipped>();
    const note = (list: Skipped[], where: string) => { for (const { key, why } of list) if (!stayed.has(key) && !(isRecord(key.slice(5)) && stayed.has(`skill/${key.split("/")[2]}`))) stayed.set(key, { key, why: where === "" ? why : `${why} (${where})` }); };
    note(now.skipped, "");
    note(theirs.skipped, `on ${computer.name}`);
    note(received.skipped, "");
    note(sent.skipped, `on ${computer.name}`);
    return { received, sent, skipped: [...stayed.values()] };
  }

  // One at a time per data folder, however many project folders have the plugin open.
  private alone<A>(work: () => Promise<A>): Promise<A> {
    return inLine(() => running.locks.get(this.data), (next) => void running.locks.set(this.data, next))(work);
  }

  private async load(): Promise<Saved> {
    const path = join(this.data, "sync.json");
    const blank: Saved = { id: randomUUID(), met: [], items: {}, pending: [] };
    const read = () => readFile(path, "utf8").catch(ifMissing(null));
    let text = await read();
    if (text === null) {
      // Another OpenCode on this computer may be making one as well, and there can only be one id.
      await writeAtomic(path, JSON.stringify(blank), { mode: 0o600, fresh: true }).catch((error) => { if (error.code !== "EEXIST") throw error; });
      text = await read();
    }
    this.stored = text;
    try { if (text !== null) return JSON.parse(text); } catch { /* A broken record starts over as a first link, which deletes nothing. */ }
    return blank;
  }
  private async save(saved: Saved) {
    const text = JSON.stringify(saved);
    if (text === this.stored) return;
    await writeAtomic(join(this.data, "sync.json"), text, { mode: 0o600 });
    this.stored = text;
  }
  /** Backs an item up and rewrites it, unless the user changed it since the round looked. */
  private async replace(saved: Saved, key: string, seen: string | undefined, backup: string, files: Record<string, Buffer>): Promise<boolean> {
    const kept = await this.keep(backup, key);
    const pending = saved.pending.includes(key);
    if (!pending) saved.pending.push(key);
    await this.save(saved);
    const now = await this.look(saved, key);
    if (now.found.get(key)?.hash !== seen || now.skipped.has(key)) {
      if (!pending) saved.pending = saved.pending.filter((each) => each !== key);
      return false;
    }
    const written = await this.writeFiles(key, files, seen === undefined, kept, backup);
    if (!written && !pending) saved.pending = saved.pending.filter((each) => each !== key);
    return written;
  }
  private end(saved: Saved, key: string, item: Item) { saved.items[key] = item; saved.pending = saved.pending.filter((each) => each !== key); }

  /** Notes what the user changed since the last look. */
  private async record(saved: Saved, { found, skipped, hollow, config, gone }: Scan) {
    const here = Object.fromEntries([...found].map(([key, { hash, mtime, size }]) => [key, { hash, mtime, size }]));
    Object.assign(saved, core("sync.record", { id: saved.id, items: saved.items, pending: saved.pending, found: here, skipped: [...skipped.keys()], outOfReach: [...hollow], unreadConfig: config === null, gone, now: Date.now() }));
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
    if (core("secrets.leaks", bytes.toString("utf8"))) return void scan.skipped.set(key, "it holds what looks like a key");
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
        if (!isSafeRelPath(name)) return `${name} has a name other systems refuse`;
        if (inside.isSymbolicLink()) return `${name} is a link`;
        if (inside.isDirectory()) { const why = await walk(name); if (why !== undefined) return why; continue; }
        if (!inside.isFile()) continue;
        const info = await lstat(join(skills, folder, name));
        size += info.size;
        mtime = Math.max(mtime, info.mtimeMs);
        if (info.size > MAX_FILE || size > MAX_ITEM || Object.keys(files).length >= MAX_ENTRIES) return "it is too large";
        files[name] = await readFile(join(skills, folder, name));
        if (core("secrets.leaks", files[name].toString("utf8"))) return `${name} holds what looks like a key`;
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
          const { hidden, value: shared, held, left, hollow } = share(key, value);
          const before = saved.items[`config/${key}`];
          if (hidden) scan.skipped.set(`config/${key}`, OWN.has(key) ? "each computer has its own" : "it holds what looks like a key");
          // Only this computer's own entries are left, so there is nothing to share.
          else if (held.length > 0 && hollow && (before === undefined ? held.every((each) => each.whole) : before.deleted)) scan.hollow.add(`config/${key}`);
          else scan.found.set(`config/${key}`, { hash: hashValue(shared), mtime: info.mtimeMs, size: JSON.stringify(shared).length, left, content: () => shared });
        }
      }
    } catch (error) {
      for (const key of [...scan.found.keys()].filter((each) => each.startsWith("config/"))) scan.found.delete(key);
      scan.skipped.set("config", error instanceof SyntaxError ? "the config file has a syntax error" : said(error));
      return;
    }
    // With no config file at all, nothing counts as removed. With no folder either, all of it comes back.
    if (!scan.gone && files.length === 0 && Object.entries(saved.items).some(([key, item]) => key.startsWith("config/") && !item.deleted)) { scan.skipped.set("config", "the config file is gone"); return; }
    scan.config = files;
  }

  /** Changes one key in the texts to be written, and says what this computer then shares of it. */
  private editConfig(files: ConfigFile[], key: string, shared: Json | undefined, left: Left[]): string {
    if (files.length === 0) files.push({ path: join(this.config, "opencode.jsonc"), text: "{}\n", original: "", values: {} });
    const { texts, shared: now } = core("secrets.takeIn", { files: files.map(({ text, values }) => ({ text, values })), key, gone: shared === undefined, value: shared ?? null, left });
    for (const [at, file] of files.entries()) file.text = texts[at];
    return hashValue(now.value);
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

  /** Copies an item to the backups, and says which files that were. */
  private async keep(backup: string, key: string): Promise<Set<string>> {
    const paths = await this.files(this.place(key));
    for (const path of paths) {
      await mkdir(dirname(join(backup, path)), { recursive: true });
      await copyFile(join(this.config, path), join(backup, path));
    }
    return new Set(paths);
  }

  /** Every file at a place, private ones too. */
  private async files(place: string): Promise<string[]> {
    const info = await lstat(join(this.config, place)).catch(ifMissing(null));
    if (info?.isFile()) return [place];
    if (!info?.isDirectory()) return [];
    return (await Promise.all((await readdir(join(this.config, place))).filter((name) => !PRIVATE_FOLDER.test(name)).map((name) => this.files(`${place}/${name}`)))).flat();
  }

  /**
   * Makes an item hold exactly these files, apart from the private ones, which are this computer's own. `fresh`: there
   * was none. `kept`: the files that are in `backup`, and only those are replaced. False, with everything as it was,
   * when the user made one of the others meanwhile.
   */
  private async writeFiles(key: string, files: Record<string, Buffer>, fresh: boolean, kept: Set<string>, backup: string): Promise<boolean> {
    const place = this.place(key);
    const at = (name: string) => (name === "" ? place : `${place}/${name}`);
    const wanted = new Set(Object.keys(files).map(at));
    for (const path of wanted) await guard(this.config, path);
    await guard(this.config, place);
    const all = await this.files(place);
    if (all.some((path) => wanted.has(path) && !kept.has(path))) return false;
    const there = all.filter((path) => !isPrivate(path.slice(place.length + 1) || path));
    // A skill's record can be left without its skill. Anything else is the user's, made since or under a folder by this name.
    if (fresh && there.some((path) => !isRecord(path))) return false;
    const gone: string[] = [];
    for (const path of there) {
      // One without a backup came since, and stays.
      if (wanted.has(path) || !kept.has(path)) continue;
      await rm(join(this.config, path));
      gone.push(path);
      // The record can be the last thing in its skill's folder, and a folder left there would keep the name taken.
      if (isRecord(path)) await rmdir(join(this.config, dirname(path))).catch(() => {});
      for (let folder = dirname(path); key.startsWith("skill/") && folder.length >= place.length; folder = dirname(folder)) if (!(await rmdir(join(this.config, folder)).then(() => true, () => false))) break;
    }
    const made: [string, Buffer][] = [];
    // The new ones first: until one is replaced, all of it can be taken back.
    for (const [name, bytes] of Object.entries(files).sort(([one], [other]) => Number(kept.has(at(one))) - Number(kept.has(at(other))))) {
      const path = join(this.config, at(name)), added = !kept.has(at(name));
      try { await writeAtomic(path, bytes, { fresh: added }); made.push([path, bytes]); } catch (error) {
        if (!added || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        for (const [mine, was] of made) {
          if (!(await readFile(mine).catch(() => null))?.equals(was)) continue;
          await rm(mine, { force: true });
          for (let folder = dirname(mine); folder.length >= join(this.config, place).length; folder = dirname(folder)) if (!(await rmdir(folder).then(() => true, () => false))) break;
        }
        for (const path of gone) {
          await mkdir(dirname(join(this.config, path)), { recursive: true });
          await copyFile(join(backup, path), join(this.config, path), constants.COPYFILE_EXCL).catch((problem) => { if (problem.code !== "EEXIST") throw problem; });
        }
        return false;
      }
    }
    return true;
  }
}

// ---- Between computers -----------------------------------------------------

function decode(key: string, content: Content): Record<string, Buffer> {
  const entries: [string, Json][] = key.startsWith("skill/") ? (plain(content) ? Object.entries(content) : []) : [["", content]];
  if (entries.length === 0 || entries.length > MAX_ENTRIES) throw new Error("it is empty or too large");
  let size = 0;
  return Object.fromEntries(entries.map(([name, text]) => {
    if (typeof text !== "string") throw new Error("it isn't readable");
    if (key.startsWith("skill/") && (!isSafeRelPath(name) || isPrivate(name))) throw new Error(`${name} isn't a path a skill may write`);
    const bytes = Buffer.from(text, "base64");
    size += bytes.length;
    if (bytes.length > MAX_FILE || size > MAX_ITEM) throw new Error("it is too large");
    return [name, bytes];
  }));
}
