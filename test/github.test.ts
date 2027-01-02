import assert from "node:assert/strict";
import test from "node:test";

import { github, repoOf } from "../src/github.ts";
import {
  agentPrompt, canCreateIssue, canCreatePr, canDraft, canEdit, canReply, canResolve, canReviewers, canTriage,
  canUpdateBranch, canWrite, checksOf, commentSpan, conversation, initials, mayComment, mergeOf, parseDiff, reviewerChange, searchOf, tally,
} from "../web/logic.ts";

const HEAD = "a".repeat(40);

/** A `gh` that runs nothing: it keeps what it was asked and answers from `answers`. */
function stub(answers: (args: string[]) => unknown = () => "") {
  const calls: { args: string[]; input?: string }[] = [];
  const api = github("C:/repo", async (args, { input }) => {
    calls.push({ args, ...(input === undefined ? {} : { input }) });
    const answer = answers(args);
    if (answer instanceof Error) return { code: 1, stdout: "", stderr: answer.message, timedOut: false };
    return { code: 0, stdout: typeof answer === "string" ? answer : JSON.stringify(answer), stderr: "", timedOut: false };
  });
  return { api, calls, last: () => calls.at(-1)!.args.join(" ") };
}
const url = { url: "https://github.com/o/r/pull/7" };

test("a list is filtered, and closed pull requests leave out the merged ones", async () => {
  const { api, calls } = stub(() => []);
  await api.list("pr");
  await api.list("pr", "fix it", "closed", 9999);
  await api.list("issue", "--web", "closed");
  assert.equal(calls[0]!.args.slice(0, 6).join(" "), "pr list --state open --limit 40");
  assert.ok(!calls[0]!.args.some((arg) => arg.startsWith("--search")));
  assert.ok(calls[1]!.args.includes("--search=fix it is:unmerged") && calls[1]!.args.includes("200"));
  assert.ok(calls[2]!.args.includes("--search=--web"));
  await api.list("pr", "is:merged fix");
  assert.ok(calls[3]!.args.includes("all"));
  await assert.rejects(api.list("issue", "", "merged"), /Unknown filter/);
});

test("merging names the method and the commit that was looked at", async () => {
  const { api, calls, last } = stub();
  for (const method of ["merge", "squash", "rebase"] as const) {
    await api.act("pr", 7, { do: "merge", method, head: HEAD });
    assert.equal(last(), `pr merge 7 --${method} --match-head-commit ${HEAD}`);
  }
  await api.act("pr", 7, { do: "auto", method: "squash", head: HEAD });
  assert.equal(last(), `pr merge 7 --squash --match-head-commit ${HEAD} --auto`);
  await api.act("pr", 7, { do: "auto", method: null, head: HEAD });
  assert.equal(last(), "pr merge 7 --disable-auto");
  const before = calls.length;
  await assert.rejects(api.act("pr", 7, { do: "merge", method: "admin" as any, head: HEAD }), /Unknown way/);
  await assert.rejects(api.act("pr", 7, { do: "merge", method: "squash", head: "" }), /commit/);
  await assert.rejects(api.act("issue", 7, { do: "merge", method: "squash", head: HEAD }), /pull request/);
  await assert.rejects(api.act("pr", "7 --admin" as any, { do: "merge", method: "squash", head: HEAD }), /Unknown number/);
  await assert.rejects(api.act("repo" as any, 7, { do: "close" }), /Unknown kind/);
  assert.equal(calls.length, before, "nothing refused reaches gh");
});

test("closing, reopening and reviewing", async () => {
  const { api, calls, last } = stub(() => url);
  await api.act("issue", 3, { do: "close", notPlanned: true });
  assert.deepEqual(calls.at(-1)!.args, ["issue", "close", "3", "--reason", "not planned"]);
  await api.act("pr", 7, { do: "close" });
  assert.equal(last(), "pr close 7");
  await api.act("pr", 7, { do: "reopen" });
  assert.equal(last(), "pr reopen 7");
  await api.act("pr", 7, { do: "review", verdict: "changes", body: "No `rm`", head: HEAD });
  assert.equal(last(), "api --hostname github.com --method POST repos/o/r/pulls/7/reviews --input -");
  assert.deepEqual(JSON.parse(calls.at(-1)!.input!), { event: "REQUEST_CHANGES", body: "No `rm`", commit_id: HEAD });
  await api.act("pr", 7, { do: "review", verdict: "approve", body: "", head: HEAD });
  assert.equal(JSON.parse(calls.at(-1)!.input!).event, "APPROVE");
  await assert.rejects(api.act("pr", 7, { do: "review", verdict: "changes", body: " ", head: HEAD }), /what should change/);
});

