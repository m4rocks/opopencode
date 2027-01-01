import { type Ran, run } from "./run.ts";

type Json = any;
export type Kind = "pr" | "issue";
export type State = "open" | "closed" | "merged" | "all";
export type Method = "merge" | "squash" | "rebase";
export type Act =
  | { do: "merge"; method: Method; head: string }
  /** No method turns it off. */
  | { do: "auto"; method: Method | null; head: string }
  | { do: "close"; notPlanned?: boolean }
  | { do: "reopen" }
  | { do: "review"; verdict: "approve" | "changes"; body: string; head: string }
  | { do: "rerun"; head: string };
type Runner = (args: string[], options: { cwd: string; input?: string; timeout: number; env: NodeJS.ProcessEnv }) => Promise<Ran>;

const DIFF_LIMIT = 500_000;
const THREADS = `query($owner:String!,$name:String!,$number:Int!){viewer{login} repository(owner:$owner,name:$name){
  mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed autoMergeAllowed viewerDefaultMergeMethod viewerPermission
  item:issueOrPullRequest(number:$number){
    ... on Issue{viewerCanClose viewerCanReopen}
    ... on PullRequest{viewerCanClose viewerCanReopen viewerCanEnableAutoMerge reviewThreads(first:100){totalCount nodes{
      id isResolved isOutdated path line originalLine comments(first:50){totalCount nodes{id author{login} body createdAt pullRequestReview{id}}}}}}}}}`;

