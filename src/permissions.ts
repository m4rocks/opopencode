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

import { blood, flow, type Hands, type CoreName } from "./core.ts";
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
/** Called when a switch changed, so a running agent process can be restarted under it. */
export const onChange = (listener: () => void) => { shared.listeners.add(listener); return () => void shared.listeners.delete(listener); };

export function permissions(ctx: Json) {
  const cwd: string = ctx.location.directory;
  // Read each time: another OpenCode on this computer, such as one in a terminal, keeps its choices in the same place.
  const stored = async (): Promise<Stored> => {
    const found = await ctx.storage.get(KEY);
    const { all, keep } = blood("permissions.stored", [found ?? null, Date.now()]);
    if (keep) await ctx.storage.set(KEY, all);
    return all;
  };
  /** Has Blood make the choices anew from those stored now. */
  const change = (name: CoreName, ...args: Json[]): Promise<Stored> => {
    const next = shared.changes.catch(() => {}).then(async () => { const all = blood(name, [await stored(), ...args]); await ctx.storage.set(KEY, all); return all; });
    shared.changes = next;
    return next;
  };
  const session = async (id: string) => { const found = await ctx.session.get({ sessionID: id }); return found?.data ?? found; };

  const hands: Hands = {
    stored, change, root: (id, root) => { shared.roots.set(id, root); }, roots: () => Object.fromEntries(shared.roots),
    session: async (id) => { const info = await session(id); return info ? { parentID: info.parentID, directory: info.location?.directory, created: Number(new Date(info.time?.created)) } : null; },
    call: (id) => shared.calls.get(id),
    waiting: async (id) => { const found = await ctx.permission.list({ sessionID: id }); return (found?.data ?? found).map((each: Json) => each.action); },
    real: (at, path) => block.real(resolve(at, path)), within: block.within, rules: (dir, id) => block.rulesFor(dir, id), movable: block.movable, plainWorktrees: block.plainWorktrees,
    letGo: (rules, at, path) => { block.letGo(rules, resolve(at, path)); }, recheck: () => { block.recheck(); }, useless: block.useless,
    // The Plan agent's own folder for its plans.
    outside: (rules, at, path) => block.outsideRules(rules, resolve(at, path), [join(homedir(), ".opencode", "plan")]),
  };
  /** What holds for a session: its own choice, or what new ones started with, from the session it belongs to. */
  const of = (sessionID: string): Promise<Held & { root: string; at: string }> => flow("permissions.of", [sessionID, cwd], hands);

  const anyLocked = async (): Promise<boolean> => blood("permissions.anyLocked", [await stored()]);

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
    const { sessionID, action, resources, effect, agent, source, metadata } = event;
    const asks = { sessionID, action, resources, effect, agent, source: { id: source?.id }, metadata: { askFirst: metadata?.askFirst, cd: metadata?.cd, automation: metadata?.automation, input: { sessionID: metadata?.input?.sessionID } } };
    const found = await flow("permissions.evaluate", [asks, cwd], { ...hands, risk });
    event.effect = found.effect;
    if (found.message !== undefined) event.message = found.message;
    if (found.must) await mustAsk(event);
  }

  /** A deleted session can't be locked, and as long as any is, every command goes through the launcher. */
  async function forget(sessionID: string) {
    shared.roots.delete(sessionID);
    if ((await stored()).sessions[sessionID] === undefined) return;
    await change("permissions.drop", sessionID);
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

  async function set(input: { sessionID?: string; directory?: string } & Partial<Choice>) {
    const { directory, locked, files } = await flow("permissions.set", [input, cwd], hands);
    if (locked) await Promise.all(files.map((id: string) => file(id).catch(() => {})));
    else block.release();
    for (const listener of shared.listeners) listener();
    return get(input.sessionID ? { sessionID: input.sessionID } : { directory });
  }

  async function register() {
    await stored();
    await ctx.tool.hook("execute.before", async (event: Json) => {
      if (/^automation/.test(event.tool)) await flow("permissions.schedule", [event.sessionID, event.tool, event.input ?? null, cwd], hands);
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
