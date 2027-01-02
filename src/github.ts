import { type Ran, run } from "./run.ts";

type Json = any;
export type Kind = "pr" | "issue";
export type State = "open" | "closed" | "merged" | "all";
export type Method = "merge" | "squash" | "rebase";
export type Side = "LEFT" | "RIGHT";
export type Act =
  | { do: "merge"; method: Method; head: string }
  /** No method turns it off. */
  | { do: "auto"; method: Method | null; head: string }
  | { do: "close"; notPlanned?: boolean }
  | { do: "reopen" }
  | { do: "review"; verdict: "approve" | "changes"; body: string; head: string }
  | { do: "rerun"; head: string }
  | { do: "edit"; title?: string; body?: string }
  | { do: "labels"; names: string[] }
  | { do: "assignees"; logins: string[] }
  | { do: "reviewers"; add: string[]; remove: string[] }
  | { do: "draft"; on: boolean; id: string }
  | { do: "updateBranch"; head: string }
  | { do: "reply"; thread: string; body: string }
  | { do: "resolve"; thread: string; on: boolean }
  | { do: "line"; path: string; line: number; side?: Side; startLine?: number; startSide?: Side; body: string; head: string }
  | { do: "create"; title: string; body: string; head?: string; base?: string; draft?: boolean; labels?: string[]; assignees?: string[] };
type Runner = (args: string[], options: { cwd: string; input?: string; timeout: number; env: NodeJS.ProcessEnv }) => Promise<Ran>;

const DIFF_LIMIT = 500_000;
const THREADS = `query($owner:String!,$name:String!,$number:Int!){viewer{login} repository(owner:$owner,name:$name){
  mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed autoMergeAllowed viewerDefaultMergeMethod viewerPermission
  isPrivate hasIssuesEnabled defaultBranchRef{name}
  item:issueOrPullRequest(number:$number){
    ... on Issue{id locked viewerCanUpdate viewerCanClose viewerCanReopen assignees(first:20){nodes{login}}}
    ... on PullRequest{id locked viewerCanUpdate viewerCanClose viewerCanReopen viewerCanEnableAutoMerge viewerCanUpdateBranch assignees(first:20){nodes{login}}
      reviewRequests(first:20){nodes{requestedReviewer{... on User{login} ... on Team{name}}}}
      reviewThreads(first:100){totalCount nodes{
        id isResolved isOutdated viewerCanResolve viewerCanUnresolve viewerCanReply path line originalLine comments(first:50){totalCount nodes{id author{login} body createdAt pullRequestReview{id}}}}}}}}}`;
const CHOICES = `query($owner:String!,$name:String!){viewer{login} repository(owner:$owner,name:$name){
  id nameWithOwner url isPrivate hasIssuesEnabled viewerPermission defaultBranchRef{name}
  labels(first:100,orderBy:{field:NAME,direction:ASC}){nodes{name color}}
  assignableUsers(first:100){nodes{login}}
  refs(refPrefix:"refs/heads/",first:100,orderBy:{field:ALPHABETICAL,direction:ASC}){nodes{name}}
}}`;

/** GitHub's own words, made plain when they mean the CLI is missing a sign-in, a repository or a right. */
function explain(raw: string): string {
  const trimmed = raw.trim();
  let text = trimmed;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      const errors = Array.isArray(parsed?.errors) ? parsed.errors.map((error: Json) => error?.message).filter(Boolean).join("; ") : "";
      if (errors) text = errors;
      else if (typeof parsed?.message === "string" && parsed.message) text = parsed.message;
    } catch {}
  }
  const lower = text.toLowerCase();
  if (/gh auth login|not logged into any github hosts|bad credentials|http 401|requires authentication|authentication token|unauthorized/.test(lower)) {
    return "GitHub CLI (gh) isn't signed in. Run `gh auth login` in a terminal, then try again.";
  }
  if (/not a git repository|none of the git remotes|no git remotes|not a github repository|no git remote/.test(lower)) {
    return `This folder isn't a GitHub repository. ${text}`;
  }
  if (/http 403|forbidden|resource not accessible|must have .* (?:access|rights|permission)|not have .* (?:access|rights|permission)|only .* access|permission|not authorized|insufficient|read-only|must be a collaborator/.test(lower)) {
    return `GitHub refused: ${text}. Your account doesn't have permission to do that here.`;
  }
  return text || "gh failed";
}

