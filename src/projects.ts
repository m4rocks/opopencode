import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

import { queue, said } from "./shared.ts";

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
const AUTO = "projects.autoHidden";
/** In the place of the time it was hidden at: the user wants to see it though its folder is gone. */
const SHOWN = -1;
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
      const message = said(error);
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
const isInternal = (id: string) => id === "global" || id.startsWith("scratch-");
const isDir = async (path: string): Promise<boolean> => { try { return (await stat(path)).isDirectory(); } catch { return false; } };

/** One change at a time, however many project folders have the plugin open. */
const alone = queue("projects");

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

  private async apiProjects(): Promise<Json[]> {
    const found = await this.own("GET", "/api/project?archived=true");
    const list: Json[] = Array.isArray(found) ? found : Array.isArray(found?.data) ? found.data : [];
    return list.filter((project) => project && typeof project.id === "string" && !isInternal(project.id));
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

  /** The database's rows and OpenCode's list, refusing to go on when they disagree. */
  private async verified(): Promise<{ api: Json[]; rows: Json[] }> {
    const [api, rows] = await Promise.all([this.apiProjects(), this.rows()]);
    const known = new Set(rows.map((row) => String(row.id)));
    const missing = api.filter((project) => !known.has(String(project.id)));
    if (missing.length > 0) throw new Error(`OpenCode's project list doesn't match its database at ${this.dbPath()}. Not changing anything`);
    const listed = new Set(api.map((project) => String(project.id)));
    return { api, rows: rows.filter((row) => listed.has(String(row.id))) };
  }

  async list(): Promise<ProjectInfo[]> {
    const { rows } = await this.verified();
    return Promise.all(rows.map(async (row) => ({
      id: String(row.id),
      path: String(row.worktree),
      name: row.name ? String(row.name) : "",
      archived: row.time_archived !== null && row.time_archived !== undefined,
      sessions: Number(row.sessions ?? 0),
      active: Number(row.active ?? 0),
      automations: Number(row.automations ?? 0),
      missing: !(await isDir(String(row.worktree))),
      lastUsed: Number(row.time_active ?? 0),
    })));
  }

  private notify(id: string): Promise<void> {
    // A PATCH with no changes still publishes the row to other clients, so their lists update.
    return this.own("PATCH", `/api/project/${encodeURIComponent(id)}`, {}).then(() => {}, () => {});
  }

  archive(id: string, archived: boolean): Promise<{ id: string; archived: boolean }> {
    return alone(async () => {
      if (typeof id !== "string" || id === "") throw new Error("Give the project's id, as projects.list returns it");
      const { rows } = await this.verified();
      if (!rows.some((project) => String(project.id) === id)) throw new Error("That project no longer exists");
      const now = archived ? Date.now() : null;
      // One whose folder is gone would be hidden again right away.
      const noted: Json = (await this.store?.get(AUTO)) ?? {};
      const { [id]: _, ...rest } = noted;
      const shown = !archived && !(await isDir(String(rows.find((project) => String(project.id) === id)!.worktree)));
      await this.store?.set(AUTO, shown ? { ...rest, [id]: SHOWN } : rest);
      await withDatabase(this.dbPath(), (database) => {
        const found = get(database, "select id from project where id = ?", id);
        if (!found) throw new Error("That project isn't in OpenCode's database");
        run(database, "update project set time_archived = ? where id = ?", now, id);
      }).catch(async (error) => { await this.store?.set(AUTO, noted); throw error; });
      await this.notify(id);
      return { id, archived };
    });
  }

  remove(id: string, options: { onlyEmpty?: boolean } = {}): Promise<{ id: string; name: string; sessions: number }> {
    return alone(async () => {
      if (typeof id !== "string" || id === "") throw new Error("Give the project's id, as projects.list returns it");
      const { rows } = await this.verified();
      const project = rows.find((row) => String(row.id) === id);
      if (!project) throw new Error("That project no longer exists");
      const name = label(project);
      const sessions = await this.sessionIDs(id);
      const automations = await this.automationCount(id);
      if (options.onlyEmpty === true && (sessions.all.length > 0 || automations > 0)) {
        throw new Error(`“${name}” now has ${sessions.all.length} session${sessions.all.length === 1 ? "" : "s"}${automations > 0 ? ` and ${automations} automation${automations === 1 ? "" : "s"}` : ""}. It wasn't deleted`);
      }
      if (automations > 0) throw new Error(`“${name}” still has ${automations} automation${automations === 1 ? "" : "s"}. Remove them first`);
      if (sessions.all.length > 0) {
        const busyBefore = (await this.own("GET", "/api/session/active")).data ?? {};
        if (sessions.all.some((sessionID) => sessionID in busyBefore)) throw new Error(`A session in “${name}” is still working. Stop it first`);
        let done = 0;
        for (const sessionID of sessions.roots) {
          const busy = (await this.own("GET", "/api/session/active")).data ?? {};
          if (sessions.all.some((each) => each in busy)) throw new Error(`A session in “${name}” started working. Deleted ${done} of ${sessions.roots.length} sessions; run Delete again when it stops`);
          try {
            await this.own("DELETE", `/api/session/${encodeURIComponent(sessionID)}`);
            done++;
          } catch (error) {
            const message = said(error);
            if (/answered 404\b/.test(message)) { done++; continue; }
            throw new Error(`Deleted ${done} of ${sessions.roots.length} sessions before failing: ${message}. Run Delete again to finish`);
          }
        }
      }
      await withDatabase(this.dbPath(), (database) => {
        database.exec("PRAGMA foreign_keys = ON");
        database.exec("BEGIN IMMEDIATE");
        try {
          const current = get(database, "select id, name, worktree from project where id = ?", id);
          if (!current) throw new Error("That project no longer exists");
          const left = all(database, "select id from session_v2 where project_id = ? limit 1", id);
          if (left.length > 0) throw new Error(`A new session appeared in “${label(current)}” while it was being deleted. Try again`);
          const dependent = all(database, "select id from automation where project_id = ? limit 1", id);
          if (dependent.length > 0) throw new Error(`A new automation appeared in “${label(current)}” while it was being deleted. Try again`);
          run(database, "delete from project where id = ?", id);
          database.exec("COMMIT");
        } catch (error) {
          database.exec("ROLLBACK");
          throw error;
        }
      });
      return { id, name, sessions: sessions.all.length };
    });
  }

  /** Hides projects whose folder is gone, and brings them back if the folder returns. Never touches sessions or files. */
  syncMissing(): Promise<{ hidden: string[]; shown: string[] }> {
    if (!this.store) return Promise.resolve({ hidden: [], shown: [] });
    return alone(async () => {
      const enabled = await this.autoHide();
      const { api, rows } = await this.verified();
      const rowById = new Map(rows.map((row) => [String(row.id), row]));
      const stored: Json = (await this.store!.get(AUTO)) ?? {};
      const saved: Record<string, number> = {};
      if (stored && typeof stored === "object") for (const [id, at] of Object.entries(stored)) if (Number.isFinite(Number(at))) saved[id] = Number(at);
      const next: Record<string, number> = {};
      const updates: Array<{ id: string; was: number | null; value: number | null }> = [];
      const hidden: string[] = [];
      const shown: string[] = [];
      for (const [id, at] of Object.entries(saved)) {
        const row = rowById.get(id);
        if (!row) continue;
        const gone = !(await isDir(String(row.worktree)));
        if (at === SHOWN) {
          if (gone && (row.time_archived === null || row.time_archived === undefined)) next[id] = SHOWN;
        } else if (enabled && gone) {
          if (row.time_archived === null || row.time_archived === undefined) {
            const now = Date.now();
            updates.push({ id, was: null, value: now });
            next[id] = now;
            hidden.push(id);
          } else if (Number(row.time_archived) === at) {
            next[id] = at;
          }
        } else if (row.time_archived !== null && row.time_archived !== undefined && Number(row.time_archived) === at) {
          updates.push({ id, was: at, value: null });
          shown.push(id);
        }
      }
      if (enabled) {
        for (const project of api) {
          const id = String(project.id);
          if (next[id]) continue;
          const row = rowById.get(id);
          if (!row || (row.time_archived !== null && row.time_archived !== undefined)) continue;
          if (await isDir(String(row.worktree))) continue;
          const now = Date.now();
          updates.push({ id, was: null, value: now });
          next[id] = now;
          hidden.push(id);
        }
      }
      if (updates.length > 0) {
        // Noted first: one hidden without a note would pass for hidden by the user, and never come back.
        await this.store!.set(AUTO, { ...saved, ...next });
        await withDatabase(this.dbPath(), (database) => {
          database.exec("BEGIN IMMEDIATE");
          try {
            for (const update of updates) run(database, "update project set time_archived = ? where id = ? and time_archived is ?", update.value, update.id, update.was);
            database.exec("COMMIT");
          } catch (error) {
            database.exec("ROLLBACK");
            throw error;
          }
        });
        for (const update of updates) await this.notify(update.id);
      }
      const normalized = Object.fromEntries(Object.entries(next).sort(([a], [b]) => a.localeCompare(b)));
      const was = Object.fromEntries(Object.entries(saved).sort(([a], [b]) => a.localeCompare(b)));
      if (updates.length > 0 || JSON.stringify(normalized) !== JSON.stringify(was)) await this.store!.set(AUTO, normalized);
      return { hidden, shown };
    });
  }

  private async automationCount(id: string): Promise<number> {
    return withDatabase(this.dbPath(), (database) => Number(get(database, "select count(*) as n from automation where project_id = ?", id)?.n ?? 0));
  }

  private async sessionIDs(id: string): Promise<{ all: string[]; roots: string[] }> {
    return withDatabase(this.dbPath(), (database) => {
      const rows = all(database, "select id, parent_id from session_v2 where project_id = ? order by id", id);
      const ids = rows.map((row: Json) => String(row.id));
      const inProject = new Set(ids);
      return { all: ids, roots: rows.filter((row: Json) => !row.parent_id || !inProject.has(String(row.parent_id))).map((row: Json) => String(row.id)) };
    });
  }
}
