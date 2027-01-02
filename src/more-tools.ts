import { ask, type Computer, type Computers } from "./computers.ts";
import { blood, flow } from "./core.ts";
import { assert, object, text, type Tool } from "./tools.ts";

type Json = any;

/** The names most like the wanted one, by the pairs of letters they share. */
export const closest = (wanted: string, names: string[], count = 5): string[] => blood("agents.closest", [wanted, names, count]);

/** The model as OpenCode wants it, or an error that names what there is. */
export const pickModel = (models: Json[], current: Json, wanted?: string, effort?: string): Json => blood("agents.pickModel", [models.map(({ providerID, id, variants }) => ({ providerID, id, variants })), current ?? null, wanted ?? null, effort ?? null]);

const wordsOf = (query: string): string[] => blood("agents.words", [query]);
/** The part of `body` around the first word, or null unless it has them all. */
export const snippet = (body: string, words: string[]): string | null => blood("agents.snippet", [body, words]);

/** Sessions on a linked computer whose title, or what the user wrote in them, has all the words. */
export const searchOn = (computer: Computer, query: string, signal?: AbortSignal): Promise<string[]> =>
  flow("agents.search", [query], { get: (path) => ask(computer, "GET", path), stopped: () => signal?.aborted === true });

/** Closes or reopens a session on another computer. Returns its title. */
async function closeThere(computer: Computer, sessionID: string, closed: boolean): Promise<string> {
  const path = `/api/session/${encodeURIComponent(sessionID)}`;
  const session = (await ask(computer, "GET", path)).data;
  if (closed) {
    const jobs = async () => {
      const { data } = await ask(computer, "GET", `/api/experimental/job?sessionID=${encodeURIComponent(sessionID)}&descendants=true&status=running`);
      for (const job of data) await ask(computer, "POST", `/api/experimental/job/${encodeURIComponent(job.id)}/cancel?quiet=true`);
    };
    // Before the stop, or one that ends meanwhile wakes the session again. After it, for what its last step started.
    await jobs();
    await ask(computer, "POST", `${path}/interrupt`);
    await jobs();
  }
  await ask(computer, "PATCH", path, { archived: closed });
  return session.title;
}

const sessionOf = (ctx: Json) => async (sessionID: string) => {
  const found = await ctx.session.get({ sessionID }).catch(() => { throw new Error(`No session here has the id ${sessionID}. To close the one you are in, leave \`session\` out. For one on a linked computer, name the computer`); });
  return found?.data ?? found;
};

/** Sessions waiting for their turn to end before closing, shared by every folder on this computer. */
const closing: Set<string> = ((globalThis as Json).__opopencode_closing ??= new Set());

/** Archives a session that was to be closed, now that its turn is over. Whoever hears of that first does it. */
async function closeNow(ctx: Json, sessionID: string) {
  if (!closing.delete(sessionID)) return;
  try {
    await ctx.session.update({ sessionID, archived: true });
  } catch (error: unknown) {
    await ctx.session.synthetic({ sessionID, text: `[This session could not be closed: ${error instanceof Error ? error.message : String(error)}]`, description: "Could not close" }).catch(() => {});
  }
}

/** Called in every folder when a turn ends. The folder that took the close may be gone by then: OpenCode lets go of those nobody uses. */
export function closeIfEnded(ctx: Json, sessionID: string) {
  // A message that waits in line starts another turn, and the wait is over only after that one.
  if (closing.has(sessionID)) void ctx.session.wait({ sessionID }).then(() => closeNow(ctx, sessionID)).catch(() => {});
}

/** Archives a session once it is done, and at once if it is. Archived is all that other apps, such as the phone's, can see of a close. */
export function closeAfterTurn(ctx: Json, sessionID: string) { closing.add(sessionID); closeIfEnded(ctx, sessionID); }

/** The user opened it again or wrote to it, so it is not to be closed any more. */
export const keepOpen = (sessionID: string) => { closing.delete(sessionID); };