test("only failed runs start again, and one refusal doesn't stop the rest", async () => {
  const runs = [{ databaseId: 1, conclusion: "success" }, { databaseId: 2, conclusion: "failure" }, { databaseId: 3, conclusion: "timed_out" }, { databaseId: 4, conclusion: "" }];
  const some = stub((args) => (args[0] === "pr" ? url : args[1] === "list" ? runs : args[2] === "2" ? new Error("too old") : ""));
  assert.match(await some.api.act("pr", 7, { do: "rerun", head: HEAD }), /1 of 2 runs again. too old/);
  assert.deepEqual(some.calls.filter(({ args }) => args[1] === "rerun").map(({ args }) => args.join(" ")), ["2", "3"].map((id) => `run rerun ${id} --failed --repo github.com/o/r`));
  const none = stub((args) => (args[0] === "pr" ? url : args[1] === "list" ? runs : new Error("too old")));
  await assert.rejects(none.api.act("pr", 7, { do: "rerun", head: HEAD }), /too old/);
  const passed = stub((args) => (args[0] === "pr" ? url : [runs[0]]));
  await assert.rejects(passed.api.act("pr", 7, { do: "rerun", head: HEAD }), /No failed/);
});

test("gh's own words reach the user, and a write that timed out isn't called a failure", async () => {
  await assert.rejects(stub(() => new Error("not a git repository")).api.list("pr"), /not a git repository/);
  const slow = github("C:/repo", async () => ({ code: null, stdout: "", stderr: "", timedOut: true }));
  await assert.rejects(slow.comment("pr", 7, "hi"), /whether it went through/);
  const missing = github("C:/repo", async () => { throw Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }); });
  await assert.rejects(missing.list("pr"), /installed/);
  await assert.rejects(stub(() => '[{"number":').api.list("pr"), /too large/);
});

test("a long diff is cut between files", async () => {
  const one = `diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -0,0 +1 @@\n+${"x".repeat(300_000)}\n`;
  const { text, cut } = await stub(() => one + one.replaceAll("/a", "/b")).api.diff(7);
  assert.equal(cut, true);
  assert.equal(text, one);
  assert.equal((await stub(() => one).api.diff(7)).cut, false);
});

test("an item brings its threads and what the user may do", async () => {
  const { api } = stub((args) => (args[0] === "api"
    ? { data: { viewer: { login: "me" }, repository: { squashMergeAllowed: true, item: { viewerCanClose: true, reviewThreads: { totalCount: 1, nodes: [{ id: "T" }] } } } } }
    : { ...url, number: 7 }));
  const item = await api.item("pr", 7);
  assert.deepEqual([item.viewer, item.repo, item.viewerCanClose, item.threads, item.kind], ["me", { squashMergeAllowed: true }, true, [{ id: "T" }], "pr"]);
  assert.deepEqual(repoOf("https://ghe.example.com/o/r/issues/1"), { host: "ghe.example.com", owner: "o", name: "r" });
});

test("a diff is read by its counts, whatever its lines look like", () => {
  const files = parseDiff([
    "diff --git a/q.sql b/q.sql", "index 1..2 100644", "--- a/q.sql", "+++ b/q.sql", "@@ -3,3 +3,3 @@ here", " same", "--- a comment", "+++ b/not-a-path", " ", "\\ No newline at end of file",
    "diff --git a/old name.txt b/new name.txt", "similarity index 100%", "rename from old name.txt", "rename to new name.txt",
    "diff --git a/logo.png b/logo.png", "new file mode 100644", "Binary files /dev/null and b/logo.png differ",
    'diff --git "a/\\303\\251 \\"x\\".md" "b/\\303\\251 \\"x\\".md"', "deleted file mode 100644", '--- "a/\\303\\251 \\"x\\".md"', "+++ /dev/null", "@@ -1 +0,0 @@", "-gone", "",
  ].join("\n"));
  assert.deepEqual(files.map(({ path, from, state, adds, dels }) => [path, from, state, adds, dels]), [
    ["q.sql", null, "changed", 1, 1], ["new name.txt", "old name.txt", "renamed", 0, 0], ["logo.png", null, "added", 0, 0], ['é "x".md', null, "deleted", 0, 1],
  ]);
  assert.deepEqual(files[0]!.lines.map(({ kind, text, number }) => [kind, text, number]), [
    ["hunk", "here", 3], ["same", "same", 3], ["del", "-- a comment", 4], ["add", "++ b/not-a-path", 4], ["same", "", 5], ["note", "No newline at end of file", null],
  ]);
  assert.equal(files[2]!.note, "A binary file");
  assert.deepEqual(parseDiff(""), []);
});

