// OpenCode's `subagent` tool for the agents that run through ACP. OpenCode's own tool does the work, so its permission,
// its depth limit and its message when the child is done are the same as for its own agents.
import type { Offered } from "./mcp.ts";
import { pickModel } from "./more-tools.ts";
import { effectOf } from "./skills.ts";
import { assert, object, text } from "./tools.ts";

type Json = any;
const SHOWN = 12;

const ABOUT = [
  "Start another agent in a child session, on any model the user has in OpenCode, also of another provider.",
  'It always runs in the background: the call returns its sessionID at once, and a `<background-result kind="subagent">` message reaches you when it is done. Don\'t wait, poll or do its work meanwhile: go on with something else, or end your turn.',
  "A new one knows nothing of this chat, so put all it needs in the prompt.",
].join("\n");

/** The model as OpenCode's tool takes it. These agents can't look one up, so a part of a name answers with those that have it. */
export function modelFor(models: Json[], wanted: string): string {
  const [name, effort, ...more] = wanted.split("#").map((each) => each.trim()) as [string, string | undefined, ...string[]];
  if (more.length > 0) throw new Error(`${wanted} names more than one effort. Write provider/model#effort`);
  const names = models.map((model) => `${model.providerID}/${model.id}`);
  if (!names.includes(name)) {
    const words = name.toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean);
    const near = words.length === 0 ? [] : names.filter((each) => words.every((word) => each.toLowerCase().includes(word)));
    if (near.length > 0) throw new Error(`No model is called ${name}. Those with that in their name: ${near.slice(0, SHOWN).join(", ")}${near.length > SHOWN ? `, and ${near.length - SHOWN} more` : ""}`);
  }
  const { providerID, id, variant } = pickModel(models, null, name, effort || undefined);
  return `${providerID}/${id}${variant ? `#${variant}` : ""}`;
}

/** A plain no comes without words, and an agent told only that it failed would try again. */
const because = (error: Json): never => { throw new Error(error?.error?.feedback || error?.feedback || error?.message || "The user did not allow this subagent"); };

export function subagentTool(ctx: Json): Offered {
  const all = async (domain: Json): Promise<Json[]> => { const found = await domain.list(); return found?.data ?? found; };
  /** What OpenCode's rules for `agent` say about starting each of the agents that can be started. */
  const startable = async (agent: string | undefined) => {
    const agents = await all(ctx.agent);
    const rules = agents.find((each) => each.id === (agent ?? "build"))?.permissions;
    return agents.filter((each) => each.mode !== "primary" && !each.hidden).map((each) => ({ ...each, effect: effectOf(rules, "subagent", each.id) }));
  };
  return {
    name: "subagent", description: ABOUT,
    async describe(agent) {
      const lines = (await startable(agent)).filter((each) => each.effect !== "deny")
        .map((each) => `- ${each.id}: ${(each.description ?? "Only when the user asks for it.").replace(/\s+/g, " ").trim()}`).sort();
      return lines.length === 0 ? ABOUT : `${ABOUT}\nAgents:\n${lines.join("\n")}`;
    },
    input: object({
      agent: text("Which of the agents listed above. A name that is not there is most likely a model: pick a fitting agent, and name the model in `model`"),
      description: text("The task in 3 to 5 words, shown to the user"),
      prompt: text("The task"),
      model: text("Only when the user asked for a certain model: provider/model, or provider/model#effort. With a part of the name, the answer lists the models that have it. Default: the agent's own model, or else yours"),
      sessionID: text("Only to send more to a subagent you started: the sessionID it was given"),
    }, ["agent", "description", "prompt"]),
    async execute(input: Json, call: Json) {
      const own = (await ctx.tool.list()).find((each: Json) => each.id === "subagent");
      if (own === undefined) throw new Error("OpenCode's subagent tool is off");
      const { model, sessionID, ...task } = { ...input, model: input.model?.trim(), sessionID: input.sessionID?.trim() };
      // Models fill in what they leave out with "", which OpenCode takes out only on its own way to the tool.
      const order = { ...task, ...(model ? { model: modelFor(await all(ctx.model), model) } : {}), ...(sessionID ? { sessionID } : {}) };
      // The child goes by OpenCode's rules, which allow most things: under "Ask first" it would do unasked what this agent
      // has to ask for. OpenCode's tool can't carry that. Where its rules ask already, once is enough, and an agent that
      // can't be started it refuses itself.
      const asks = call.metadata?.askFirst && (await startable(call.agent)).find((each) => each.id === input.agent)?.effect === "allow";
      const going = () => { if (call.signal?.aborted) throw new Error("Stopped"); };
      going();
      if (asks) await assert(ctx, call, "subagent", [input.agent], order).catch(because);
      going();
      // The child's progress is in its own session, and ACP has no place for it here.
      return { content: (await own.execute(order, { ...call, progress: async () => {} }).catch(because)).content };
    },
  };
}
