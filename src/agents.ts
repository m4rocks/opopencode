// Antigravity and Mistral Vibe on OpenCode's own Providers page: connected is on, disconnected is off. The connection is
// OpenCode's, so it counts for every project folder; each folder follows it without a restart.
import { AGY, KINDS, type Offer, offerOf, VIA } from "./acp.ts";

type Json = any;

const METHOD = "cli";
const HELP: Record<string, { url: string; signIn: string }> = {
  [AGY]: { url: "https://antigravity.google/docs/overview/?tab=cli", signIn: "agy" },
  "mistral-vibe": { url: "https://docs.mistral.ai/vibe/code/cli", signIn: "vibe --setup" },
};
/** The `/` names the desktop app has itself. */
const APP_COMMANDS = ["new", "undo", "redo", "compact", "fork", "export", "cd", "open", "terminal", "mcp", "model", "fast", "speed", "connect", "reload", "agent", "btw", "side", "feedback", "rename", "share", "unshare", "github"];

const missing = (error: string | undefined) => error?.includes("could not start") === true;

/** What the Providers page says about a connected agent that can't be used, or nothing. */
export function problemOf(id: string, offer: { models: unknown[]; error?: string }): Json {
  if (offer.models.length > 0) return undefined;
  const { name } = KINDS[id]!;
  const { url, signIn } = HELP[id]!;
  const message = missing(offer.error)
    ? `${name} is not installed. Install it, then run \`${signIn}\` to sign in.`
    : `${name} offered no models (${offer.error ?? "no answer"}). Run \`${signIn}\` to sign in, then connect again.`;
  return { status: "needs_auth", message, url };
}

/** `on(id)`: connected here. `ready` resolves once the connections are known. */
export async function addAgents(ctx: Json, cwd: string, read = offerOf, retryAfter = 30_000) {
  const connected = new Map<string, Json>();
  const offers = new Map<string, Offer>();
  let live = true;

  await ctx.integration.transform((editor: Json) => {
    for (const kind of Object.values(KINDS)) {
      editor.update(kind.id, (integration: Json) => { integration.name = `${kind.name} ${VIA}`; });
      editor.method.update({ integrationID: kind.id, method: { id: METHOD, type: "external", label: VIA } });
    }
  });
  // Connected without models still gets a row, so that it can say why and be disconnected.
  for (const kind of Object.values(KINDS)) await ctx.provider.transform((editor: Json) => {
    const { id, name } = kind;
    if (!connected.has(id)) return;
    editor.add({
      // The message box shows this one before the model, so it is the short name. A connected row shows it too, with its account, named `VIA`, beside it.
      info: { id, name, integrationID: id, activation: "enabled", package: `aisdk:${id}` },
      models: (offers.get(id)?.models ?? []).map(({ id: model, name: title, efforts, context }) => ({
        id: model, modelID: model, providerID: id, type: "chat", family: id, name: title, package: `aisdk:${id}`, settings: {},
        capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] }, variants: efforts.map((effort: string) => ({ id: effort })), time: { released: 0 }, cost: [], status: "active", enabled: true,
        limit: { context, output: 64_000 },
      })),
    });
  });

  const reload = () => ctx.provider.reload();
  // Starting the CLI to ask takes seconds; its models appear once it has answered.
  const look = async (id: string, retries = 2) => {
    const connection = connected.get(id);
    const offer = await read(id, cwd);
    if (!live || connected.get(id) !== connection) return;
    offers.set(id, offer);
    await ctx.integration.connection.status({ integrationID: id, connection, status: problemOf(id, offer) });
    await reload();
    // A CLI can be too slow to answer on a cold start, so one that is there gets asked again.
    if (offer.models.length === 0 && !missing(offer.error) && retries > 0) setTimeout(() => { if (live && connected.get(id) === connection) void look(id, retries - 1).catch(() => {}); }, retryAfter).unref();
  };
  let last: Promise<void> = Promise.resolve();
  const follow = () => (last = last.then(async () => {
    for (const id of Object.keys(KINDS)) {
      const next = await ctx.integration.connection.active(id);
      if (next?.id === connected.get(id)?.id) continue;
      if (next) connected.set(id, next); else connected.delete(id);
      await reload();
      if (next) void look(id).catch(() => {});
    }
  }).catch((error) => console.warn("opopencode: could not follow the agents' connections", error)));

  void (async () => {
    for await (const _ of ctx.event.subscribe({ types: ["credential.updated", "credential.switched"] })) {
      if (!live) return;
      void follow();
    }
  })().catch(() => {});
  const ready = follow();

  // Until now every agent was on unless listed in `agents.off`. Those stay connected; once, for all folders.
  const move = async () => {
    if (await ctx.storage.get("agents.moved")) return;
    const off = new Set((await ctx.storage.get("agents.off")) ?? []);
    const settled = async (id: string) => (await ctx.storage.get("agents.moved")) || (await ctx.integration.connection.active(id));
    for (const id of Object.keys(KINDS)) {
      // One that isn't installed showed nothing, so there is nothing to keep.
      if (off.has(id) || (await settled(id)) || missing((await read(id, cwd)).error)) continue;
      // Asking a CLI can take a minute. Another OpenCode on this computer may have connected it, or the user removed it.
      if (await settled(id)) continue;
      await ctx.integration.connect.external({ integrationID: id, methodID: METHOD });
    }
    await ctx.storage.set("agents.moved", true);
  };
  const shared = globalThis as Json;
  shared.__opopencode_moved ??= move().catch((error) => { delete shared.__opopencode_moved; console.warn("opopencode: could not connect the agents", error); });
  void shared.__opopencode_moved.then(follow);

  return {
    ready,
    on: (id: string) => connected.has(id),
    /**
     * The slash commands of each connected agent, each under its own name unless something else in the menu has it. Two
     * agents may share a name: only the one whose model is picked shows. One that hasn't answered yet is `pending`, so
     * that a slow one doesn't hold back the others.
     */
    async commands() {
      await ready;
      const found = await ctx.command.list();
      const taken = new Set([...APP_COMMANDS, ...(found?.data ?? found).map((command: Json) => command.name)]);
      const kinds = Object.values(KINDS).filter((kind) => connected.has(kind.id));
      return {
        pending: kinds.some((kind) => !offers.has(kind.id)),
        commands: kinds.flatMap((kind) => (offers.get(kind.id)?.commands ?? []).map(({ name, description }) => ({
          provider: kind.id, command: name, name: taken.has(name) ? `${kind.program.replace(/-acp$/, "")}-${name}` : name, description: `${kind.name}: ${description}`,
        }))),
      };
    },
    stop() { live = false; },
  };
}
