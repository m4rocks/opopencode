// The two switches of the message box, per session: Auto-accept permissions and Only write in this project. OpenCode's
// agent (Build, Plan) still decides what is allowed and what asks; auto-accept only answers what would ask, and the
// project lock only refuses. Subagents go by the session they came from.
//
// OpenCode has auto-accept itself, for everything or a project: the app answers each request, except one marked
// `required`. A session without a choice of its own is left to that. One that is on is allowed here, and one that is off
// has its requests marked `required`, so that the app asks.
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { core } from "./core.ts";
import type { Core } from "./core-types.ts";
import { queue, said } from "./shared.ts";
import * as block from "./write-block.ts";

type Json = any;

/** `auto`: null follows OpenCode's own setting. */
export interface Choice { auto: boolean | null; lock: boolean }
/** `dir`: the folder that was the project when the lock was switched on, which an agent can't move. */
type Held = Choice & { dir: string };
/** `next`: what new chats start with since `time`, in any project, from the switches on a draft. */
interface Stored { sessions: Record<string, Held>; next: Choice & { time: number } }

interface Shared {
  /** The session each one that ran a tool goes by. */
  roots: Map<string, string>;
  /** Which tool made a call, to tell a write from a read of something outside. */
  calls: Map<string, string>;
  listeners: Set<() => void>;
}
// OpenCode loads the plugin once per project folder; the choices are one.
const shared: Shared = ((globalThis as Json).__opopencode_permissions3 ??= { roots: new Map(), calls: new Map(), listeners: new Set() });

const KEY = "permissions";
const alone = queue("permissions3", "changes");
const OFF: Choice = { auto: null, lock: false };
/** What of a request the lock has to look at the disk for. Without it the core refuses them. */
const PLACES = new Set(["edit", "external_directory", "opencode_session_move"]);

/** Called when a switch changed, so a running agent process can be restarted under it. */
export const onChange = (listener: () => void) => { shared.listeners.add(listener); return () => void shared.listeners.delete(listener); };