test("comments, reviews and threads are told in time order, answers once", () => {
  const thread = { id: "T1", comments: { nodes: [{ id: "c1", createdAt: "2026-01-02T00:00:00Z", pullRequestReview: { id: "R1" } }, { id: "c2", createdAt: "2026-01-03T00:00:00Z", pullRequestReview: { id: "R2" } }] } };
  const entries = conversation({
    comments: [{ id: "late", createdAt: "2026-01-09T00:00:00Z" }, { id: "early", createdAt: "2026-01-01T00:00:00Z" }], threads: [thread],
    reviews: [{ id: "R1", body: "", state: "COMMENTED", submittedAt: "2026-01-02T00:00:00Z" }, { id: "R2", body: "", state: "COMMENTED", submittedAt: "2026-01-03T00:00:00Z" }, { id: "R3", body: "", state: "APPROVED", submittedAt: "2026-01-04T00:00:00Z" }],
  });
  assert.deepEqual(entries.map(({ id }) => id), ["early", "R1", "R3", "late"]);
  assert.equal(entries[1]!.type === "review" && entries[1]!.threads[0], thread);
});

test("checks fall into groups, and an unknown end counts as failed", () => {
  const run = (status: string, conclusion: string) => ({ __typename: "CheckRun", name: "x", status, conclusion });
  const results = checksOf({ statusCheckRollup: [run("COMPLETED", "SUCCESS"), run("COMPLETED", "SKIPPED"), run("COMPLETED", "ACTION_REQUIRED"), run("IN_PROGRESS", ""), { __typename: "StatusContext", context: "y", state: "ERROR" }, { __typename: "StatusContext", context: "y", state: "PENDING" }] });
  assert.deepEqual(results.map(({ result }) => result), ["passed", "skipped", "failed", "running", "failed", "running"]);
});

test("choices come from the repository's real labels, people and branches", async () => {
  const { api, calls } = stub((args) => {
    if (args[0] === "repo") return { nameWithOwner: "o/r", url: "https://github.com/o/r" };
    if (args[0] === "api") {
      return { data: { viewer: { login: "me" }, repository: {
        id: "R_1", url: "https://github.com/o/r", isPrivate: false, hasIssuesEnabled: true, viewerPermission: "WRITE",
        defaultBranchRef: { name: "main" }, labels: { nodes: [{ name: "bug", color: "ff0000" }] },
        assignableUsers: { nodes: [{ login: "ann" }, { login: "bob" }] }, refs: { nodes: [{ name: "main" }, { name: "feat" }] },
      } } };
    }
    return [];
  });
  const choices = await api.choices("pr");
  assert.equal(calls[0]!.args.join(" "), "repo view --json nameWithOwner,url");
  assert.deepEqual(calls[1]!.args, ["api", "graphql", "--hostname", "github.com", "--input", "-"]);
  assert.deepEqual(JSON.parse(calls[1]!.input!).variables, { owner: "o", name: "r" });
  assert.match(JSON.parse(calls[1]!.input!).query, /assignableUsers/);
  assert.equal(choices.viewer, "me");
  assert.deepEqual({ ...choices.repo, id: undefined }, { host: "github.com", owner: "o", name: "r", id: undefined, url: "https://github.com/o/r", isPrivate: false, hasIssuesEnabled: true, viewerPermission: "WRITE", defaultBranch: "main" });
  assert.deepEqual(choices.labels, [{ name: "bug", color: "ff0000" }]);
  assert.deepEqual(choices.people, [{ login: "ann" }, { login: "bob" }]);
  assert.deepEqual(choices.branches, ["main", "feat"]);
  await assert.rejects(api.choices("team" as any), /Unknown kind/);
});

test("an item carries what the viewer may do and who is assigned or asked to review", async () => {
  const replies = { id: "T1", isResolved: false, isOutdated: false, viewerCanResolve: true, viewerCanUnresolve: false, viewerCanReply: true, path: "a.ts", line: 2, comments: { totalCount: 0, nodes: [] } };
  const { api, calls } = stub((args) => args[0] === "pr" ? { ...url, number: 7 } : { data: {
    viewer: { login: "me" }, repository: { viewerPermission: "WRITE", isPrivate: false, hasIssuesEnabled: true, item: {
      id: "PR_1", locked: false, viewerCanUpdate: true, viewerCanUpdateBranch: true, viewerCanClose: true, viewerCanReopen: false,
      assignees: { nodes: [{ login: "ann" }] }, reviewRequests: { nodes: [{ requestedReviewer: { login: "bob" } }, { requestedReviewer: { name: "team" } }] },
      reviewThreads: { totalCount: 1, nodes: [replies] },
    } },
  } });
  const item = await api.item("pr", 7);
  const query = JSON.parse(calls[1]!.input!).query;
  for (const field of ["viewerCanUpdate", "viewerCanUpdateBranch", "viewerCanReply", "viewerCanResolve", "viewerCanUnresolve", "assignees", "reviewRequests", "hasIssuesEnabled", "isPrivate"]) assert.ok(query.includes(field), field);
  assert.equal(item.viewer, "me");
  assert.equal(item.id, "PR_1");
  assert.equal(item.viewerCanUpdate, true);
  assert.deepEqual(item.assignees, [{ login: "ann" }]);
  assert.deepEqual(item.requested, ["bob", "team"]);
  assert.deepEqual(item.threads, [replies]);
});

