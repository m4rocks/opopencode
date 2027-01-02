import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { blood } from "./core.ts";

type Json = any;
/** The database is a few megabytes. Far beyond that it is something else, and not worth copying. */
const MOST = 256 * 1024 * 1024;

/** OpenCode's own "Auto-accept permissions": the default, and what projects have instead, by server and project. */
export interface SavedAccept { on: boolean; projects: Record<string, boolean> }
/** Null when it can't be told; it is never guessed. */
export async function savedAccept(dir: string): Promise<SavedAccept | null> {
  return blood("window.accept", [(await stateOf(dir, ["settings.v3"])) ?? []]);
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
  return rows && blood("window.tabs", [rows]);
}

/** Rows of the app's own record, read from a copy. */
async function stateOf(dir: string, keys: string[]): Promise<Array<{ key: string; value: string }> | null> {
  if (basename(dirname(dir)) !== "plugin-data") return null;
  const database = join(dir, "..", "..", "opencode.sqlite");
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
    return await query(copy, `select key, value from state where key in (${keys.map((key) => `'${key}'`).join(", ")})`);
  } catch {
    return null;
  } finally {
    if (folder) await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}

/** OpenCode's server runs on Bun, and the tests on Node. */
async function query(path: string, sql: string): Promise<Array<{ key: string; value: string }>> {
  const bun = "bun" in process.versions;
  const module: Json = await import(bun ? "bun:sqlite" : "node:sqlite");
  const database = bun ? new module.Database(path) : new module.DatabaseSync(path);
  try { return database.prepare(sql).all(); } finally { database.close(); }
}