export function permissions(ctx: Json) {
  const cwd: string = ctx.location.directory;
  // Read each time: another OpenCode on this computer, such as one in a terminal, keeps its choices in the same place.
  const stored = async (): Promise<Stored> => {
    const found = await ctx.storage.get(KEY);
    // Earlier versions kept one for each project: the latest counts from now on, for all.
    const last = Object.values<Json>(found?.folders ?? {}).sort((a, b) => b.time - a.time)[0];
    const all: Stored = { sessions: { ...found?.sessions }, next: { ...(found?.next ?? { ...(last ? { auto: last.auto, lock: last.lock } : OFF), time: Date.now() }) } };
    // Kept at once: read anew, a later time would leave out the chats started until then.
    if (found?.next === undefined && last) await ctx.storage.set(KEY, all);
    return all;
  };
  const change = <T>(work: (all: Stored) => T): Promise<T> => {
    return alone(async () => { const all = await stored(); const result = work(all); await ctx.storage.set(KEY, all); return result; });
  };
  const session = async (id: string) => { const found = await ctx.session.get({ sessionID: id }); return found?.data ?? found; };

  /** What holds for a session: its own choice, or what new ones started with, from the session it belongs to. */
  async function of(sessionID: string): Promise<Held & { root: string; at: string }> {
    const all = await stored();
    // Not caught: a session that can't be looked up must not pass for one without a lock.
    let info = await session(sessionID);
    const at: string = info?.location?.directory ?? cwd;
    let root = sessionID;
    for (let depth = 0; info?.parentID && depth < 10; depth++) info = await session(root = info.parentID);
    shared.roots.set(sessionID, root);
    let held = all.sessions[root];
    if (held === undefined && info) {
      const { auto, lock, time } = all.next;
      if ((auto !== null || lock) && Number(new Date(info.time?.created)) >= time) {
        const dir = block.real(info.location?.directory ?? cwd);
        held = await change((now) => (now.sessions[root] ??= { auto, lock, dir }));
      }
    }
    return { ...(held ?? { ...OFF, dir: "" }), root, at };
  }

  const anyLocked = async () => { const all = await stored(); return [...Object.values(all.sessions), all.next].some((each) => each.lock); };

  /** The file that says what a session's commands may write, brought up to date. Null when nothing is locked anywhere. */
  async function file(sessionID: string, agent?: { state: string[]; settings: string[] }): Promise<string | null> {
    const id = agent ? `agent-${sessionID}` : sessionID;
    try {
      if (!(await anyLocked())) return null;
      const held = await of(sessionID);
      return block.write(id, held.lock ? held.dir : null, agent);
    } catch (error) {
      // Without its file the launcher runs nothing, which is the safe way to fail. An old one could say it is unlocked.
      rmSync(join(block.sessions, id.replace(/[^\w-]/g, "_")), { force: true });
      throw error;
    }
  }

  /** What is on the disk at the paths of a request. What it means is for the core to say. */
  async function look(event: Json, held: Held & { root: string; at: string }): Promise<NonNullable<Core["permissions.decide"]["in"]["disk"]>> {
    const edit = event.action === "edit";
    const moved = event.action === "opencode_session_move" ? event.metadata?.input?.sessionID : undefined;
    try {
      const rules = block.rulesFor(held.dir, event.sessionID);
      const places = event.resources.map((resource: string) => {
        // A folder is asked about as a pattern of all that is in it.
        const path = edit ? resource : resource.replace(/[\\/]\*+$/, "");
        const full = resolve(held.at, path);
        const real = block.real(full);
        // `x:/etc` is a paired machine here, and the core takes one letter for a Windows drive.
        const away = process.platform !== "win32" && /^[\w.-]:/.test(path);
        return {
          path, project: real === rules.project,
          inside: !away && [rules.project, ...rules.worktrees].some((root) => block.within(real, root)), worktree: block.movable(rules, real),
          // The Plan agent's own folder for its plans. A relative path is the session's folder now, which may have moved since.
          refused: !edit ? null : away ? "That file is on another machine" : block.outsideRules(rules, full, event.agent === "plan" ? [join(homedir(), ".opencode", "plan")] : []),
        };
      });
      return { places, plain: block.plainWorktrees(held.dir), same: typeof moved === "string" && (await of(moved)).root === held.root };
    } catch (error) {
      return { problem: said(error), places: [], plain: false, same: false };
    }
  }

  /** Calls that were asked about here and allowed: OpenCode may look at the same one more than once. */
  const asked = new Map<string, Promise<void>>();
  /**
   * Asks the user, whatever the app's own auto-accept says: it answers no request marked `required`. Only changing the
   * object a request was made with marks it. One made without is asked about from here instead.
   */
  async function mustAsk(event: Json): Promise<void> {
    if (event.metadata) { event.metadata.required = true; return; }
    if (event.source?.type !== "tool") return;
    const key = JSON.stringify([event.source.id, event.action, event.resources]);
    let answer = asked.get(key);
    if (answer === undefined) {
      // A command with a wildcard in it would be saved as a pattern that allows others too.
      const exact = event.action === "external_directory" || !event.resources.some((each: string) => /[*?]/.test(each));
      answer = ctx.permission.assert({
        sessionID: event.sessionID, ...(event.agent ? { agent: event.agent } : {}), action: event.action, resources: [...event.resources],
        ...(exact ? { save: [...event.resources] } : {}), source: event.source, metadata: { required: true, opopencode: true },
      }) as Promise<void>;
      asked.set(key, answer);
      if (asked.size > 200) asked.delete(asked.keys().next().value!);
    }
    try {
      await answer;
    } catch (error) {
      // A plain refusal is thrown on, which ends the step as it does when OpenCode asks. One with words is for the agent.
      // OpenCode hands a plugin the reason inside an error of its own.
      const words = (error as Json)?.error?.feedback ?? (error as Json)?.feedback;
      if (typeof words !== "string" || words === "") throw error;
      event.effect = "deny";
      event.message = words;
      return;
    }
    event.effect = "allow";
  }

  /** The permission hook. One that fails is no permission. */
  async function evaluate(event: Json) {
    const { action, resources, effect, agent, metadata } = event;
    const held = await of(event.sessionID);
    const verdict = core("permissions.decide", {
      request: { effect, action, resources, caller: shared.calls.get(event.source?.id) ?? "", plan: agent === "plan", askFirst: Boolean(metadata?.askFirst), cd: Boolean(metadata?.cd), automation: Boolean(metadata?.automation) },
      hold: { auto: held.auto, lock: held.lock },
      ...(held.lock && PLACES.has(action) ? { disk: await look(event, held) } : {}),
    });
    if (verdict.release) { const rules = block.rulesFor(held.dir, event.sessionID); for (const path of resources) block.letGo(rules, resolve(held.at, path)); }
    event.effect = verdict.effect;
    if (verdict.message) event.message = verdict.message;
    if (verdict.must) await mustAsk(event);
  }

  /** A deleted session can't be locked, and as long as any is, every command goes through the launcher. */
  async function forget(sessionID: string) {
    shared.roots.delete(sessionID);
    if ((await stored()).sessions[sessionID] === undefined) return;
    await change((all) => { delete all.sessions[sessionID]; });
    if (!(await anyLocked())) block.release();
  }

  let looked = 0;
  const folderOf = (input: Json) => block.real(typeof input.directory === "string" ? input.directory : cwd);

  /** What the message box shows, for a session or for a new chat in a folder. `problem`: why the lock can't be had. */
  async function get(input: { sessionID?: string; directory?: string }) {
    const held = input.sessionID ? await of(input.sessionID) : (await stored()).next;
    const directory = input.sessionID ? (await session(input.sessionID)).location?.directory ?? cwd : folderOf(input);
    // What was missing may have been installed since. Looking starts a program, so not at every question.
    if (block.unavailable() !== null && Date.now() - looked > 30_000) { looked = Date.now(); block.recheck(); }
    return { auto: held.auto, lock: held.lock, problem: block.useless(directory) };
  }

  async function set({ sessionID, directory, auto, lock }: { sessionID?: string; directory?: string } & Partial<Choice>) {
    const held = sessionID ? await of(sessionID) : null;
    const dir = held ? block.real((await session(held.root)).location?.directory ?? cwd) : folderOf({ directory });
    if (lock === true) {
      block.recheck();
      const why = block.useless(dir);
      if (why !== null) throw new Error(why);
      // A command that waits for an answer has its shell already, without the launcher. It asks for the folder first.
      const ids = held ? [held.root, ...[...shared.roots].filter(([, root]) => root === held.root).map(([id]) => id)] : [];
      for (const id of new Set(ids)) {
        const found = await ctx.permission.list({ sessionID: id });
        if ((found?.data ?? found).some((each: Json) => each.action === "shell" || each.action === "external_directory")) throw new Error("This session is waiting for your answer. Answer it first, then switch this on");
      }
    }
    await change((all) => {
      const own = held ? all.sessions[held.root] ?? held : null;
      const was = own ?? all.next;
      const next = { auto: auto === undefined ? was.auto : auto, lock: lock ?? was.lock };
      // A locked session may have moved since. The lock stays where it was switched on.
      if (held && own) all.sessions[held.root] = { ...next, dir: own.lock ? own.dir : dir };
      else all.next = { ...next, time: Date.now() };
    });
    // Subagents at work go by the new choice from their next command on. With the first lock, other sessions' commands
    // that are about to start need a file that says they are open.
    if (await anyLocked()) await Promise.all([...shared.roots].filter(([, root]) => lock === true || root === held?.root).map(([id]) => file(id).catch(() => {})));
    else block.release();
    for (const listener of shared.listeners) listener();
    return get({ ...(sessionID ? { sessionID } : { directory: dir }) });
  }

  /** A schedule may send a prompt to any session of the project, and OpenCode asks nobody about that. */
  async function refuseSchedule(event: Json) {
    if (!/^automation\W?_?(create|update)$/.test(event.tool)) return;
    let action = event.input?.action;
    if (typeof action === "string") try { action = JSON.parse(action); } catch { return; }
    const to = action?.to?.session;
    if (typeof to !== "string" || to === event.sessionID) return;
    const held = await of(event.sessionID);
    if (held.lock && (await of(to)).root !== held.root) throw new Error('That session is not held to this project. "Only write in this project" is on for this chat.');
  }

  async function register() {
    await stored();
    await ctx.tool.hook("execute.before", async (event: Json) => {
      await refuseSchedule(event);
      shared.calls.set(event.id, event.tool);
      if (shared.calls.size > 500) shared.calls.delete(shared.calls.keys().next().value!);
      // Ahead of the command, which the launcher holds by this file. Failing removes it, and then nothing runs.
      await file(event.sessionID).catch(() => {});
    });
    await ctx.tool.hook("execute.after", async (event: Json) => { shared.calls.delete(event.id); });
    await ctx.shell.hook("create.before", async (event: Json) => {
      try {
        if (await anyLocked()) block.wrapShell(event);
      } catch (error) {
        // Never run a command open because the lock could not be readied.
        event.shell = join(block.base, "write-lock-failed", String(error).slice(0, 80).replace(/[^\w ]/g, ""));
      }
    });
  }

  return {
    register, evaluate, get, set, forget,
    /** Whether a session has auto-accept on by its own choice (Antigravity's own mode follows it). */
    auto: async (sessionID: string) => (await of(sessionID)).auto === true,
    /** The project folder a session is locked to, or null. */
    locked: async (sessionID: string) => { const held = await of(sessionID); return held.lock ? held.dir : null; },
    /** The file holding an external agent, or a command of the plugin's own; null when the session is not locked. */
    async holding(sessionID: string, agent?: { state: string[]; settings: string[] }): Promise<string | null> {
      return (await of(sessionID)).lock ? file(sessionID, agent) : null;
    },
  };
}
