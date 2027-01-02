// The Auto-compact limit. OpenCode compacts once a conversation reaches a model's input limit less a buffer, and Antigravity
// and Vibe are models of its own too, so a lower input limit holds for every provider, and also in the middle of a turn.
// Its background summaries start ahead of the same limit.
type Json = any;

/** In thousands of tokens. Below the least, the instructions and tools alone would fill it. */
export const COMPACT_K = { least: 20, most: 10_000, usual: 400 };

const ROOM = 16_000;
/** Where OpenCode compacts a window, with the `compaction.buffer` of its config. */
function startOf(window: number, buffer: unknown): number {
  const share = typeof buffer === "string" ? Number.parseFloat(buffer) : NaN;
  if (share >= 0 && share < 100) return window - Math.round((window * share) / 100);
  if (typeof buffer === "number" && buffer >= 0 && buffer < window) return window - buffer;
  return window - Math.max(Math.floor(window * 0.15), window >= 2 * ROOM ? ROOM : 0);
}

/** The input limit that makes OpenCode compact at `tokens`, or nothing when the model gets there earlier by itself. */
export function inputFor(tokens: number, limit: { context?: number; input?: number }, buffer?: unknown): number | undefined {
  const { context, input } = limit;
  const window = context && input ? Math.min(context, input) : input || context || Infinity;
  if (window !== Infinity && startOf(window, buffer) <= tokens) return undefined;
  let [low, high] = [tokens, Math.min(window, tokens * 10_000)];
  while (high - low > 1) { const middle = Math.floor((low + high) / 2); if (startOf(middle, buffer) < tokens) low = middle; else high = middle; }
  return high;
}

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
      // The context wheel goes by `context`, and would otherwise stand at 40% when a model of 1M compacts at 400k.
      if (input !== undefined) editor.update(model.providerID, model.id, (each: Json) => { each.limit = { ...each.limit, input, context: input }; });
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
