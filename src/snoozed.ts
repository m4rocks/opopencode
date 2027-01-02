import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { plain } from "./shared.ts";

type Json = any;
/** The database is a few megabytes. Far beyond that it is something else, and not worth copying. */
const MOST = 256 * 1024 * 1024;

/** OpenCode's own "Auto-accept permissions": the default, and what projects have instead, by server and project. */
export interface SavedAccept { on: boolean; projects: Record<string, boolean> }
/** Null when it can't be told; it is never guessed. */
export async function savedAccept(dir: string): Promise<SavedAccept | null> {
  try {
    const saved = (await stateOf(dir, ["settings.v3"]))?.map((row) => JSON.parse(row.value)?.permissions).find(plain);
    if (typeof saved?.autoApprove !== "boolean") return null;
    const projects: Json = plain(saved.autoApproveProjects) ? saved.autoApproveProjects : {};
    return { on: saved.autoApprove, projects: Object.fromEntries(Object.entries(projects).filter((each): each is [string, boolean] => typeof each[1] === "boolean")) };
  } catch {
    return null;
  }
}

export interface SavedTabs { on: boolean; snoozed: string[]; tabs: string[] }

/**
 * What the desktop app has saved about its tabs. A snoozed tab closes like any other and plugins aren't told why, so
 * the app's own record is the only way to tell them apart. `dir` is the plugin's data folder inside the app's.
 * Answers with nothing when it can't tell: the app isn't on this computer, or its record can't be read or looks
 * different from what is known. Nothing of the app's is ever opened for writing or locked.
 */
export async function savedTabs(dir: string): Promise<SavedTabs | null> {
  const rows = await stateOf(dir, ["tabs", "rune.snoozedTabs", "rune.settings"]);
  try { return rows && parse(rows); } catch { return null; }
}

type Row = { key: string; value: string };
const KEYS = ["settings.v3", "tabs", "rune.snoozedTabs", "rune.settings"];
/** What was last read, and the files as they were just before. */
const last = new Map<string, { stamp: string; rows: Promise<Row[] | null> }>();

/** Rows of the app's own record. Windows ask every few seconds, and it is only read again once it changed. */
async function stateOf(dir: string, keys: string[]): Promise<Row[] | null> {
  if (basename(dirname(dir)) !== "plugin-data") return null;
  const database = join(dir, "..", "..", "opencode.sqlite");
  const stamps = await Promise.all([database, `${database}-wal`].map((path) => stat(path, { bigint: true }).then((at) => `${at.ino} ${at.size} ${at.mtimeNs} ${at.ctimeNs}`, () => "")));
  // Windows writes down late when an open file was changed.
  const stamp = process.platform === "win32" ? "" : stamps.join();
  let known = last.get(database);
  if (known === undefined || stamp === "" || known.stamp !== stamp) last.set(database, known = { stamp, rows: readState(database) });
  const rows = await known.rows;
  // It may only have been in the way of a write.
  if (rows === null && last.get(database) === known) last.delete(database);
  return rows?.filter((row) => keys.includes(row.key)) ?? null;
}

/** Read from a copy. */
async function readState(database: string): Promise<Row[] | null> {
  let folder = "";
  try {
    if ((await stat(database)).size > MOST) return null;
    // The app holds its database locked, so a copy of its bytes is read, and removed right after. Plain reads share
    // the file with the app on Windows too, so its writes go on.
    folder = await mkdtemp(join(tmpdir(), "opopencode-"));
    const copy = join(folder, "app.sqlite");
    await writeFile(copy, await readFile(database), { mode: 0o600 });
    const log = await readFile(`${database}-wal`).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    if (log) await writeFile(`${copy}-wal`, log, { mode: 0o600 });
    return await query(copy, `select key, value from state where key in (${KEYS.map((key) => `'${key}'`).join(", ")})`);
  } catch {
    return null;
  } finally {
    if (folder) await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}

/** Throws, or answers with nothing, at anything unexpected: a guess here could archive a snoozed session. */
function parse(rows: Array<{ key: string; value: string }>): SavedTabs | null {
  const values = (key: string): Json[] => rows.filter((row) => row.key === key).map((row) => JSON.parse(row.value));
  const settings = values("rune.settings");
  const strips = values("tabs");
  const away = values("rune.snoozedTabs").filter((list) => list !== null);
  if (settings.length + strips.length === 0) return null;
  if (!settings.every((each) => plain(each) && [undefined, true, false].includes(each.snoozeTabs))) return null;
  const tabs: Json[] = strips.flat();
  const snoozed: Json[] = away.flat().map((each) => each?.tab);
  const known = (tab: Json) => plain(tab) && typeof tab.type === "string" && (tab.type !== "session" || typeof tab.sessionId === "string");
  if (!tabs.every(known) || !snoozed.every((tab) => known(tab) && typeof tab.sessionId === "string")) return null;
  return {
    on: away.length > 0 || settings.some((each) => each.snoozeTabs === true),
    snoozed: snoozed.map((tab) => tab.sessionId),
    tabs: tabs.filter((tab) => tab.type === "session").map((tab) => tab.sessionId),
  };
}

/** OpenCode's server runs on Bun, and the tests on Node. */
async function query(path: string, sql: string): Promise<Row[]> {
  const bun = "bun" in process.versions;
  const module: Json = await import(bun ? "bun:sqlite" : "node:sqlite");
  const database = bun ? new module.Database(path) : new module.DatabaseSync(path);
  try { return database.prepare(sql).all(); } finally { database.close(); }
}
