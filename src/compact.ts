// The Auto-compact limit. OpenCode compacts once a conversation reaches a model's input limit less a buffer, and Antigravity
// and Vibe are models of its own too, so a lower input limit holds for every provider, and also in the middle of a turn.
import { blood } from "./core.ts";

type Json = any;

/** The input limit that makes OpenCode compact at `tokens`, or nothing when the model gets there earlier by itself. */
export const inputFor = (tokens: number, limit: { context?: number; input?: number }, buffer?: unknown): number | undefined => blood("chat.inputFor", [tokens, limit, buffer ?? null]) ?? undefined;

/** A value in OpenCode's answer about its config: one entry per file, and a later one wins. */
export const lastOf = (config: Json, pick: (info: Json) => unknown): unknown => (Array.isArray(config) ? config : []).map((each) => pick(each?.info ?? {})).findLast((each) => each !== undefined);
export const bufferIn = (config: Json): unknown => lastOf(config, (info) => info.compaction?.buffer);

const listeners: Set<() => Promise<unknown>> = ((globalThis as Json).__opopencode_compact ??= new Set());
/** The limit changed: every open project folder has models of its own to change. */
export const relimit = async () => { await Promise.allSettled([...listeners].map((each) => each())); };

/** Puts the limit on every model. `config` asks OpenCode for its settings, which it can only answer once the plugin is loaded. */
export async function limitModels(ctx: Json, compactAt: () => Promise<number | null>, config: () => Promise<Json>): Promise<() => void> {
  let [limit, room]: [number | null, unknown] = [await compactAt(), undefined];
  await ctx.model.transform((editor: Json) => {
    if (limit === null) return;
    for (const model of editor.list()) {
      const input = inputFor(limit * 1000, model.limit ?? {}, room);
      if (input !== undefined) editor.update(model.providerID, model.id, (each: Json) => { each.limit = { ...each.limit, input }; });
    }
  });
  let turn = 0;
  let live = true;
  const follow = async () => {
    const mine = ++turn;
    const [at, found] = [await compactAt(), await config().catch(() => null)];
    // An answer that comes after a later one is out of date.
    if (mine !== turn || !live) return;
    limit = at;
    if (found !== null) room = bufferIn(found);
    await ctx.model.reload();
  };
  listeners.add(follow);
  void follow().catch(() => {});
  void (async () => {
    for await (const _ of ctx.event.subscribe({ types: ["config.updated"] })) {
      if (!live) return;
      void follow().catch(() => {});
    }
  })().catch(() => {});
  return () => { live = false; listeners.delete(follow); };
}
