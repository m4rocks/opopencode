import assert from "node:assert/strict";
import test from "node:test";

import { github, repoOf } from "../src/github.ts";
import { checksOf, conversation, mergeOf, parseDiff } from "../web/logic.ts";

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
