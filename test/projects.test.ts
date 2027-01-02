import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

import { databasePath, Projects } from "../src/projects.ts";

type Json = any;
const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function fixture(options: { autoHide?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "opopencode-projects-"));
  dirs.push(dir);
  const path = join(dir, "opencode.db");
  const folder = (name: string) => { const at = join(dir, name); mkdirSync(at, { recursive: true }); return at; };
  const app = folder("app");
  const site = folder("site");
  const gone = folder("gone");
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys = ON;
    create table project (id text primary key, worktree text not null, name text, time_created integer not null, time_updated integer not null, time_active integer default 0 not null, time_archived integer);
    create table session_v2 (id text primary key, project_id text not null references project(id) on delete cascade, parent_id text, time_busy integer);
    create table worktree (project_id text not null references project(id) on delete cascade, directory text not null, primary key (project_id, directory));
    create table project_directory (project_id text not null references project(id) on delete cascade, directory text not null, primary key (project_id, directory));
    create table automation (id text primary key, project_id text not null, name text);
    create table permission (id text primary key, project_id text not null references project(id) on delete cascade, action text, resource text);
    create table env_secret (id text primary key, project_id text references project(id) on delete cascade, name text);
  `);
  const insertProject = db.prepare("insert into project (id, worktree, name, time_created, time_updated, time_active, time_archived) values (?, ?, ?, 1, 1, ?, ?)");
  insertProject.run("p1", app, null, 100, null);
  insertProject.run("p2", site, "Site", 200, null);
  insertProject.run("p3", gone, null, 300, 1000);
  insertProject.run("global", "/", null, 50, null);
  insertProject.run("scratch-abc", join(dir, "scratch"), null, 60, null);
  const insertSession = db.prepare("insert into session_v2 (id, project_id, parent_id, time_busy) values (?, ?, ?, ?)");
  insertSession.run("ses_root", "p1", null, null);
  insertSession.run("ses_child", "p1", "ses_root", null);
  insertSession.run("ses_site", "p2", null, 55);
  db.exec(`insert into worktree (project_id, directory) values ('p1', '${join(dir, "app-wt")}')`);
  db.exec("insert into project_directory (project_id, directory) values ('p1', '/work')");
  db.exec("insert into permission (id, project_id, action, resource) values ('perm1', 'p1', 'shell', 'ls')");
  db.exec("insert into env_secret (id, project_id, name) values ('secret1', 'p1', 'TOKEN')");
  db.close();

  const calls: string[] = [];
  const active: Json = {};
  const storeData = new Map<string, Json>();
  const store = { get: async (key: string) => storeData.get(key), set: async (key: string, value: Json) => { storeData.set(key, value); } };
  let fail: string | null = null;
  let afterDelete: (() => void) | null = null;
  let autoHideOn = options.autoHide !== false;
  let hiddenFromApi = new Set<string>();
  let extraInApi: string[] = [];

  const own = async (method: string, route: string, body?: Json) => {
    calls.push(`${method} ${route}${body === undefined ? "" : ` ${JSON.stringify(body)}`}`);
    if (route === "/api/project?archived=true") {
      const open = new DatabaseSync(path);
      const rows = open.prepare("select id, worktree from project").all() as Json[];
      open.close();
      return rows
        .filter((row) => row.id !== "global" && !String(row.id).startsWith("scratch-"))
        .filter((row) => !hiddenFromApi.has(String(row.id)))
        .map((row) => ({ id: String(row.id), canonical: String(row.worktree), time: {} }))
        .concat(extraInApi.map((id) => ({ id, canonical: `/ghost/${id}`, time: {} })));
    }
    if (method === "PATCH" && /^\/api\/project\/[^/]+$/.test(route)) return { id: decodeURIComponent(route.split("/").pop()!) };
    if (route === "/api/session/active") return { data: active };
    if (fail !== null && method === "DELETE") throw new Error(fail);
    const match = /^\/api\/session\/([^/]+)$/.exec(route);
    if (method === "DELETE" && match) {
      const open = new DatabaseSync(path);
      open.exec("PRAGMA foreign_keys = ON");
      const found = open.prepare("select id from session_v2 where id = ?").get(decodeURIComponent(match[1]!));
      if (!found) { open.close(); throw new Error("OpenCode answered 404: SessionNotFoundError"); }
      // Like OpenCode, this deletes the session and its children.
      const remove = (id: string) => { for (const row of open.prepare("select id from session_v2 where parent_id = ?").all(id) as Json[]) remove(String(row.id)); open.prepare("delete from session_v2 where id = ?").run(id); };
      remove(String(found.id));
      open.close();
      afterDelete?.();
      return null;
    }
    throw new Error(`unexpected call ${method} ${route}`);
  };

  const projects = new Projects({ own, dbPath: () => path, store, autoHide: async () => autoHideOn });
  return {
    dir, path, app, site, gone, projects, calls, active, store, storeData,
    setFail: (value: string | null) => { fail = value; },
    setAfterDelete: (value: (() => void) | null) => { afterDelete = value; },
    setAutoHide: (value: boolean) => { autoHideOn = value; },
    setApi: (value: { hidden?: string[]; extra?: string[] }) => { hiddenFromApi = new Set(value.hidden ?? []); extraInApi = value.extra ?? []; },
    insertProject: (id: string, worktree: string, archived: number | null = null, name: string | null = null) => {
      const open = new DatabaseSync(path);
      open.prepare("insert into project (id, worktree, name, time_created, time_updated, time_active, time_archived) values (?, ?, ?, 1, 1, 1, ?)").run(id, worktree, name, archived);
      open.close();
    },
    insertSession: (id: string, projectID: string, parentID: string | null = null, busy: number | null = null) => {
      const open = new DatabaseSync(path);
      open.prepare("insert into session_v2 (id, project_id, parent_id, time_busy) values (?, ?, ?, ?)").run(id, projectID, parentID, busy);
      open.close();
    },
    query: <T = Json>(sql: string): T => { const open = new DatabaseSync(path); try { return open.prepare(sql).all() as T; } finally { open.close(); } },
    project: (id: string) => { const open = new DatabaseSync(path); try { return open.prepare("select * from project where id = ?").get(id) as Json; } finally { open.close(); } },
  };
}

test("projects list leaves out OpenCode's internal rows and reports counts and missing folders", async () => {
  const f = fixture();
  await f.projects.archive("p3", false);
  assert.deepEqual(await f.projects.list(), [
    { id: "p3", path: f.gone, name: "", archived: false, sessions: 0, active: 0, automations: 0, missing: false, lastUsed: 300 },
    { id: "p2", path: f.site, name: "Site", archived: false, sessions: 1, active: 1, automations: 0, missing: false, lastUsed: 200 },
    { id: "p1", path: f.app, name: "", archived: false, sessions: 2, active: 0, automations: 0, missing: false, lastUsed: 100 },
  ]);
  rmSync(f.app, { recursive: true, force: true });
  assert.equal((await f.projects.list()).find((project) => project.id === "p1")!.missing, true);
});

test("a wrong database fails safe instead of listing or changing another project set", async () => {
  const f = fixture();
  f.setApi({ extra: ["from-another-db"] });
  await assert.rejects(f.projects.list(), /doesn't match its database/);
  await assert.rejects(f.projects.archive("p1", true), /doesn't match its database/);
  assert.equal(f.project("p1").time_archived, null);
});

test("a project hides from new sessions, shows again, and tells other clients", async () => {
  const f = fixture();
  f.calls.length = 0;
  await f.projects.archive("p1", true);
  assert.equal((await f.projects.list()).find((project) => project.id === "p1")!.archived, true);
  assert.ok(f.calls.some((call) => call === "PATCH /api/project/p1 {}"));
  await f.projects.archive("p1", false);
  assert.equal((await f.projects.list()).find((project) => project.id === "p1")!.archived, false);
  await assert.rejects(f.projects.archive("missing", true), /no longer exists/);
  await assert.rejects(f.projects.archive("global", true), /no longer exists/);
  await assert.rejects(f.projects.archive("", true), /project's id/);
});

test("deleting a project deletes its sessions and cascaded settings, then removes it", async () => {
  const f = fixture();
  f.calls.length = 0;
  assert.deepEqual(await f.projects.remove("p1"), { id: "p1", name: "app", sessions: 2 });
  assert.deepEqual(f.calls, [
    "GET /api/project?archived=true",
    "GET /api/session/active",
    "GET /api/session/active",
    "DELETE /api/session/ses_root",
  ]);
  assert.deepEqual((await f.projects.list()).map((project) => project.id), ["p2", "p3"]);
  assert.equal(f.query<Json[]>("select * from worktree where project_id = 'p1'").length, 0);
  assert.equal(f.query<Json[]>("select * from project_directory where project_id = 'p1'").length, 0);
  assert.equal(f.query<Json[]>("select * from permission where project_id = 'p1'").length, 0);
  assert.equal(f.query<Json[]>("select * from env_secret where project_id = 'p1'").length, 0);
  await assert.rejects(f.projects.remove("p1"), /no longer exists/);
});

test("onlyEmpty refuses a project that gained a session before the server deleted it", async () => {
  const f = fixture();
  f.insertProject("empty", f.gone, null);
  f.insertSession("ses_new", "empty");
  f.calls.length = 0;
  await assert.rejects(f.projects.remove("empty", { onlyEmpty: true }), /now has 1 session/i);
  assert.deepEqual(f.calls, ["GET /api/project?archived=true"]);
  assert.equal(f.query<Json[]>("select * from project where id = 'empty'").length, 1);
  assert.equal(f.query<Json[]>("select * from session_v2 where project_id = 'empty'").length, 1);
});

test("a project with automations cannot be deleted", async () => {
  const f = fixture();
  const open = new DatabaseSync(f.path);
  open.exec("insert into automation (id, project_id, name) values ('a1', 'p1', 'nightly')");
  open.close();
  f.calls.length = 0;
  await assert.rejects(f.projects.remove("p1"), /still has 1 automation/);
  await assert.rejects(f.projects.remove("p1", { onlyEmpty: true }), /now has 2 sessions and 1 automation/);
  assert.deepEqual(f.calls, ["GET /api/project?archived=true", "GET /api/project?archived=true"]);
  assert.equal(f.query<Json[]>("select * from project where id = 'p1'").length, 1);
});

test("a working session or a session starting midway stops the delete and keeps the project", async () => {
  const f = fixture();
  f.active.ses_site = true;
  f.calls.length = 0;
  await assert.rejects(f.projects.remove("p2"), /still working/);
  assert.deepEqual(f.calls, ["GET /api/project?archived=true", "GET /api/session/active"]);
  delete f.active.ses_site;
  f.insertSession("ses_second", "p2");
  f.setAfterDelete(() => { f.active.ses_second = true; });
  f.calls.length = 0;
  await assert.rejects(f.projects.remove("p2"), /started working.*Deleted 1 of 2/);
  assert.equal(f.query<Json[]>("select * from project where id = 'p2'").length, 1);
  assert.equal(f.query<Json[]>("select * from session_v2 where project_id = 'p2'").length, 1);
});

test("a failed session request reports progress, keeps the project, and a retry finishes", async () => {
  const f = fixture();
  f.setFail("OpenCode answered 500: boom");
  f.calls.length = 0;
  await assert.rejects(f.projects.remove("p1"), /Deleted 0 of 1 sessions before failing.*500/);
  assert.equal(f.query<Json[]>("select * from project where id = 'p1'").length, 1);
  assert.equal(f.query<Json[]>("select * from session_v2 where project_id = 'p1'").length, 2);
  f.setFail(null);
  assert.deepEqual(await f.projects.remove("p1"), { id: "p1", name: "app", sessions: 2 });
  assert.equal(f.query<Json[]>("select * from project where id = 'p1'").length, 0);
});

test("a session created while deleting aborts before the project row goes", async () => {
  const f = fixture();
  f.setAfterDelete(() => f.insertSession("ses_late", "p1"));
  await assert.rejects(f.projects.remove("p1"), /new session appeared/);
  assert.equal(f.query<Json[]>("select * from project where id = 'p1'").length, 1);
  assert.equal(f.query<Json[]>("select * from session_v2 where project_id = 'p1'").length, 1);
});

test("a project with no sessions is removed without asking the session API", async () => {
  const f = fixture();
  f.calls.length = 0;
  assert.deepEqual(await f.projects.remove("p3"), { id: "p3", name: "gone", sessions: 0 });
  assert.deepEqual(f.calls, ["GET /api/project?archived=true"]);
  assert.equal(f.query<Json[]>("select * from project where id = 'p3'").length, 0);
});

test("missing folders hide automatically and return when the folder comes back", async () => {
  const f = fixture();
  f.insertProject("p5", join(f.dir, "retired"), null);
  const first = await f.projects.syncMissing();
  assert.deepEqual(first.hidden, ["p5"]);
  const archived = f.project("p5").time_archived;
  assert.equal(typeof archived, "number");
  assert.equal(f.project("p2").time_archived, null);
  assert.equal(f.project("p3").time_archived, 1000, "a project hidden by hand is left alone");
  assert.deepEqual(f.storeData.get("projects.autoHidden"), { p5: archived });
  assert.ok(f.calls.some((call) => call === "PATCH /api/project/p5 {}"));

  // Still gone: no further change, whatever folder exists on the other projects.
  f.calls.length = 0;
  assert.deepEqual(await f.projects.syncMissing(), { hidden: [], shown: [] });
  assert.deepEqual(f.calls.filter((call) => call.startsWith("PATCH")), []);

  // The folder returns, so the project shows again.
  writeFileSync(join(f.dir, "retired-keep"), "x");
  mkdirSync(join(f.dir, "retired"));
  assert.deepEqual(await f.projects.syncMissing(), { hidden: [], shown: ["p5"] });
  assert.equal(f.project("p5").time_archived, null);
  assert.deepEqual(f.storeData.get("projects.autoHidden"), {});
});

test("turning auto-hide off restores what it hid, and hiding again works", async () => {
  const f = fixture();
  f.insertProject("p5", join(f.dir, "retired"), null);
  await f.projects.syncMissing();
  assert.equal(typeof f.project("p5").time_archived, "number");
  f.setAutoHide(false);
  assert.deepEqual(await f.projects.syncMissing(), { hidden: [], shown: ["p5"] });
  assert.equal(f.project("p5").time_archived, null);
  assert.deepEqual(await f.projects.syncMissing(), { hidden: [], shown: [] });
  assert.equal(f.project("p5").time_archived, null);
  f.setAutoHide(true);
  assert.deepEqual((await f.projects.syncMissing()).hidden, ["p5"]);
  assert.equal(typeof f.project("p5").time_archived, "number");
});

test("the server database is found where OpenCode keeps it, per channel and override", () => {
  const env = { XDG_DATA_HOME: "/data", HOME: "/home/me", OPENCODE_DB: "", OPENCODE_DISABLE_CHANNEL_DB: "" } as Json;
  assert.equal(databasePath(env, "latest"), join("/data", "opencode", "opencode.db"));
  assert.equal(databasePath(env, "canary"), join("/data", "opencode", "opencode-canary.db"));
  assert.equal(databasePath(env, "my channel!"), join("/data", "opencode", "opencode-my-channel-.db"));
  assert.equal(databasePath({ ...env, OPENCODE_DISABLE_CHANNEL_DB: "1" }, "canary"), join("/data", "opencode", "opencode.db"));
  assert.equal(databasePath({ ...env, OPENCODE_DB: "work.db" }, "latest"), resolve("/data", "opencode", "work.db"));
  assert.equal(databasePath({ ...env, OPENCODE_DB: "/custom/db.sqlite" }, "latest"), resolve("/custom/db.sqlite"));
  assert.throws(() => databasePath({ ...env, OPENCODE_DB: ":memory:" }, "latest"), /in-memory/);
});

test("a project shown by hand stays, a failed note loses none, and a newer choice of the user's wins", async () => {
  const f = fixture();
  f.insertProject("p5", join(f.dir, "retired"), null);
  await f.projects.syncMissing();
  await f.projects.archive("p5", false);
  for (let times = 0; times < 2; times++) assert.deepEqual(await f.projects.syncMissing(), { hidden: [], shown: [] });
  assert.equal(f.project("p5").time_archived, null);
  // Back and gone again, it is like any other.
  mkdirSync(join(f.dir, "retired"));
  await f.projects.syncMissing();
  rmSync(join(f.dir, "retired"), { recursive: true });

  const { set } = f.store;
  f.store.set = async () => { throw new Error("disk full"); };
  await assert.rejects(f.projects.syncMissing(), /disk full/);
  assert.equal(f.project("p5").time_archived, null);
  f.store.set = set;
  assert.deepEqual((await f.projects.syncMissing()).hidden, ["p5"]);

  mkdirSync(join(f.dir, "retired"));
  f.store.set = async (key, value) => { await set(key, value); f.query("update project set time_archived = 999 where id = 'p5'"); };
  await f.projects.syncMissing();
  assert.equal(f.project("p5").time_archived, 999);
});

test("a project that couldn't be shown by hand still comes back with its folder", async () => {
  const f = fixture();
  f.insertProject("p6", join(f.dir, "away"), null);
  await f.projects.syncMissing();
  f.query("create trigger full before update on project begin select raise(abort, 'disk full'); end");
  await assert.rejects(f.projects.archive("p6", false), /disk full/);
  f.query("drop trigger full");
  mkdirSync(join(f.dir, "away"));
  assert.deepEqual((await f.projects.syncMissing()).shown, ["p6"]);
});