/** The GitHub calls of one folder. `runner` is `gh` itself but in tests. */
export function github(cwd: string, runner: Runner = (args, options) => run("gh", args, options)) {
  const env = { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1", GH_NO_UPDATE_NOTIFIER: "1" };

  async function gh(args: string[], options: { input?: string; writes?: boolean } = {}): Promise<string> {
    const ran = await runner(args, { cwd, env, input: options.input, timeout: options.writes ? 120_000 : 30_000 }).catch((error) => {
      // A folder that is gone gives ENOENT too, and naming gh alone would mislead.
      throw error?.code === "ENOENT" ? new Error("GitHub CLI (gh) couldn't start. Check that it is installed and that this folder still exists.") : error;
    });
    if (ran.timedOut) throw new Error(options.writes ? "GitHub didn't answer in time. Refresh to see whether it went through before you try again." : "GitHub didn't answer in time. Try again.");
    if (ran.code !== 0) throw new Error((ran.stderr || ran.stdout).trim() || `gh exited with ${ran.code}`);
    return ran.stdout;
  }
  const json = async (args: string[]): Promise<Json> => {
    const text = await gh(args);
    try { return JSON.parse(text); } catch { throw new Error("GitHub's answer was too large or unreadable."); }
  };
  const view = (kind: Kind, number: number, fields: string) => json([kindOf(kind), "view", numberOf(number), "--json", fields]);

  return {
    async list(kind: Kind, search = "", state: State = "open", limit = 40): Promise<Json[]> {
      kindOf(kind);
      if (!["open", "closed", "merged", "all"].includes(state) || (kind === "issue" && state === "merged")) throw new Error("Unknown filter");
      const fields = kind === "pr" ? "number,title,author,state,updatedAt,isDraft,reviewDecision,headRefName,labels,url" : "number,title,author,state,updatedAt,labels,url";
      // A state typed into the search wins over the filter. gh counts merged pull requests as closed ones.
      const query = [search.trim(), kind === "pr" && state === "closed" ? "is:unmerged" : ""].filter(Boolean).join(" ");
      return json([kind, "list", "--state", /\b(is|state):(open|closed|merged|unmerged)\b/.test(search) ? "all" : state, "--limit", String(Math.min(200, Math.max(1, Math.trunc(limit) || 40))), "--json", fields, ...(query === "" ? [] : [`--search=${query}`])]);
    },

    async item(kind: Kind, number: number): Promise<Json> {
      const shared = "number,title,body,author,state,url,comments,labels,createdAt,updatedAt";
      const item = await view(kind, number, kind === "pr" ? `${shared},reviews,files,statusCheckRollup,mergeable,mergeStateStatus,reviewDecision,autoMergeRequest,isDraft,headRefName,baseRefName,headRefOid` : shared);
      const { host, owner, name } = repoOf(item.url);
      const more = (await json(["api", "graphql", "--hostname", host, "-f", `query=${THREADS}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`])).data;
      const { item: viewed, ...repo } = more.repository;
      const { reviewThreads, ...can } = viewed;
      return { ...item, kind, viewer: more.viewer.login, repo, ...can, threads: reviewThreads?.nodes ?? [], threadCount: reviewThreads?.totalCount ?? 0 };
    },

    /** The changes as one patch, cut between files when it is too long to show. */
    async diff(number: number): Promise<{ text: string; cut: boolean }> {
      const text = await gh(["pr", "diff", numberOf(number), "--color", "never"]);
      if (text.length <= DIFF_LIMIT) return { text, cut: false };
      const end = text.lastIndexOf("\ndiff --git ", DIFF_LIMIT);
      return { text: text.slice(0, end > 0 ? end + 1 : DIFF_LIMIT), cut: true };
    },

    async comment(kind: Kind, number: number, body: string): Promise<void> {
      if (body.trim() === "") throw new Error("Write a comment first");
      await gh([kindOf(kind), "comment", numberOf(number), "--body-file", "-"], { input: body, writes: true });
    },

    /** Changes an issue or pull request. What it says back is for the user; empty when there is nothing to add. */
    async act(kind: Kind, number: number, act: Act): Promise<string> {
      const id = numberOf(number);
      const write = (args: string[], input?: string) => gh(args, { writes: true, input });
      if (act.do === "close") await write([kindOf(kind), "close", id, ...(kind === "issue" ? ["--reason", act.notPlanned ? "not planned" : "completed"] : [])]);
      else if (act.do === "reopen") await write([kindOf(kind), "reopen", id]);
      else if (kind !== "pr") throw new Error("Only a pull request can do that");
      else if (act.do === "auto" && act.method === null) await write(["pr", "merge", id, "--disable-auto"]);
      else {
        if (!/^[0-9a-f]{40,64}$/.test(act.head)) throw new Error("The commit this is about is missing. Refresh and try again.");
        // `head` is the commit the user looked at, so nothing pushed since is merged or approved unseen.
        if (act.do === "merge" || act.do === "auto") {
          if (!["merge", "squash", "rebase"].includes(act.method!)) throw new Error("Unknown way to merge");
          await write(["pr", "merge", id, `--${act.method}`, "--match-head-commit", act.head, ...(act.do === "auto" ? ["--auto"] : [])]);
        } else if (act.do === "review") {
          if (!["approve", "changes"].includes(act.verdict)) throw new Error("Unknown review");
          if (act.verdict === "changes" && act.body.trim() === "") throw new Error("Say what should change first");
          const { host, owner, name } = repoOf((await view("pr", number, "url")).url);
          await write(["api", "--hostname", host, "--method", "POST", `repos/${owner}/${name}/pulls/${id}/reviews`, "--input", "-"],
            JSON.stringify({ event: act.verdict === "approve" ? "APPROVE" : "REQUEST_CHANGES", body: act.body, commit_id: act.head }));
        } else if (act.do === "rerun") return rerun(number, act.head);
        else throw new Error("Unknown action");
      }
      return "";
    },
  };

  async function rerun(number: number, head: string): Promise<string> {
    const { host, owner, name } = repoOf((await view("pr", number, "url")).url);
    const repo = ["--repo", `${host}/${owner}/${name}`];
    const runs: Json[] = await json(["run", "list", ...repo, "--commit", head, "--limit", "100", "--json", "databaseId,conclusion"]);
    const failed = runs.filter((each) => ["failure", "cancelled", "timed_out", "startup_failure"].includes(each.conclusion));
    if (failed.length === 0) throw new Error("No failed GitHub Actions run to start again");
    const errors: string[] = [];
    // One run GitHub won't start again doesn't hold back the others.
    for (const each of failed) await gh(["run", "rerun", String(each.databaseId), "--failed", ...repo], { writes: true }).catch((error) => errors.push(error.message));
    if (errors.length === failed.length) throw new Error(errors[0]);
    return errors.length > 0 ? `Started ${failed.length - errors.length} of ${failed.length} runs again. ${errors[0]}` : "Started the failed checks again";
  }
}

// These come from the page and become arguments of gh.
function kindOf(kind: Kind): Kind {
  if (kind !== "pr" && kind !== "issue") throw new Error("Unknown kind");
  return kind;
}
function numberOf(number: number): string {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error("Unknown number");
  return String(number);
}

/** The repository gh picked for this folder, read from an item's own address. */
export function repoOf(url: string): { host: string; owner: string; name: string } {
  const { host, pathname } = new URL(url);
  const [, owner, name] = pathname.split("/");
  if (!owner || !name) throw new Error(`Not a GitHub address: ${url}`);
  return { host, owner, name };
}

export const list = (cwd: string, kind: Kind, search: string, state?: State, limit?: number) => github(cwd).list(kind, search, state, limit);
export const item = (cwd: string, kind: Kind, number: number) => github(cwd).item(kind, number);
export const diff = (cwd: string, number: number) => github(cwd).diff(number);
export const comment = (cwd: string, kind: Kind, number: number, body: string) => github(cwd).comment(kind, number, body);
export const act = (cwd: string, kind: Kind, number: number, what: Act) => github(cwd).act(kind, number, what);
