// "Check before done": an agent that changed code and ran no check since is asked to, once, before the chat goes idle.
type Json = any;
type Own = (method: string, path: string) => Promise<Json>;

const EDITS = new Set(["edit", "write", "patch"]);
/** How Antigravity's and Vibe's own edits are called when OpenCode has no card for them. */
const THEIRS = /^agent_(?!mcp_).*(edit|write|replace|create|delete|move)/i;
/** Nothing runs on these. */
const PROSE = /\.(md|rst|adoc)$/i;
/** What may stand before the program itself. */
const BEFORE = /^(?:["'(]|\w+=\S*\s|(?:npx|bunx|uvx|env|time|sudo|(?:npm|pnpm|yarn|bun) (?:exec|dlx|x)|(?:uv|poetry|pdm|hatch) run|bundle exec|python[\d.]* -m|(?:ba|z)?sh)\s+(?:-\S+\s+)*)\s*/;
const CHECKER = /^(?:tsc|vue-tsc|vitest|jest|mocha|ava|playwright|pytest|unittest|mypy|pyright|ruff|flake8|pylint|tox|nox|eslint|oxlint|biome|rspec|rubocop|phpunit|phpstan|ctest|shellcheck|golangci-lint|swiftlint)(?:\s|$)/;
const RUNNER = /^(?:npm|pnpm|yarn|bun|node|deno|cargo|go|make|just|task|turbo|nx|rake|rails|mix|swift|zig|dotnet|composer|bazel|xcodebuild|(?:\S*\/)?(?:gradlew?|mvnw?))\s(?:.*[\s:-])?(?:tests?|check|checks|lint|type-?check|types|tsc|build|vet|clippy|verify)(?=[\s:'")-]|$)/;
const SCRIPT = /^\S*\/(?:[\w.-]*[_.-])?(?:tests?|check|lint|verify)(?:\.\w+)?(?:\s|$)/;
const MARK = "opopencode_check";

const ASK = `You changed code and ran no check since. Before you finish, run the checks this project has for what you changed (its tests, types or lint), as few as cover it, and fix what your change broke. If it has none, read your diff once instead. Then give the user your whole answer again, with what you checked: they see this as one turn, and this note isn't from them.`;

/** Whether a command runs a check, and not one that only names it, as in `cat test/a.ts`. */
export const checks = (command: string): boolean => command.split(/&&|\|\|?|[;\n]/).some((part) => {
  let rest = part.trim();
  for (let before = ""; before !== rest;) { before = rest; rest = rest.replace(BEFORE, ""); }
  return CHECKER.test(rest) || RUNNER.test(rest) || SCRIPT.test(rest);
});

const isStart = (message: Json) => message.type === "user" || (message.type === "idle" && message.outcome !== undefined && message.outcome !== "succeeded");

/** Whether the turn that is about to end changed code and didn't check it. Read from the chat, so it holds for every provider. */
export function unchecked(messages: Json[]): boolean {
  // What was stopped or failed is over: a late result that wakes the chat doesn't bring it back.
  const start = messages.findLastIndex(isStart);
  if (start === -1) return false;
  const turn = messages.slice(start + 1);
  if (turn.some((message) => message.metadata?.[MARK])) return false;
  let changed = false;
  for (const message of turn) {
    if (message.type !== "assistant") continue;
    let checked = false;
    for (const part of message.content ?? []) {
      if (part.type !== "tool" || part.state?.status !== "completed") continue;
      const input = part.state.input ?? {};
      if (THEIRS.test(part.name)) changed = true;
      else if (EDITS.has(part.name)) {
        const files = part.name === "patch" ? [...String(input.patchText ?? "").matchAll(/^\*\*\* (?:\w+ File|Move to): (.+)$/gm)].map((match) => match[1]!.trim()) : [String(input.path ?? "")];
        changed ||= files.some((file) => !PROSE.test(file));
      } else if (/(^|_)run_check$/.test(part.name) || (part.name === "shell" && checks(String(input.command ?? "")))) { changed = false; checked = true; }
    }
    // Files that a command changed. A check may write some itself.
    if (!checked && message.snapshot?.files?.some((file: string) => !PROSE.test(file))) changed = true;
  }
  return changed;
}

/** The chat since the last prompt, oldest first. The context OpenCode gives starts at the last compaction, which may be later. */
async function sincePrompt(own: Own, sessionID: string): Promise<Json[]> {
  const newest: Json[] = [];
  let query = "order=desc";
  for (let page = 0; page < 20; page++) {
    const { data, cursor } = await own("GET", `/api/session/${encodeURIComponent(sessionID)}/message?limit=100&${query}`);
    newest.push(...data);
    if (data.some(isStart) || !cursor?.next) break;
    query = `cursor=${encodeURIComponent(cursor.next)}`;
  }
  return newest.reverse();
}

/** For OpenCode's hook that runs just before a session goes idle. What it adds runs in the same turn. */
export const checkBeforeDone = (ctx: Json, own: Own, on: () => Promise<boolean>) => async ({ sessionID, background }: Json): Promise<void> => {
  // Work that still runs wakes the session again when it is done.
  if (!(await on()) || background.some((job: Json) => job.sessionID === sessionID)) return;
  const found = await ctx.session.get({ sessionID });
  const session = found?.data ?? found;
  // A subagent reports to an agent that is asked itself, and Plan changes nothing.
  if (session.parentID || session.agent === "plan") return;
  if (unchecked(await sincePrompt(own, sessionID))) await ctx.session.synthetic({ sessionID, text: ASK, description: "Asked the agent to check its work", metadata: { [MARK]: true } });
};