/** The tool agents get for closing a session, here or on a linked computer. */
export function closeSessionTool(ctx: Json, computers: Computers): Tool {
  const session = sessionOf(ctx);
  return {
    name: "session_close", group: "session",
    description: "Close (archive) or reopen a session, here or on a linked computer. Without `session` it is the one you are in, which closes when your turn ends. Closing another stops what it is doing. Only when the user asked for it.",
    input: object({ session: text("Another session's id, which begins with ses_ (default: the one you are in)"), closed: { type: "boolean", description: "false reopens it (default true)" }, computer: text("The linked computer it is on, if not this one") }, []),
    async execute(input: Json, call: Json) {
      const closed = input.closed !== false;
      const did = closed ? "Closed" : "Reopened";
      // Models fill in what they leave out with "".
      const given = input.session?.trim();
      if (input.computer) {
        const computer = await computers.named(input.computer);
        if (!given) throw new Error(`Give the id of the session on ${computer.name}`);
        // Not `opopencode_computer`, which is for work there and asks under the project lock.
        await assert(ctx, call, closed ? "opopencode_close_session" : "opopencode_reopen_session", [`${computer.name}/${given}`], { message: `${closed ? "Close" : "Reopen"} session ${given} on ${computer.name}` });
        return { content: `${did} “${await closeThere(computer, given, closed)}” on ${computer.name}.` };
      }
      const target: string = given || call.sessionID;
      const { title } = await session(target);
      if (closed) await assert(ctx, call, "opopencode_close_session", [target], { title });
      else await assert(ctx, call, "opopencode_reopen_session", [target], { title });
      if (closed) {
        // Stopping this session, or one it works for, would end this call before it has closed anything.
        for (let id = call.sessionID; id; id = (await session(id)).parentID) if (id === target) {
          closeAfterTurn(ctx, id);
          return { content: `“${title}” closes when its turn ends. End yours now: reply in one line and use no more tools.` };
        }
        // OpenCode's own tool also stops subagents and background commands, which plugins can't.
        const interrupt = (await ctx.tool.list()).find((each: Json) => each.id === "opencode_session_interrupt");
        if (interrupt === undefined) throw new Error("OpenCode's tool for interrupting sessions is off, so this one can't be closed safely");
        await interrupt.execute({ sessionID: target }, call);
      } else keepOpen(target);
      await ctx.session.update({ sessionID: target, archived: closed });
      return { content: `${did} “${title}”.` };
    },
  };
}

export function moreTools(ctx: Json, computers: Computers): Tool[] {
  const session = sessionOf(ctx);
  return [
    {
      name: "session_set_model", group: "session",
      description: "Switch this session, or another one on this computer, to another model or effort. Only when the user asked for it.",
      input: object({ model: text("provider/model, such as openai/gpt-5.5"), effort: text("Only when the user named one, such as low, medium or high"), session: text("Another session's id (default: this one)") }, []),
      async execute(input: Json, call: Json) {
        // Models fill in what they leave out with "".
        const [wanted, effort, given] = [input.model, input.effort, input.session].map((each) => each?.trim() || undefined);
        const sessionID = given ?? call.sessionID;
        const own = sessionID === call.sessionID;
        const now = await session(sessionID);
        // The models of the folder that session works in, which has its own settings.
        const models = await ctx.model.list({ location: { directory: now.location.directory } });
        const model = pickModel(models?.data ?? models, now.model, wanted, effort);
        const name = `${model.providerID}/${model.id}${model.variant ? ` (${model.variant})` : ""}`;
        if (!own) await assert(ctx, call, "opopencode_set_model", [sessionID], { title: now.title, model: name });
        // The user may have taken a while to answer.
        if (call.signal?.aborted) throw new Error("Stopped");
        if (!own && wanted === undefined) {
          const { model: later } = await session(sessionID);
          if (later?.providerID !== model.providerID || later.id !== model.id) throw new Error(`“${now.title}” was switched to another model meanwhile, so its effort was left alone`);
        }
        await ctx.session.switchModel({ sessionID, model });
        return { content: own ? `Switched to ${name} from the next step on. Your instructions may still name the old model; ignore that.` : `Switched “${now.title}” to ${name}. A turn that is running goes on with it from its next step.` };
      },
    },
    closeSessionTool(ctx, computers),
    {
      name: "computers_search", group: "computers",
      description: "Search sessions on the user's linked computers by words in their titles and in what the user wrote. The computers' read tool opens a hit.",
      input: object({ query: text("Words that must all be there"), computer: text("One computer's name (default: all linked ones)") }, ["query"]),
      async execute(input: Json, call: Json) {
        if (wordsOf(input.query).length === 0) throw new Error("Give some words to look for");
        const all = input.computer ? [await computers.named(input.computer)] : await computers.list();
        if (all.length === 0) return { content: "No computer is linked. The user can link one in Settings, Servers." };
        const found = await Promise.all(all.map(async (computer) => {
          const lines = await searchOn(computer, input.query, call.signal).catch((error) => [`Not searched: ${error.message}`]);
          return `${computer.name}:\n${lines.join("\n") || "Nothing found."}`;
        }));
        return { content: found.join("\n\n") };
      },
    },
  ];
}
