// "Check before done": an agent that changed code and ran no check since is asked to, once, before the chat goes idle.
type Json = any;

const EDITS = new Set(["edit", "write", "patch"]);
const CHECK = /\b(tests?|check|lint|typecheck|tsc|build|vet|clippy|pytest|jest|vitest|mypy|pyright|ruff|eslint|biome)\b/i;
/** Nothing runs on these. */
const PROSE = /\.(md|mdx|txt|rst|adoc)$/i;
const MARK = "opopencode_check";

const ASK = `You changed code and ran no check since. Before you finish, run the checks this project has for what you changed (its tests, types or lint), as few as cover it, and fix what your change broke. If it has none, read your diff once instead. Then give the user your whole answer again, with what you checked: they see this as one turn, and this note isn't from them.`;

/** Whether the turn that is about to end changed code and didn't check it. Read from the chat, so it holds for every provider. */
export function unchecked(messages: Json[]): boolean {
  const turn = messages.slice(messages.findLastIndex((message) => message.type === "user") + 1);
  if (turn.some((message) => message.metadata?.[MARK])) return false;
  let changed = false;
  for (const part of turn.flatMap((message) => (message.type === "assistant" ? message.content ?? [] : []))) {
    if (part.type !== "tool" || part.state?.status !== "completed") continue;
    const input = part.state.input ?? {};
    if (EDITS.has(part.name)) {
      const files = part.name === "patch" ? [...String(input.patchText ?? "").matchAll(/^\*\*\* (?:\w+ File|Move to): (.+)$/gm)].map((match) => match[1]!.trim()) : [String(input.path ?? "")];
      changed ||= files.some((file) => !PROSE.test(file));
    } else if (part.name === "shell" && CHECK.test(String(input.command ?? ""))) changed = false;
  }
  return changed;
}

/** For OpenCode's hook that runs just before a session goes idle. What it adds runs in the same turn. */
export const checkBeforeDone = (ctx: Json, on: () => Promise<boolean>) => async ({ sessionID, background }: Json): Promise<void> => {
  // Work that still runs wakes the session again when it is done.
  if (!(await on()) || background.some((job: Json) => job.sessionID === sessionID)) return;
  const found = await ctx.session.get({ sessionID });
  const session = found?.data ?? found;
  // A subagent reports to an agent that is asked itself, and Plan changes nothing.
  if (session.parentID || session.agent === "plan") return;
  const messages = await ctx.session.context({ sessionID });
  if (unchecked(messages?.data ?? messages)) await ctx.session.synthetic({ sessionID, text: ASK, description: "Asked the agent to check its work", metadata: { [MARK]: true } });
};