test("replying to and resolving review threads sends GraphQL variables on stdin", async () => {
  const { api, calls } = stub((args) => args[0] === "pr" ? url : { data: { addPullRequestReviewThreadReply: { comment: { id: "c" } } } });
  await api.act("pr", 7, { do: "reply", thread: "PRRT_1", body: "Looks `good` -- to me" });
  assert.equal(calls.at(-1)!.args.join(" "), "api graphql --hostname github.com --input -");
  assert.ok(!calls.at(-1)!.args.some((arg) => arg.includes("Looks")));
  const reply = JSON.parse(calls.at(-1)!.input!);
  assert.match(reply.query, /addPullRequestReviewThreadReply/);
  assert.deepEqual(reply.variables, { thread: "PRRT_1", body: "Looks `good` -- to me" });
  await api.act("pr", 7, { do: "resolve", thread: "PRRT_1", on: true });
  let resolve = JSON.parse(calls.at(-1)!.input!);
  assert.match(resolve.query, /resolveReviewThread\(input:\{threadId:\$thread\}\)/);
  assert.deepEqual(resolve.variables, { thread: "PRRT_1" });
  await api.act("pr", 7, { do: "resolve", thread: "PRRT_1", on: false });
  resolve = JSON.parse(calls.at(-1)!.input!);
  assert.match(resolve.query, /unresolveReviewThread/);
  const before = calls.length;
  await assert.rejects(api.act("pr", 7, { do: "reply", thread: "T", body: " " }), /Write a reply first/);
  await assert.rejects(api.act("pr", 7, { do: "reply", thread: " ", body: "hi" }), /review thread/);
  await assert.rejects(api.act("pr", 7, { do: "resolve", thread: "T", on: "yes" as any }), /Say whether/);
  await assert.rejects(api.act("issue", 7, { do: "reply", thread: "T", body: "hi" }), /Only a pull request/);
  assert.equal(calls.length, before, "nothing refused reaches gh");
});

test("line comments cover one line or a range and pin to the commit shown", async () => {
  const { api, calls } = stub((args) => args[0] === "pr" ? url : {});
  assert.equal(await api.act("pr", 7, { do: "line", path: "src/a.ts", line: 12, side: "RIGHT", body: "+ fix", head: HEAD }), "Commented on line 12");
  assert.equal(calls.at(-1)!.args.join(" "), "api --hostname github.com --method POST repos/o/r/pulls/7/comments --input -");
  assert.deepEqual(JSON.parse(calls.at(-1)!.input!), { path: "src/a.ts", line: 12, side: "RIGHT", body: "+ fix", commit_id: HEAD });
  assert.equal(await api.act("pr", 7, { do: "line", path: "a.sql", line: 9, startLine: 4, startSide: "LEFT", side: "LEFT", body: "old", head: HEAD }), "Commented on lines 4–9");
  assert.deepEqual(JSON.parse(calls.at(-1)!.input!), { path: "a.sql", line: 9, side: "LEFT", body: "old", commit_id: HEAD, start_line: 4, start_side: "LEFT" });
  await api.act("pr", 7, { do: "line", path: "a.ts", line: 3, body: "default side", head: HEAD });
  assert.equal(JSON.parse(calls.at(-1)!.input!).side, "RIGHT");
  await api.act("pr", 7, { do: "line", path: "a.ts", line: 3, startLine: 3, body: "single", head: HEAD });
  assert.ok(!("start_line" in JSON.parse(calls.at(-1)!.input!)));
  const before = calls.length;
  await assert.rejects(api.act("pr", 7, { do: "line", path: "", line: 1, body: "x", head: HEAD }), /Which file/);
  await assert.rejects(api.act("pr", 7, { do: "line", path: "a", line: 0, body: "x", head: HEAD }), /line number/);
  await assert.rejects(api.act("pr", 7, { do: "line", path: "a", line: 1, body: " ", head: HEAD }), /Write a comment first/);
  await assert.rejects(api.act("pr", 7, { do: "line", path: "a", line: 1, body: "x", head: "abc" }), /commit/);
  await assert.rejects(api.act("pr", 7, { do: "line", path: "a", line: 2, startLine: 5, body: "x", head: HEAD }), /start before it ends/);
  await assert.rejects(api.act("pr", 7, { do: "line", path: "a", line: 1, side: "MIDDLE" as any, body: "x", head: HEAD }), /Unknown side/);
  await assert.rejects(api.act("issue", 7, { do: "line", path: "a", line: 1, body: "x", head: HEAD }), /Only a pull request/);
  assert.equal(calls.length, before);
});