/** The GitHub calls of one folder. `runner` is `gh` itself but in tests. */
export function github(cwd: string, runner: Runner = (args, options) => run("gh", args, options)) {
  const env = { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1", GH_NO_UPDATE_NOTIFIER: "1" };

  async function gh(args: string[], options: { input?: string; writes?: boolean } = {}): Promise<string> {
    const ran = await runner(args, { cwd, env, input: options.input, timeout: options.writes ? 120_000 : 30_000 }).catch((error) => {
      // A folder that is gone gives ENOENT too, and naming gh alone would mislead.
      if (error?.code === "ENOENT") throw new Error("The GitHub CLI (gh) couldn't start. Check that it is installed and on PATH and that this folder still exists, then run `gh auth login`.");
      throw error;
    });
    if (ran.timedOut) throw new Error(options.writes ? "GitHub didn't answer in time. Refresh to see whether it went through before you try again." : "GitHub didn't answer in time. Try again.");
    if (ran.code !== 0) throw new Error(explain((ran.stderr || ran.stdout).trim() || `gh exited with ${ran.code}`));
    return ran.stdout;
  }
  const parse = (text: string): Json => {
    try { return JSON.parse(text); } catch { throw new Error("GitHub's answer was too large or unreadable."); }
  };
  const json = async (args: string[]): Promise<Json> => parse(await gh(args));
  const view = (kind: Kind, number: number, fields: string) => json([kindOf(kind), "view", numberOf(number), "--json", fields]);

  /** GraphQL text goes in on stdin, so user-written words never meet a command line. */
  async function gql(host: string, query: string, variables: Json, writes = false): Promise<Json> {
    const text = await gh(["api", "graphql", "--hostname", host, "--input", "-"], { input: JSON.stringify({ query, variables }), writes });
    const answer = parse(text);
    const errors = Array.isArray(answer?.errors) ? answer.errors.map((error: Json) => error?.message).filter(Boolean).join("; ") : "";
    if (errors) throw new Error(explain(errors));
    return answer?.data ?? null;
  }

  async function rest(host: string, method: string, path: string, body?: Json): Promise<Json> {
    const writes = method !== "GET";
    const args = ["api", "--hostname", host, ...(method === "GET" ? [] : ["--method", method]), path, ...(body === undefined ? [] : ["--input", "-"])];
    const text = await gh(args, { ...(body === undefined ? {} : { input: JSON.stringify(body) }), writes });
    return text.trim() === "" ? null : parse(text);
  }

  const repoFor = async (kind: Kind, number: number) => repoOf((await view(kind, number, "url")).url);
  const currentRepo = async () => {
    const info = await json(["repo", "view", "--json", "nameWithOwner,url"]);
    if (typeof info?.url !== "string") throw new Error("GitHub didn't say which repository this folder is.");
    return repoOf(info.url);
  };

  return {
    async list(kind: Kind, search = "", state: State = "open", limit = 40): Promise<Json[]> {
      kindOf(kind);
      if (!["open", "closed", "merged", "all"].includes(state) || (kind === "issue" && state === "merged")) throw new Error("Unknown filter");
      const fields = kind === "pr" ? "number,title,author,state,updatedAt,isDraft,reviewDecision,headRefName,labels,url" : "number,title,author,state,updatedAt,labels,url";
      // A state typed into the search wins over the filter. gh counts merged pull requests as closed ones.
      const query = [search.trim(), kind === "pr" && state === "closed" ? "is:unmerged" : ""].filter(Boolean).join(" ");
      const ask = (wanted: string) => json([kind, "list", "--state", /\b(is|state):(open|closed|merged|unmerged)\b/.test(search) ? "all" : state, "--limit", String(Math.min(200, Math.max(1, Math.trunc(limit) || 40))), "--json", wanted, ...(query === "" ? [] : [`--search=${query}`])]);
      // Comments and checks make a heavy question, which a very large repository or a narrow token may refuse. The list matters more.
      const rows: Json[] = await ask(`${fields},comments${kind === "pr" ? ",statusCheckRollup" : ""}`).catch(() => ask(fields));
      // The page only counts the comments, so their words don't cross the bridge.
      return rows.map(({ comments, ...row }: Json) => (comments ? { ...row, commentCount: comments.length } : row));
    },

    async item(kind: Kind, number: number): Promise<Json> {
      const shared = "number,title,body,author,state,url,comments,labels,createdAt,updatedAt";
      const item = await view(kind, number, kind === "pr" ? `${shared},reviews,files,statusCheckRollup,mergeable,mergeStateStatus,reviewDecision,autoMergeRequest,isDraft,headRefName,baseRefName,headRefOid,commits` : shared);
      const { host, owner, name } = repoOf(item.url);
      const data = await gql(host, THREADS, { owner, name, number });
      const more = data?.repository;
      if (!more?.item) throw new Error("GitHub didn't say what #" + number + " is.");
      const { item: viewed, ...repo } = more;
      const { reviewThreads, reviewRequests, assignees, ...can } = viewed;
      return {
        ...item, kind, viewer: data.viewer?.login ?? item.viewer ?? "", repo, ...can,
        assignees: (assignees?.nodes ?? []).map((user: Json) => ({ login: user.login })),
        requested: (reviewRequests?.nodes ?? []).map((node: Json) => node.requestedReviewer?.login ?? node.requestedReviewer?.name).filter(Boolean),
        threads: reviewThreads?.nodes ?? [], threadCount: reviewThreads?.totalCount ?? 0,
      };
    },

    /** The labels, people and branches this repository offers, and what the viewer may do with them. */
    async choices(kind: Kind): Promise<Json> {
      kindOf(kind);
      const { host, owner, name } = await currentRepo();
      const data = await gql(host, CHOICES, { owner, name });
      const repo = data?.repository;
      if (!repo) throw new Error("GitHub didn't return this repository's choices.");
      return {
        viewer: data.viewer?.login ?? "",
        repo: {
          host, owner, name, id: repo.id, url: repo.url, isPrivate: repo.isPrivate === true,
          hasIssuesEnabled: repo.hasIssuesEnabled !== false, viewerPermission: repo.viewerPermission ?? "",
          defaultBranch: repo.defaultBranchRef?.name ?? "",
        },
        labels: (repo.labels?.nodes ?? []).map((label: Json) => ({ name: label.name, color: label.color })),
        people: (repo.assignableUsers?.nodes ?? []).map((user: Json) => ({ login: user.login })),
        branches: (repo.refs?.nodes ?? []).map((ref: Json) => ref.name),
      };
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
      kindOf(kind);
      if (act?.do === "create") return create(kind, act);
      const id = numberOf(number);
      const write = (args: string[], input?: string) => gh(args, { writes: true, input });
      if (act.do === "close") await write([kindOf(kind), "close", id, ...(kind === "issue" ? ["--reason", act.notPlanned ? "not planned" : "completed"] : [])]);
      else if (act.do === "reopen") await write([kindOf(kind), "reopen", id]);
      else if (act.do === "edit") {
        const fields: Json = {};
        if (act.title !== undefined) {
          if (typeof act.title !== "string" || act.title.trim() === "") throw new Error("Write a title first");
          fields.title = act.title.trim();
        }
        if (act.body !== undefined) {
          if (typeof act.body !== "string") throw new Error("The body must be text");
          fields.body = act.body;
        }
        if (Object.keys(fields).length === 0) throw new Error("Nothing to change");
        const { host, owner, name } = await repoFor(kind, number);
        await rest(host, "PATCH", `repos/${owner}/${name}/issues/${id}`, fields);
      } else if (act.do === "labels") {
        const names = listOf(act.names, "labels");
        const { host, owner, name } = await repoFor(kind, number);
        await rest(host, "PATCH", `repos/${owner}/${name}/issues/${id}`, { labels: names });
      } else if (act.do === "assignees") {
        const logins = listOf(act.logins, "assignees", 10);
        const { host, owner, name } = await repoFor(kind, number);
        await rest(host, "PATCH", `repos/${owner}/${name}/issues/${id}`, { assignees: logins });
      } else if (act.do === "reviewers") {
        if (kind !== "pr") throw new Error("Only a pull request can do that");
        const add = listOf(act.add, "reviewers");
        const remove = listOf(act.remove, "reviewers");
        if (add.length === 0 && remove.length === 0) throw new Error("Pick a reviewer first");
        const { host, owner, name } = await repoFor("pr", number);
        if (add.length > 0) await rest(host, "POST", `repos/${owner}/${name}/pulls/${id}/requested_reviewers`, { reviewers: add });
        if (remove.length > 0) await rest(host, "DELETE", `repos/${owner}/${name}/pulls/${id}/requested_reviewers`, { reviewers: remove });
      } else if (act.do === "draft") {
        if (kind !== "pr") throw new Error("Only a pull request can do that");
        if (typeof act.on !== "boolean") throw new Error("Say whether it should be a draft");
        const prId = idOf(act.id, "The pull request's id");
        const { host } = await repoFor("pr", number);
        const mutation = act.on ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
        await gql(host, `mutation($id:ID!){${mutation}(input:{pullRequestId:$id}){pullRequest{id}}}`, { id: prId }, true);
        return act.on ? "Converted to draft" : "Marked ready for review";
      } else if (act.do === "updateBranch") {
        if (kind !== "pr") throw new Error("Only a pull request can do that");
        const head = headOf(act.head);
        const { host, owner, name } = await repoFor("pr", number);
        await rest(host, "PUT", `repos/${owner}/${name}/pulls/${id}/update-branch`, { expected_head_sha: head });
        return "Updating the branch";
      } else if (act.do === "reply") {
        if (kind !== "pr") throw new Error("Only a pull request can do that");
        const thread = idOf(act.thread, "The review thread");
        const body = bodyOf(act.body, "Write a reply first");
        const { host } = await repoFor("pr", number);
        await gql(host, "mutation($thread:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$thread,body:$body}){comment{id}}}", { thread, body }, true);
      } else if (act.do === "resolve") {
        if (kind !== "pr") throw new Error("Only a pull request can do that");
        const thread = idOf(act.thread, "The review thread");
        if (typeof act.on !== "boolean") throw new Error("Say whether to resolve the thread");
        const { host } = await repoFor("pr", number);
        const mutation = act.on ? "resolveReviewThread" : "unresolveReviewThread";
        await gql(host, `mutation($thread:ID!){${mutation}(input:{threadId:$thread}){thread{id}}}`, { thread }, true);
      } else if (act.do === "line") {
        if (kind !== "pr") throw new Error("Only a pull request can do that");
        if (typeof act.path !== "string" || act.path.trim() === "" || /[\0\r\n]/.test(act.path)) throw new Error("Which file is missing. Refresh and try again.");
        const body = bodyOf(act.body, "Write a comment first");
        const head = headOf(act.head);
        const line = lineOf(act.line);
        const side = sideOf(act.side, "RIGHT");
        const range: Json = {};
        if (act.startLine !== undefined) {
          const startLine = lineOf(act.startLine);
          const startSide = sideOf(act.startSide, side);
          if (startLine > line) throw new Error("The range must start before it ends");
          if (startLine < line) { range.start_line = startLine; range.start_side = startSide; }
        }
        const { host, owner, name } = await repoFor("pr", number);
        await rest(host, "POST", `repos/${owner}/${name}/pulls/${id}/comments`, { path: act.path, line, side, body, commit_id: head, ...range });
        return range.start_line ? `Commented on lines ${range.start_line}–${line}` : `Commented on line ${line}`;
      } else if (kind !== "pr") throw new Error("Only a pull request can do that");
      else if (act.do === "auto" && act.method === null) await write(["pr", "merge", id, "--disable-auto"]);
      else {
        if (act.do === "merge" || act.do === "auto") {
          if (!["merge", "squash", "rebase"].includes(act.method!)) throw new Error("Unknown way to merge");
          const head = headOf(act.head);
          // `head` is the commit the user looked at, so nothing pushed since is merged or approved unseen.
          await write(["pr", "merge", id, `--${act.method}`, "--match-head-commit", head, ...(act.do === "auto" ? ["--auto"] : [])]);
        } else if (act.do === "review") {
          if (!["approve", "changes"].includes(act.verdict)) throw new Error("Unknown review");
          if (typeof act.body !== "string") throw new Error("The review body must be text");
          if (act.verdict === "changes" && act.body.trim() === "") throw new Error("Say what should change first");
          const head = headOf(act.head);
          const { host, owner, name } = await repoFor("pr", number);
          await rest(host, "POST", `repos/${owner}/${name}/pulls/${id}/reviews`, { event: act.verdict === "approve" ? "APPROVE" : "REQUEST_CHANGES", body: act.body, commit_id: head });
        } else if (act.do === "rerun") return rerun(number, headOf(act.head));
        else throw new Error("Unknown action");
      }
      return "";
    },
  };

  async function create(kind: Kind, act: Extract<Act, { do: "create" }>): Promise<string> {
    const title = typeof act.title === "string" ? act.title.trim() : "";
    if (title === "") throw new Error(kind === "pr" ? "Write a pull request title first" : "Write an issue title first");
    if (typeof act.body !== "string") throw new Error("The body must be text");
    const labels = act.labels === undefined ? [] : listOf(act.labels, "labels");
    const assignees = act.assignees === undefined ? [] : listOf(act.assignees, "assignees", 10);
    const head = typeof act.head === "string" ? act.head.trim() : "";
    const base = typeof act.base === "string" ? act.base.trim() : "";
    if (kind === "pr") {
      if (head === "") throw new Error("Choose a branch to open the pull request from");
      if (base === "") throw new Error("Choose the branch to merge into");
      if (head === base) throw new Error("Choose two different branches");
    }
    const { host, owner, name } = await currentRepo();
    if (kind === "issue") {
      const made = await rest(host, "POST", `repos/${owner}/${name}/issues`, { title, body: act.body, ...(labels.length > 0 ? { labels } : {}), ...(assignees.length > 0 ? { assignees } : {}) });
      if (!Number.isSafeInteger(made?.number)) throw new Error("GitHub didn't say which issue it opened.");
      return `Opened issue #${made.number}`;
    }
    const made = await rest(host, "POST", `repos/${owner}/${name}/pulls`, { title, body: act.body, head, base, draft: act.draft === true });
    if (!Number.isSafeInteger(made?.number)) throw new Error("GitHub didn't say which pull request it opened.");
    return `Opened pull request #${made.number}`;
  }

  async function rerun(number: number, head: string): Promise<string> {
    const { host, owner, name } = await repoFor("pr", number);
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

function bodyOf(value: Json, message: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(message);
  return value;
}
function listOf(value: Json, what: string, max = 100): string[] {
  if (!Array.isArray(value)) throw new Error(`${what} must be a list`);
  const items = [...new Set(value.map((item) => {
    if (typeof item !== "string" || item.trim() === "") throw new Error(`Each ${what} must be a name`);
    return item.trim();
  }))];
  if (items.length > max) throw new Error(`Pick at most ${max} ${what}`);
  return items;
}
function headOf(head: Json): string {
  if (typeof head !== "string" || !/^[0-9a-f]{40,64}$/.test(head)) throw new Error("The commit this is about is missing. Refresh and try again.");
  return head;
}
function idOf(id: Json, what: string): string {
  if (typeof id !== "string" || id.trim() === "" || /\s/.test(id)) throw new Error(`${what} is missing. Refresh and try again.`);
  return id;
}
function sideOf(side: Json, fallback: Side): Side {
  if (side === undefined) return fallback;
  if (side !== "LEFT" && side !== "RIGHT") throw new Error("Unknown side of the diff");
  return side;
}
function lineOf(line: Json): number {
  if (!Number.isSafeInteger(line) || line < 1) throw new Error("The line number is missing. Refresh and try again.");
  return line;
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
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new Error(`Not a GitHub address: ${url}`); }
  const [, owner, name] = parsed.pathname.split("/");
  if (!parsed.host || !owner || !name) throw new Error(`Not a GitHub address: ${url}`);
  return { host: parsed.host, owner, name };
}

export const list = (cwd: string, kind: Kind, search: string, state?: State, limit?: number) => github(cwd).list(kind, search, state, limit);
export const item = (cwd: string, kind: Kind, number: number) => github(cwd).item(kind, number);
export const choices = (cwd: string, kind: Kind) => github(cwd).choices(kind);
export const diff = (cwd: string, number: number) => github(cwd).diff(number);
export const comment = (cwd: string, kind: Kind, number: number, body: string) => github(cwd).comment(kind, number, body);
export const act = (cwd: string, kind: Kind, number: number, what: Act) => github(cwd).act(kind, number, what);
