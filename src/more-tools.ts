import { ask, type Computer, type Computers } from "./computers.ts";
import { assert, object, text, type Tool } from "./tools.ts";

type Json = any;

const pairs = (word: string) => { const plain = word.toLowerCase().replace(/[^a-z0-9]/g, ""); return new Set([...plain].slice(1).map((letter, index) => plain[index]! + letter)); };
/** The names most like the wanted one, by the pairs of letters they share. */
export function closest(wanted: string, names: string[], count = 5): string[] {
  const own = pairs(wanted);
  return names.map((name) => { const its = pairs(name); return { name, score: (2 * [...own].filter((pair) => its.has(pair)).length) / (own.size + its.size || 1) }; })
    .filter(({ score }) => score >= 0.35).sort((a, b) => b.score - a.score).slice(0, count).map(({ name }) => name);
}

/** The model as OpenCode wants it, or an error that names what there is. */
export function pickModel(models: Json[], current: Json, wanted?: string, effort?: string): Json {
  const name = (model: Json) => `${model.providerID}/${model.id}`;
  const own = current && name(current);
  if (wanted === undefined && (effort === undefined || !own)) throw new Error("Give a model as provider/model, an effort, or both");
  const found = models.find((model) => name(model) === (wanted ?? own));
  if (found === undefined) {
    const near = closest(wanted ?? own, models.map(name));
    throw new Error(`No model is called ${wanted ?? own}. ${near.length > 0 ? `Close matches: ${near.join(", ")}` : `Providers here: ${[...new Set(models.map((model) => model.providerID))].join(", ")}`}`);
  }
  const efforts: string[] = (found.variants ?? []).map((each: Json) => each.id);
  if (effort !== undefined && effort !== "default" && !efforts.includes(effort)) throw new Error(efforts.length > 0 ? `${name(found)} has these efforts: ${efforts.join(", ")}` : `${name(found)} has no efforts to choose from`);
  return { providerID: found.providerID, id: found.id, ...(effort === undefined || effort === "default" ? {} : { variant: effort }) };
}

const SCANNED = 60;
const SHOWN = 15;
const wordsOf = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean);
/** The part of `body` around the first word, or null unless it has them all. */
export function snippet(body: string, words: string[]): string | null {
  const plain = body.replace(/\s+/g, " ").trim();
  const low = plain.toLowerCase();
  if (words.length === 0 || !words.every((word) => low.includes(word))) return null;
  const at = low.indexOf(words[0]!);
  return `${at > 80 ? "…" : ""}${plain.slice(Math.max(0, at - 80), at + 120)}${at + 120 < plain.length ? "…" : ""}`;
}

/**
 * OpenCode offers other programs only a search of titles; its full search is a tool that is off unless the user turns it on.
 * So every title is searched there, and the newest sessions' messages from the user are read from here. What agents said is
 * left out, since it can only be had with the output of every tool they ran.
 */
export async function searchOn(computer: Computer, query: string, signal?: AbortSignal): Promise<string[]> {
  const words = wordsOf(query);
  const longest = words.toSorted((a, b) => b.length - a.length)[0]!;
  const list = async (more: string): Promise<Json[]> => (await ask(computer, "GET", `/api/session?parentID=null&order=desc${more}`))?.data ?? [];
  const [newest, titled] = await Promise.all([list(`&limit=${SCANNED}`), list(`&limit=200&search=${encodeURIComponent(longest)}`)]);
  const hits = new Map<string, { session: Json; lines: string[] }>();
  for (const session of [...newest, ...titled]) if (snippet(session.title ?? "", words) !== null) hits.set(session.id, { session, lines: [] });
  let unread = 0;
  const queue = [...newest];
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let session = queue.shift(); session !== undefined && !signal?.aborted; session = queue.shift()) {
      const page = await ask(computer, "GET", `/api/session/${encodeURIComponent(session.id)}/message?type=user&limit=200&order=desc`).catch(() => { unread++; return null; });
      const lines = (page?.data ?? []).flatMap((message: Json) => snippet(message.text ?? "", words) ?? []).slice(0, 2);
      if (lines.length > 0) hits.set(session.id, { session, lines });
    }
  }));
  const found = [...hits.values()].sort((a, b) => (b.session.time?.updated ?? 0) - (a.session.time?.updated ?? 0));
  return [
    ...found.slice(0, SHOWN).map(({ session, lines }) => [`${session.id}  ${session.title}  (${session.location?.directory})${session.time?.archived ? "  closed" : ""}`, ...lines.map((line) => `    ${line}`)].join("\n")),
    ...(found.length > SHOWN ? [`${found.length - SHOWN} more; use more words to narrow it`] : []),
    ...(unread > 0 ? [`${unread} sessions could not be read`] : []),
  ];
}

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