test("labels, assignees, reviewers and edits go as JSON on stdin", async () => {
  const { api, calls } = stub((args) => args[0] === "pr" || args[0] === "issue" ? url : {});
  await api.act("issue", 3, { do: "labels", names: [" bug ", "help wanted", "bug"] });
  assert.equal(calls.at(-1)!.args.join(" "), "api --hostname github.com --method PATCH repos/o/r/issues/3 --input -");
  assert.deepEqual(JSON.parse(calls.at(-1)!.input!), { labels: ["bug", "help wanted"] });
  assert.ok(!calls.at(-1)!.args.some((arg) => arg.includes("help wanted")));
  await api.act("pr", 7, { do: "labels", names: [] });
  assert.deepEqual(JSON.parse(calls.at(-1)!.input!), { labels: [] });
  await api.act("issue", 3, { do: "assignees", logins: ["ann", "bob", "ann"] });
  assert.equal(calls.at(-1)!.args.join(" "), "api --hostname github.com --method PATCH repos/o/r/issues/3 --input -");
  assert.deepEqual(JSON.parse(calls.at(-1)!.input!), { assignees: ["ann", "bob"] });
  await api.act("issue", 3, { do: "edit", title: " New title ", body: "New body" });
  assert.equal(calls.at(-1)!.args.join(" "), "api --hostname github.com --method PATCH repos/o/r/issues/3 --input -");
  assert.deepEqual(JSON.parse(calls.at(-1)!.input!), { title: "New title", body: "New body" });
  await api.act("issue", 3, { do: "edit", body: "" });
  assert.deepEqual(JSON.parse(calls.at(-1)!.input!), { body: "" });
  const before = calls.length;
  await assert.rejects(api.act("issue", 3, { do: "edit", title: " " }), /Write a title first/);
  await assert.rejects(api.act("issue", 3, { do: "edit" }), /Nothing to change/);
  await assert.rejects(api.act("issue", 3, { do: "edit", body: 4 as any }), /body must be text/);
  await assert.rejects(api.act("issue", 3, { do: "labels", names: "bug" as any }), /must be a list/);
  await assert.rejects(api.act("issue", 3, { do: "labels", names: ["bug", ""] }), /must be a name/);
  await assert.rejects(api.act("issue", 3, { do: "assignees", logins: Array.from({ length: 11 }, (_, index) => `u${index}`) }), /at most 10/);
  assert.equal(calls.length, before, "nothing refused reaches gh");

  await api.act("pr", 7, { do: "reviewers", add: ["ann"], remove: ["bob"] });
  const remove = calls.at(-1)!.args;
  assert.equal(remove.join(" "), "api --hostname github.com --method DELETE repos/o/r/pulls/7/requested_reviewers --input -");
  assert.deepEqual(JSON.parse(calls.at(-1)!.input!), { reviewers: ["bob"] });
  const add = calls.at(-2)!.args;
  assert.equal(add.join(" "), "api --hostname github.com --method POST repos/o/r/pulls/7/requested_reviewers --input -");
  assert.deepEqual(JSON.parse(calls.at(-2)!.input!), { reviewers: ["ann"] });
  await api.act("pr", 7, { do: "reviewers", add: ["cat"], remove: [] });
  assert.equal(calls.length, 5 + before);
  await assert.rejects(api.act("pr", 7, { do: "reviewers", add: [], remove: [] }), /Pick a reviewer/);
  await assert.rejects(api.act("issue", 7, { do: "reviewers", add: ["ann"], remove: [] }), /Only a pull request/);
});

