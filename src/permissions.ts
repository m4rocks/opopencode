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

import * as block from "./write-block.ts";

type Json = any;

/** `auto`: null follows OpenCode's own setting. */
export interface Choice { auto: boolean | null; lock: boolean }
/** `dir`: the folder that was the project when the lock was switched on, which an agent can't move. */
type Held = Choice & { dir: string };
/** `next`: what new chats start with since `time`, in any project, from the switches on a draft. */
interface Stored { sessions: Record<string, Held>; next: Choice & { time: number } }

interface Shared {
  /** Changes to the stored choices, one after the other. */
  changes: Promise<unknown>;
  /** The session each one that ran a tool goes by. */
  roots: Map<string, string>;
  /** Which tool made a call, to tell a write from a read of something outside. */
  calls: Map<string, string>;
  listeners: Set<() => void>;
}
// OpenCode loads the plugin once per project folder; the choices are one.
const shared: Shared = ((globalThis as Json).__opopencode_permissions3 ??= { changes: Promise.resolve(), roots: new Map(), calls: new Map(), listeners: new Set() });

const KEY = "permissions";
const OFF: Choice = { auto: null, lock: false };
/** Decisions that are the user's alone, whatever is switched on. */
const ASKED = new Set(["question", "artifact_publish", "handoff"]);
/** What the lock understands. Anything else, such as an MCP server's tool, runs outside it, so it asks unless auto-accept is on. */
const KNOWN = new Set(["read", "glob", "grep", "list", "edit", "shell", "external_directory", "webfetch", "websearch", "subagent", "skill", "todowrite", "question", "execute", "lsp"]);
/** With these an agent could go on without the lock: in another session, on another computer, or in a folder whose plugins OpenCode then runs. Auto-accept doesn't answer them. */
const ESCAPES = new Set(["opencode_session_create", "opencode_session_prompt", "opencode_session_move", "opopencode_computer"]);
const WRITERS = new Set(["edit", "write", "patch", "apply_patch"]);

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
    const next = shared.changes.catch(() => {}).then(async () => { const all = await stored(); const result = work(all); await ctx.storage.set(KEY, all); return result; });
    shared.changes = next;
    return next;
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

  /** Why the lock refuses a request, or null. */
  function refusal(event: Json, dir: string, at: string): string | null {
    const no = (why: string) => `${why}. "Only write in this project" is on for this chat.`;
    // File tools then take paths from a folder this can't see.
    if (event.metadata?.cd) return no("That folder is outside this project");
    if (event.metadata?.automation) return no("Scheduled commands run outside the project lock");
    if (event.action === "opencode_api") return no("OpenCode's own API runs commands outside the project lock");
    if (event.action === "external_directory" && WRITERS.has(shared.calls.get(event.source?.id) ?? "")) return no("That file is outside this project");
    if (event.action !== "edit") return null;
    let rules: ReturnType<typeof block.rulesFor>;
    try {
      rules = block.rulesFor(dir, event.sessionID);
    } catch (error) {
      return no(`The project lock could not be readied (${error instanceof Error ? error.message : String(error)})`);
    }
    for (const resource of event.resources) {
      // A file on a paired machine is written there, where nothing holds it.
      if (/^[\w.-]{2,}:/.test(resource)) return no("That file is on another machine");
      // The Plan agent's own folder for its plans. A relative path is the session's folder now, which may have moved since.
      const why = block.outsideRules(rules, resolve(at, resource), [join(homedir(), ".opencode", "plan")]);
      if (why !== null) return no(why);
      // Asked about the project's own folder before OpenCode makes a worktree of it.
      if (block.real(resolve(at, resource)) === rules.project && !block.plainWorktrees(dir)) return no("The project's .git leads out of it, so a worktree would be made in another repository");
    }
    // Asked before OpenCode removes a worktree, which Windows refuses while a file in git's folder for it is held.
    if (event.effect !== "deny" && event.agent !== "plan") for (const resource of event.resources) block.letGo(rules, resolve(at, resource));
    return null;
  }

  /**
   * Whether a request only reaches into the locked project or a worktree OpenCode made of it: a path there, which is
   * outside for a session that moved, or moving this same session there. The lock holds in all of them, so it is no
   * reason to ask or refuse.
   */
  async function inWorktree(event: Json, held: Held & { root: string; at: string }): Promise<boolean> {
    const moves = event.action === "opencode_session_move";
    // After a `cd`, file tools take paths from a folder this can't see.
    if ((!moves && event.action !== "external_directory") || event.metadata?.cd || event.metadata?.automation || event.resources.length === 0) return false;
    try {
      const rules = block.rulesFor(held.dir, event.sessionID);
      const paths: string[] = event.resources.map((each: string) => each.replace(/[\\/]\*+$/, ""));
      // One on a paired machine is not here, and a pattern or a bare drive (`C:\*`) is more than one folder.
      if (paths.some((each) => each === "" || /[*?]|^[a-z]:(?![\\/])|^[\w.-]{2,}:/i.test(each))) return false;
      const full = paths.map((each) => block.real(resolve(held.at, each)));
      if (!moves) return full.every((at) => [rules.project, ...rules.worktrees].some((root) => block.within(at, root)));
      const moved = event.metadata?.input?.sessionID;
      return full.every((each) => block.movable(rules, each)) && typeof moved === "string" && (await of(moved)).root === held.root;
    } catch { return false; }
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

  /** The permission hook. `risk` says what is dangerous about a command that still asks. */
  async function evaluate(event: Json, risk: (resource: string) => string | undefined) {
    if (event.metadata?.askFirst && event.effect === "allow") event.effect = "ask";
    const held = await of(event.sessionID);
    let escapes = false;
    let must = held.auto === false;
    if (held.lock && await inWorktree(event, held)) {
      // Plan's own rules and "Ask first" are no matter of the lock.
      if (event.effect === "ask" && !must && event.agent !== "plan" && !event.metadata?.askFirst) event.effect = "allow";
    } else if (held.lock) {
      const why = refusal(event, held.dir, held.at);
      if (why !== null) { event.effect = "deny"; event.message = why; return; }
      escapes = ESCAPES.has(event.action);
      // What runs outside the lock asks even where the rules allow it. A deny they gave stays a deny.
      if (!KNOWN.has(event.action) && event.effect !== "deny") { event.effect = "ask"; event.message = "Runs outside this project's write lock."; must ||= escapes; }
    }
    if (event.effect !== "ask") return;
    // Plan keeps its restrictions: a session's own choice never upgrades what Plan would ask about.
    if (held.auto && event.agent !== "plan" && !escapes && !ASKED.has(event.action)) { event.effect = "allow"; return; }
    const found = event.resources.map(risk).find(Boolean);
    if (found) event.message = found;
    if (must) await mustAsk(event);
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
