import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

import { flow, type Of } from "./core.ts";

type Json = any;
type Own = (method: string, path: string, body?: Json) => Promise<Json>;
type Store = { get(key: string): Promise<Json>; set(key: string, value: Json): Promise<void> };

export interface ProjectInfo {
  id: string;
  path: string;
  name: string;
  archived: boolean;
  sessions: number;
  active: number;
  automations: number;
  missing: boolean;
  lastUsed: number;
}

const PLAIN_DB = new Set(["latest", "dev", "beta", "next", "prod"]);
const BUSY = /database is locked|database table is locked|SQLITE_BUSY/i;

/** OpenCode's own database, resolved the way OpenCode resolves it. */
export function databasePath(env = process.env, channel = "prod"): string {
  const data = join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode");
  if (env.OPENCODE_DB) {
    if (env.OPENCODE_DB === ":memory:") throw new Error("OpenCode is using an in-memory database, so OPopencode can't manage its projects");
    return resolve(data, env.OPENCODE_DB);
  }
  const plain = PLAIN_DB.has(channel) || env.OPENCODE_DISABLE_CHANNEL_DB === "1" || env.OPENCODE_DISABLE_CHANNEL_DB === "true";
  return join(data, plain ? "opencode.db" : `opencode-${channel.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`);
}

/** OpenCode's server runs on Bun, and the tests on Node. */
async function withDatabase<T>(path: string, work: (database: Json) => T | Promise<T>): Promise<T> {
  if (!existsSync(path)) throw new Error(`OpenCode's database wasn't found at ${path}`);
  const bun = "bun" in process.versions;
  const module: Json = await import(bun ? "bun:sqlite" : "node:sqlite");
  let last: unknown;
  for (let attempt = 0; attempt < 20; attempt++) {
    if (attempt > 0) await new Promise((done) => setTimeout(done, Math.min(250, 30 + attempt * 20)));
    const database = bun ? new module.Database(path) : new module.DatabaseSync(path);
    try {
      // Keep one blocked attempt short so OpenCode's server can still answer events.
      database.exec("PRAGMA busy_timeout = 100");
      return await work(database);
    } catch (error) {
      last = error;
      const message = error instanceof Error ? error.message : String(error);
      if (!BUSY.test(message) || attempt === 19) throw error;
    } finally {
      database.close();
    }
  }
  throw last;
}

const all = (database: Json, sql: string, ...params: Json[]): Json[] => ("query" in database ? database.query(sql) : database.prepare(sql)).all(...params);
const get = (database: Json, sql: string, ...params: Json[]): Json => ("query" in database ? database.query(sql) : database.prepare(sql)).get(...params);
const run = (database: Json, sql: string, ...params: Json[]): void => { ("query" in database ? database.query(sql) : database.prepare(sql)).run(...params); };

const label = (row: Json): string => row.name || basename(row.worktree) || row.worktree;
const isDir = async (path: string): Promise<boolean> => { try { return (await stat(path)).isDirectory(); } catch { return false; } };

/** One change at a time, however many project folders have the plugin open. */
const lock: { last: Promise<unknown> } = ((globalThis as Json).__opopencode_projects ??= { last: Promise.resolve() });
function alone<T>(work: () => Promise<T>): Promise<T> {
  const next = lock.last.catch(() => {}).then(work);
  lock.last = next;
  return next;
}

/**
 * Projects are managed directly in OpenCode's database because version 2.7 has no API to archive or delete them.
 * Writes are guarded by OpenCode's own project list so a different database file is never touched.
 */
export class Projects {
  private readonly own: Own;
  private readonly dbPath: () => string;
  private readonly store?: Store;
  private readonly autoHide: () => Promise<boolean>;

  constructor({ own, dbPath = () => databasePath(), store, autoHide = async () => true }: { own: Own; dbPath?: () => string; store?: Store; autoHide?: () => Promise<boolean> }) {
    this.own = own;
    this.dbPath = dbPath;
    this.store = store;
    this.autoHide = autoHide;
  }

  private async rows(): Promise<Json[]> {
    return withDatabase(this.dbPath(), (database) => all(database, `
      select p.id, p.worktree, p.name, p.time_archived, p.time_active,
        (select count(*) from session_v2 s where s.project_id = p.id) as sessions,
        (select count(*) from session_v2 s where s.project_id = p.id and s.time_busy is not null) as active,
        (select count(*) from automation a where a.project_id = p.id) as automations
      from project p
      order by (p.time_archived is not null), p.time_active desc, p.worktree collate nocase
    `));
  }

  private do(name: Of<"projects">, ...args: Json[]): Promise<Json> {
    const open = <T>(work: (database: Json) => T) => withDatabase(this.dbPath(), work);
    return flow(`projects.${name}`, args, {
      own: (method, path, body) => this.own(method, path, ...(body === undefined ? [] : [body])),
      isDir, autoHide: () => this.autoHide(), "store.get": (key) => this.store!.get(key), "store.set": (key, value) => this.store!.set(key, value),
      "project.label": label, "db.path": () => this.dbPath(), "db.rows": () => this.rows(),
      "db.sessions": (id) => open((database) => all(database, "select id, parent_id from session_v2 where project_id = ? order by id", id)),
      "db.automations": (id) => open((database) => Number(get(database, "select count(*) as n from automation where project_id = ?", id)?.n ?? 0)),
      "db.archive": (updates: Array<{ id: string; value: number | null }>, must: boolean) => open((database) => whole(database, () => {
        for (const { id, value } of updates) {
          if (must && !get(database, "select id from project where id = ?", id)) throw new Error("That project isn't in OpenCode's database");
          run(database, "update project set time_archived = ? where id = ?", value, id);
        }
      })),
      "db.delete": (id) => open((database) => {
        database.exec("PRAGMA foreign_keys = ON");
        whole(database, () => {
          const current = get(database, "select id, name, worktree from project where id = ?", id);
          if (!current) throw new Error("That project no longer exists");
          for (const [table, what] of [["session_v2", "session"], ["automation", "automation"]]) {
            if (all(database, `select id from ${table} where project_id = ? limit 1`, id).length > 0) throw new Error(`A new ${what} appeared in “${label(current)}” while it was being deleted. Try again`);
          }
          run(database, "delete from project where id = ?", id);
        });
      }),
    });
  }

  list(): Promise<ProjectInfo[]> { return this.do("list"); }

  archive(id: string, archived: boolean): Promise<{ id: string; archived: boolean }> { return alone(() => this.do("archive", id ?? null, archived)); }

  remove(id: string, options: { onlyEmpty?: boolean } = {}): Promise<{ id: string; name: string; sessions: number }> { return alone(() => this.do("remove", id ?? null, options.onlyEmpty === true)); }

  /** Hides projects whose folder is gone, and brings them back if the folder returns. Never touches sessions or files. */
  syncMissing(): Promise<{ hidden: string[]; shown: string[] }> {
    return this.store ? alone(() => this.do("sync")) : Promise.resolve({ hidden: [], shown: [] });
  }
}

/** All of it or nothing. */
function whole(database: Json, work: () => void): void {
  database.exec("BEGIN IMMEDIATE");
  try { work(); database.exec("COMMIT"); } catch (error) { database.exec("ROLLBACK"); throw error; }
}