test("draft state and updating the branch from its base", async () => {
  const { api, calls } = stub((args) => args[0] === "pr" ? url : { data: {} });
  assert.equal(await api.act("pr", 7, { do: "draft", on: true, id: "PR_1" }), "Converted to draft");
  let mutation = JSON.parse(calls.at(-1)!.input!);
  assert.match(mutation.query, /convertPullRequestToDraft\(input:\{pullRequestId:\$id\}\)/);
  assert.deepEqual(mutation.variables, { id: "PR_1" });
  assert.equal(await api.act("pr", 7, { do: "draft", on: false, id: "PR_1" }), "Marked ready for review");
  mutation = JSON.parse(calls.at(-1)!.input!);
  assert.match(mutation.query, /markPullRequestReadyForReview/);
  await assert.rejects(api.act("pr", 7, { do: "draft", on: "yes" as any, id: "PR_1" }), /Say whether/);
  await assert.rejects(api.act("pr", 7, { do: "draft", on: true, id: "" }), /id is missing/);
  await assert.rejects(api.act("issue", 7, { do: "draft", on: true, id: "I_1" }), /Only a pull request/);
  assert.equal(await api.act("pr", 7, { do: "updateBranch", head: HEAD }), "Updating the branch");
  assert.equal(calls.at(-1)!.args.join(" "), "api --hostname github.com --method PUT repos/o/r/pulls/7/update-branch --input -");
  assert.deepEqual(JSON.parse(calls.at(-1)!.input!), { expected_head_sha: HEAD });
  await assert.rejects(api.act("pr", 7, { do: "updateBranch", head: "" }), /commit/);
  await assert.rejects(api.act("issue", 7, { do: "updateBranch", head: HEAD }), /Only a pull request/);
});

