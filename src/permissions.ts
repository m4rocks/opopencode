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
/** `folders`: what a new chat of a folder starts with, from the switches on a draft. */
interface Stored { sessions: Record<string, Held>; folders: Record<string, Choice & { time: number }> }

interface Shared {
  stored: Promise<Stored> | null;
  /** The session each one that ran a tool goes by. */
  roots: Map<string, string>;
  /** Which tool made a call, to tell a write from a read of something outside. */
  calls: Map<string, string>;
  listeners: Set<() => void>;
}
// OpenCode loads the plugin once per project folder; the choices are one.
const shared: Shared = ((globalThis as Json).__opopencode_permissions ??= { stored: null, roots: new Map(), calls: new Map(), listeners: new Set() });

const KEY = "permissions";
const OFF: Choice = { auto: null, lock: false };
/** Decisions that are the user's alone, whatever is switched on. */
const ASKED = new Set(["question", "artifact_publish", "handoff"]);
/** What the lock understands. Anything else (an MCP server's tool, another session) runs outside it, so it asks. */
const KNOWN = new Set(["read", "glob", "grep", "list", "edit", "shell", "external_directory", "webfetch", "websearch", "subagent", "skill", "todowrite", "question", "execute", "lsp"]);
const WRITERS = new Set(["edit", "write", "patch", "apply_patch"]);

/** Called when a switch changed, so a running agent process can be restarted under it. */
export const onChange = (listener: () => void) => { shared.listeners.add(listener); return () => void shared.listeners.delete(listener); };

export function permissions(ctx: Json) {
  const cwd: string = ctx.location.directory;
  const load = async (): Promise<Stored> => {
    try {
      const found = await ctx.storage.get(KEY);
      return { sessions: found?.sessions ?? {}, folders: found?.folders ?? {} };
    } catch (error) { shared.stored = null; throw error; } // Asked again the next time.
  };
  const stored = () => (shared.stored ??= load());
  const save = async () => { await ctx.storage.set(KEY, await stored()); };
  const session = async (id: string) => { const found = await ctx.session.get({ sessionID: id }); return found?.data ?? found; };

  /** What holds for a session: its own choice, or what its folder gave it when it was new, from the session it belongs to. */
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
      const dir = block.real(info.location?.directory ?? cwd);
      const folder = all.folders[dir];
      if (folder && Number(new Date(info.time?.created)) >= folder.time) {
        held = all.sessions[root] = { auto: folder.auto, lock: folder.lock, dir };
        await save();
      }
    }
    return { ...(held ?? { ...OFF, dir: "" }), root, at };
  }

  const anyLocked = async () => { const all = await stored(); return [...Object.values(all.sessions), ...Object.values(all.folders)].some((each) => each.lock); };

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
    }
    return null;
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
      const words = (error as Json)?.feedback;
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
    let outside = false;
    let must = held.auto === false;
    if (held.lock) {
      const why = refusal(event, held.dir, held.at);
      if (why !== null) { event.effect = "deny"; event.message = why; return; }
      outside = !KNOWN.has(event.action);
      // What runs outside the lock still asks, but a deny the agent's rules already gave stays a deny.
      if (outside && event.effect !== "deny") { event.effect = "ask"; event.message = "Runs outside this project's write lock."; must = true; }
    }
    if (event.effect !== "ask") return;
    // Plan keeps its restrictions: a session's own choice never upgrades what Plan would ask about.
    if (held.auto && event.agent !== "plan" && !outside && !ASKED.has(event.action)) { event.effect = "allow"; return; }
    const found = event.resources.map(risk).find(Boolean);
    if (found) event.message = found;
    if (must) await mustAsk(event);
  }

  /** A deleted session can't be locked, and as long as any is, every command goes through the launcher. */
  async function forget(sessionID: string) {
    shared.roots.delete(sessionID);
    const all = await stored();
    if (all.sessions[sessionID] === undefined) return;
    delete all.sessions[sessionID];
    await save();
    if (!(await anyLocked())) block.release();
  }

  let looked = 0;
  const folderOf = (input: Json) => block.real(typeof input.directory === "string" ? input.directory : cwd);

  /** What the message box shows, for a session or for a new chat of a folder. `problem`: why the lock can't be had. */
  async function get(input: { sessionID?: string; directory?: string }) {
    const held = input.sessionID ? await of(input.sessionID) : (await stored()).folders[folderOf(input)] ?? OFF;
    const directory = input.sessionID ? (await session(input.sessionID)).location?.directory ?? cwd : folderOf(input);
    // What was missing may have been installed since. Looking starts a program, so not at every question.
    if (block.unavailable() !== null && Date.now() - looked > 30_000) { looked = Date.now(); block.recheck(); }
    return { auto: held.auto, lock: held.lock, problem: block.useless(directory) };
  }

  async function set({ sessionID, directory, auto, lock }: { sessionID?: string; directory?: string } & Partial<Choice>) {
    const all = await stored();
    const held = sessionID ? await of(sessionID) : null;
    const dir = held ? block.real((await session(held.root)).location?.directory ?? cwd) : folderOf({ directory });
    const was = held ?? all.folders[dir] ?? OFF;
    const next = { auto: auto === undefined ? was.auto : auto, lock: lock ?? was.lock };
    if (lock === true) {
      block.recheck();
      const why = block.useless(dir);
      if (why !== null) throw new Error(why);
      // A command that waits for an answer has its shell already, without the launcher.
      const ids = held ? [held.root, ...[...shared.roots].filter(([, root]) => root === held.root).map(([id]) => id)] : [];
      for (const id of new Set(ids)) {
        const found = await ctx.permission.list({ sessionID: id });
        if ((found?.data ?? found).some((each: Json) => each.action === "shell")) throw new Error("A command is waiting for your answer. Answer it first, then switch this on");
      }
    }
    if (held) all.sessions[held.root] = { ...next, dir };
    else all.folders[dir] = { ...next, time: Date.now() };
    await save();
    // Subagents at work go by the new choice from their next command on. With the first lock, other sessions' commands
    // that are about to start need a file that says they are open.
    if (await anyLocked()) await Promise.all([...shared.roots].filter(([, root]) => lock === true || root === held?.root).map(([id]) => file(id).catch(() => {})));
    else block.release();
    for (const listener of shared.listeners) listener();
    return get({ ...(sessionID ? { sessionID } : { directory: dir }) });
  }

  async function register() {
    await stored();
    await ctx.tool.hook("execute.before", async (event: Json) => {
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