test("creating an issue or a pull request from a branch", async () => {
  const { api, calls } = stub((args) => {
    if (args[0] === "repo") return { nameWithOwner: "o/r", url: "https://github.com/o/r" };
    if (args[0] === "api") return args[5] === "repos/o/r/pulls" ? { number: 13 } : { number: 12 };
    return {};
  });
  assert.equal(await api.act("issue", 0, { do: "create", title: " Bug ", body: "Details", labels: ["bug"], assignees: ["ann"] }), "Opened issue #12");
  assert.equal(calls.at(-1)!.args.join(" "), "api --hostname github.com --method POST repos/o/r/issues --input -");
  assert.deepEqual(JSON.parse(calls.at(-1)!.input!), { title: "Bug", body: "Details", labels: ["bug"], assignees: ["ann"] });
  assert.ok(!calls.at(-1)!.args.some((arg) => arg.includes("Details") || arg.includes("Bug")));
  await api.act("issue", 0, { do: "create", title: "Plain", body: "" });
  assert.deepEqual(JSON.parse(calls.at(-1)!.input!), { title: "Plain", body: "" });
  assert.equal(await api.act("pr", 0, { do: "create", title: "Feature", body: "Notes", head: "feat/x", base: "main", draft: true }), "Opened pull request #13");
  assert.equal(calls.at(-1)!.args.join(" "), "api --hostname github.com --method POST repos/o/r/pulls --input -");
  assert.deepEqual(JSON.parse(calls.at(-1)!.input!), { title: "Feature", body: "Notes", head: "feat/x", base: "main", draft: true });
  await api.act("pr", 0, { do: "create", title: "Feature", body: "", head: "feat/x", base: "main" });
  assert.equal(JSON.parse(calls.at(-1)!.input!).draft, false);
  const before = calls.length;
  await assert.rejects(api.act("issue", 0, { do: "create", title: " ", body: "" }), /Write an issue title first/);
  await assert.rejects(api.act("pr", 0, { do: "create", title: " ", body: "" }), /Write a pull request title first/);
  await assert.rejects(api.act("pr", 0, { do: "create", title: "T", body: "", head: "", base: "main" }), /Choose a branch/);
  await assert.rejects(api.act("pr", 0, { do: "create", title: "T", body: "", head: "main", base: "" }), /merge into/);
  await assert.rejects(api.act("pr", 0, { do: "create", title: "T", body: "", head: "main", base: "main" }), /two different branches/);
  await assert.rejects(api.act("issue", 0, { do: "create", title: "T", body: 4 as any }), /body must be text/);
  assert.equal(calls.length, before);
  const missing = stub((args) => args[0] === "repo" ? { nameWithOwner: "o/r", url: "https://github.com/o/r" } : {});
  await assert.rejects(missing.api.act("issue", 0, { do: "create", title: "T", body: "" }), /didn't say which issue/);
});

test("comment bodies go on stdin, and missing gh, sign-out and refusals read plainly", async () => {
  const { api, calls } = stub();
  await api.comment("pr", 7, "Hello `world` --flag");
  assert.deepEqual(calls.at(-1)!.args, ["pr", "comment", "7", "--body-file", "-"]);
  assert.equal(calls.at(-1)!.input, "Hello `world` --flag");
  await assert.rejects(stub(() => new Error("To get started with GitHub CLI, please run: gh auth login")).api.list("pr"), /isn't signed in.*gh auth login/);
  await assert.rejects(stub(() => new Error("HTTP 403: Resource not accessible by integration")).api.act("pr", 7, { do: "close" }), /refused.*permission/);
  await assert.rejects(stub(() => new Error("not a git repository")).api.list("pr"), /isn't a GitHub repository.*not a git repository/);
  await assert.rejects(stub((args) => args[0] === "pr" ? url : { errors: [{ message: "HTTP 403: Must have write access" }] }).api.act("pr", 7, { do: "draft", on: true, id: "PR_1" }), /refused.*permission/);
});

test("a line range must stay on one side and in one hunk", () => {
  const file = parseDiff(["diff --git a/a b/a", "--- a/a", "+++ b/a", "@@ -1,2 +1,2 @@", "-old", "+new", " same", "@@ -10,2 +10,2 @@", "-x", "+y"].join("\n"))[0]!;
  assert.deepEqual(commentSpan(file.lines, 1, 1), { line: 1, side: "LEFT" });
  assert.deepEqual(commentSpan(file.lines, 2, 3), { line: 2, side: "RIGHT", startLine: 1, startSide: "RIGHT" });
  assert.deepEqual(commentSpan(file.lines, 3, 2), { line: 2, side: "RIGHT", startLine: 1, startSide: "RIGHT" });
  assert.match((commentSpan(file.lines, 2, 1) as { error: string }).error, /same side/);
  assert.match((commentSpan(file.lines, 1, 5) as { error: string }).error, /same block/);
  assert.match((commentSpan(file.lines, 0, 0) as { error: string }).error, /header/);
});

test("reviewers are added and removed by the difference, and prompts say what to fix", () => {
  assert.deepEqual(reviewerChange(["ann", "bob"], ["bob", "cat"]), { add: ["cat"], remove: ["ann"] });
  assert.deepEqual(reviewerChange(["ann"], ["ann"]), { add: [], remove: [] });
  const pr = { number: 7, title: "Fix it", url: "https://github.com/o/r/pull/7" };
  for (const action of ["conflicts", "checks"] as const) {
    const text = agentPrompt(pr, action);
    assert.match(text, /pull request #7/);
    assert.match(text, /https:\/\/github\.com\/o\/r\/pull\/7/);
    assert.match(text, /gh pr checkout 7/);
    assert.match(text, /Ask me before pushing/);
  }
  assert.match(agentPrompt(pr, "checks"), /gh pr checks 7/);
  const thread = { path: "src/a.ts", line: 12, comments: { nodes: [{ author: { login: "ann" }, body: " Change this " }, { author: null, body: "  " }] } };
  const comment = agentPrompt(pr, "review", thread);
  assert.match(comment, /src\/a\.ts:12/);
  assert.match(comment, /ann: Change this/);
  assert.doesNotMatch(comment, /someone/);
});

test("what the viewer may not do is hidden", () => {
  const read = { viewerPermission: "READ", isPrivate: false, hasIssuesEnabled: true };
  const triage = { ...read, viewerPermission: "TRIAGE" };
  const write = { ...read, viewerPermission: "WRITE" };
  assert.deepEqual([canWrite(read), canTriage(read), canWrite(triage), canTriage(triage), canWrite(write)], [false, false, false, true, true]);
  assert.deepEqual([canCreateIssue(read), canCreatePr(read), canCreateIssue(triage), canCreatePr(triage), canCreateIssue(write), canCreatePr(write)], [true, false, true, false, true, true]);
  assert.equal(canCreateIssue({ ...write, isPrivate: true }), true);
  assert.equal(canCreateIssue({ ...read, isPrivate: true }), false);
  assert.equal(canCreateIssue({ ...write, hasIssuesEnabled: false }), false);
  const pr = { kind: "pr", state: "OPEN", id: "PR_1", author: { login: "me" }, viewer: "me", repo: read, locked: false, headRefOid: HEAD };
  assert.equal(mayComment(pr), true);
  assert.equal(mayComment({ ...pr, locked: true }), false);
  assert.equal(mayComment({ ...pr, locked: true, repo: write }), true);
  assert.equal(canEdit(pr), false);
  assert.equal(canEdit({ ...pr, viewerCanUpdate: true }), true);
  assert.equal(canDraft(pr), true, "authors may mark their own draft ready");
  assert.equal(canDraft({ ...pr, author: { login: "other" }, viewerCanUpdate: true }), false);
  assert.equal(canDraft({ ...pr, author: { login: "other" }, repo: write }), true);
  assert.equal(canDraft({ ...pr, state: "CLOSED" }), false);
  assert.equal(canUpdateBranch(pr), false);
  assert.equal(canUpdateBranch({ ...pr, viewerCanUpdateBranch: true }), true);
  assert.equal(canUpdateBranch({ ...pr, viewerCanUpdateBranch: true, state: "MERGED" }), false);
  assert.equal(canReviewers(pr), false);
  assert.equal(canReviewers({ ...pr, repo: triage }), true);
  assert.equal(canReviewers({ kind: "issue", state: "OPEN", repo: write }), false);
  assert.equal(canReply({ viewerCanReply: true }), true);
  assert.equal(canReply({ viewerCanReply: false }), false);
  assert.equal(canResolve({ isResolved: false, viewerCanResolve: true, viewerCanUnresolve: false }), true);
  assert.equal(canResolve({ isResolved: false, viewerCanResolve: false, viewerCanUnresolve: true }), false);
  assert.equal(canResolve({ isResolved: true, viewerCanResolve: true, viewerCanUnresolve: true }), true);
  assert.equal(canResolve({ isResolved: true, viewerCanResolve: true, viewerCanUnresolve: false }), false);
});

test("merging is offered only when GitHub would take it", () => {
  const repo = { viewerPermission: "WRITE", squashMergeAllowed: true, rebaseMergeAllowed: true, mergeCommitAllowed: false, autoMergeAllowed: true, viewerDefaultMergeMethod: "REBASE" };
  const pr = { kind: "pr", state: "OPEN", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", baseRefName: "main", viewerCanEnableAutoMerge: true, repo };
  const of = (change: object) => { const merge = mergeOf({ ...pr, ...change })!; return [merge.now, merge.auto]; };
  assert.deepEqual(mergeOf(pr)!.methods.map(({ id }) => id), ["rebase", "squash"]);
  assert.deepEqual(of({}), [true, false]);
  assert.deepEqual(of({ mergeStateStatus: "BLOCKED" }), [false, true]);
  assert.deepEqual(of({ mergeStateStatus: "BLOCKED", repo: { ...repo, autoMergeAllowed: false } }), [false, false]);
  assert.deepEqual(of({ mergeStateStatus: "DIRTY", mergeable: "CONFLICTING" }), [false, false]);
  assert.deepEqual(of({ isDraft: true }), [false, false]);
  assert.deepEqual(of({ mergeable: "UNKNOWN" }), [false, false]);
  assert.deepEqual(of({ repo: { ...repo, viewerPermission: "READ" }, viewerCanEnableAutoMerge: false }), [false, false]);
  assert.equal(mergeOf({ ...pr, state: "MERGED" }), null);
});

test("a list counts comments without carrying their words, and survives GitHub refusing the heavy fields", async () => {
  const full = stub(() => [{ number: 1, comments: [{ body: "secret" }, { body: "words" }] }]);
  assert.deepEqual(await full.api.list("pr"), [{ number: 1, commentCount: 2 }]);
  assert.match(full.last(), /,comments,statusCheckRollup/);
  await full.api.list("issue");
  assert.match(full.last(), /,comments$/);
  const narrow = stub((args) => args.some((arg) => arg.includes("statusCheckRollup")) ? new Error("HTTP 502") : [{ number: 1 }]);
  assert.deepEqual(await narrow.api.list("pr"), [{ number: 1 }]);
  assert.equal(narrow.calls.length, 2);
  await assert.rejects(stub(() => new Error("not a git repository")).api.list("pr"), /not a git repository/);
});

test("an opened pull request asks for its commits", async () => {
  const { api, calls } = stub((args) => args[0] === "api" ? { data: { repository: { item: {} } } } : { ...url, number: 7 });
  await api.item("pr", 7);
  assert.match(calls[0]!.args.at(-1)!, /,commits$/);
});

test("the filter pills become one search, and newest first adds nothing", () => {
  const none = { search: " ", author: "", label: "", sort: "newest" as const };
  assert.equal(searchOf(none), "");
  assert.equal(searchOf({ search: "fix", author: "@me", label: 'needs "design"', sort: "comments" }), 'fix author:@me label:"needs design" sort:comments-desc');
  assert.equal(searchOf({ ...none, sort: "updated" }), "sort:updated-desc");
});

test("checks together take the worst of them, and names give initials", () => {
  const check = (result: "failed" | "running" | "passed" | "skipped") => ({ name: "x", group: "", result, word: "", url: "", seconds: null });
  assert.equal(tally([]), null);
  assert.deepEqual(tally([check("passed"), check("running"), check("failed"), check("passed")]), { result: "failed", text: "1 failed, 1 running, 2 passed" });
  assert.equal(tally([check("skipped"), check("passed")])!.result, "passed");
  assert.deepEqual(["ana-ruiz", "kim", "dependabot[bot]", ""].map(initials), ["AR", "K", "D", "?"]);
});
