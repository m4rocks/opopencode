type Json = any;

export function ago(date: string, now = Date.now()): string {
  const hours = (now - Date.parse(date)) / 3_600_000;
  return !(hours >= 1) ? "just now" : hours < 24 ? `${Math.floor(hours)}h ago` : hours < 24 * 60 ? `${Math.floor(hours / 24)}d ago` : new Date(date).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

// --- Conversation ----------------------------------------------------------------------------------------------------

export type Entry =
  | { type: "comment"; id: string; at: string; comment: Json }
  | { type: "review"; id: string; at: string; review: Json; threads: Json[] }
  | { type: "thread"; id: string; at: string; thread: Json };

/** What people wrote, oldest first. A review carries the line threads it began. */
export function conversation(item: Json): Entry[] {
  const threads: Json[] = (item.threads ?? []).filter((thread: Json) => thread.comments.nodes.length > 0);
  const replies = new Set(threads.flatMap((thread) => thread.comments.nodes.slice(1).map((comment: Json) => comment.pullRequestReview?.id)));
  const reviews: Json[] = item.reviews ?? [];
  const known = new Set(reviews.map((review) => review.id));
  const entries: Entry[] = (item.comments ?? []).map((comment: Json) => ({ type: "comment", id: comment.id, at: comment.createdAt, comment }));
  for (const review of reviews) {
    const own = threads.filter((thread) => thread.comments.nodes[0].pullRequestReview?.id === review.id);
    // GitHub sends an answer in a thread as an empty review of its own; the thread already shows it.
    if (own.length === 0 && !review.body.trim() && review.state === "COMMENTED" && replies.has(review.id)) continue;
    entries.push({ type: "review", id: review.id, at: review.submittedAt ?? "", review, threads: own });
  }
  for (const thread of threads) {
    const first = thread.comments.nodes[0];
    if (!known.has(first.pullRequestReview?.id)) entries.push({ type: "thread", id: thread.id, at: first.createdAt, thread });
  }
  return entries.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

// --- Checks ------------------------------------------------------------------------------------------------------------

export type Result = "failed" | "running" | "passed" | "skipped";
export interface Check { name: string; group: string; result: Result; word: string; url: string; seconds: number | null }

export function checksOf(item: Json): Check[] {
  return (item.statusCheckRollup ?? []).map((check: Json): Check => {
    if (check.__typename === "StatusContext") {
      const result: Result = check.state === "SUCCESS" ? "passed" : check.state === "PENDING" || check.state === "EXPECTED" ? "running" : "failed";
      return { name: check.context, group: "", result, word: words(check.state), url: check.targetUrl ?? "", seconds: null };
    }
    const done = check.status === "COMPLETED";
    const result: Result = !done ? "running" : check.conclusion === "SUCCESS" ? "passed" : check.conclusion === "SKIPPED" || check.conclusion === "NEUTRAL" ? "skipped" : "failed";
    const seconds = Math.round((Date.parse(check.completedAt) - Date.parse(check.startedAt)) / 1000);
    return { name: check.name, group: check.workflowName ?? "", result, word: words(done ? check.conclusion : check.status), url: check.detailsUrl ?? "", seconds: done && seconds >= 0 ? seconds : null };
  });
}
export const words = (value: string): string => String(value ?? "").toLowerCase().replaceAll("_", " ");
export const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;
export const lasted = (seconds: number): string => (seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`);

// --- Merging -----------------------------------------------------------------------------------------------------------

export interface Merge { text: string; tone: Result; now: boolean; auto: boolean; methods: { id: string; label: string }[] }

/** What stands between an open pull request and its merge, and which ways to merge it are open to this user. */
export function mergeOf(item: Json): Merge | null {
  if (item.kind !== "pr" || item.state !== "OPEN") return null;
  const { repo } = item;
  const conflicts = item.mergeable === "CONFLICTING" || item.mergeStateStatus === "DIRTY";
  const unknown = item.mergeable === "UNKNOWN" || item.mergeStateStatus === "UNKNOWN";
  const ready = ["CLEAN", "UNSTABLE", "HAS_HOOKS"].includes(item.mergeStateStatus);
  const writes = ["ADMIN", "MAINTAIN", "WRITE"].includes(repo.viewerPermission);
  const now = writes && !item.isDraft && !conflicts && !unknown && ready;
  const auto = !now && !conflicts && !unknown && !item.isDraft && item.autoMergeRequest == null && repo.autoMergeAllowed && item.viewerCanEnableAutoMerge === true;
  const methods = [{ id: "squash", label: "Squash", on: repo.squashMergeAllowed }, { id: "merge", label: "Merge commit", on: repo.mergeCommitAllowed }, { id: "rebase", label: "Rebase", on: repo.rebaseMergeAllowed }]
    .filter((each) => each.on).sort((a, b) => Number(b.id.toUpperCase() === repo.viewerDefaultMergeMethod) - Number(a.id.toUpperCase() === repo.viewerDefaultMergeMethod)).map(({ id, label }) => ({ id, label }));
  const checks = checksOf(item);
  const failed = checks.filter((check) => check.result === "failed").length;
  const running = checks.filter((check) => check.result === "running").length;
  const say = (tone: Result, text: string): Merge => ({ tone, text, now, auto, methods });
  if (conflicts) return say("failed", `Conflicts with ${item.baseRefName}`);
  if (item.isDraft) return say("skipped", "Still a draft");
  if (failed > 0) return say("failed", `${plural(failed, "check")} failed`);
  if (item.autoMergeRequest != null) return say("running", "Merges by itself once GitHub allows it");
  if (item.reviewDecision === "CHANGES_REQUESTED") return say("failed", "Changes requested");
  if (item.reviewDecision === "REVIEW_REQUIRED") return say("running", "Needs an approving review");
  if (running > 0) return say("running", `${plural(running, "check")} running`);
  if (unknown) return say("running", "GitHub is checking whether this can merge");
  if (item.mergeStateStatus === "BEHIND") return say("running", `Behind ${item.baseRefName}`);
  if (!ready) return say("running", "Blocked by a rule of this repository");
  return say("passed", checks.length > 0 ? "Ready to merge, checks passed" : "Ready to merge");
}

// --- Diffs -------------------------------------------------------------------------------------------------------------

export interface Line { kind: "add" | "del" | "same" | "hunk" | "note"; text: string; number: number | null }
export interface FileDiff { path: string; from: string | null; state: "added" | "deleted" | "renamed" | "changed"; note: string; adds: number; dels: number; lines: Line[] }

/** Reads `git diff` output. Hunks are followed by their counts, as a changed line can itself look like a header. */
export function parseDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  let file: FileDiff | null = null;
  let [before, after, oldLeft, newLeft] = [0, 0, 0, 0];
  const rows = text.split("\n");
  if (rows.at(-1) === "") rows.pop();
  for (const row of rows) {
    if (file && (oldLeft > 0 || newLeft > 0) && !row.startsWith("\\")) {
      const rest = row.slice(1);
      if (row.startsWith("+")) { file.lines.push({ kind: "add", text: rest, number: after++ }); file.adds++; newLeft--; }
      else if (row.startsWith("-")) { file.lines.push({ kind: "del", text: rest, number: before++ }); file.dels++; oldLeft--; }
      else { file.lines.push({ kind: "same", text: rest, number: after++ }); before++; oldLeft--; newLeft--; }
      continue;
    }
    if (row.startsWith("diff --git ")) {
      const header = row.slice(11);
      const half = header.startsWith('"') ? null : / b\/(.*)$/.exec(header.slice(Math.floor(header.length / 2) - 1));
      file = { path: half?.[1] ?? unquote(header.split(" ").at(-1)!, "b/"), from: null, state: "changed", note: "", adds: 0, dels: 0, lines: [] };
      files.push(file);
    } else if (!file) continue;
    else if (row.startsWith("@@ ")) {
      const at = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(row);
      if (!at) continue;
      [before, oldLeft, after, newLeft] = [Number(at[1]), Number(at[2] ?? 1), Number(at[3]), Number(at[4] ?? 1)];
      file.lines.push({ kind: "hunk", text: at[5] ?? "", number: after });
    } else if (row.startsWith("\\")) file.lines.push({ kind: "note", text: "No newline at end of file", number: null });
    else if (row.startsWith("new file")) file.state = "added";
    else if (row.startsWith("deleted file")) file.state = "deleted";
    else if (row.startsWith("rename from ")) { file.state = "renamed"; file.from = unquote(row.slice(12), ""); }
    else if (row.startsWith("rename to ")) file.path = unquote(row.slice(10), "");
    else if (row.startsWith("--- ") && row !== "--- /dev/null") file.path = unquote(row.slice(4), "a/");
    else if (row.startsWith("+++ ") && row !== "+++ /dev/null") file.path = unquote(row.slice(4), "b/");
    else if (row.startsWith("Binary files") || row === "GIT binary patch") file.note = "A binary file";
  }
  return files;
}

/** git quotes an unusual path and writes its bytes in octal, and ends one that holds a space with a tab. */
function unquote(path: string, prefix: string): string {
  let plain = path.replace(/\t$/, "");
  if (plain.startsWith('"')) {
    const bytes: number[] = [];
    const escapes: Record<string, string> = { n: "\n", t: "\t", r: "\r" };
    for (const [, octal, escaped, other] of plain.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/g)) {
      if (octal) bytes.push(parseInt(octal, 8));
      else bytes.push(...new TextEncoder().encode(other ?? escapes[escaped!] ?? escaped));
    }
    plain = new TextDecoder().decode(new Uint8Array(bytes));
  }
  return plain.startsWith(prefix) ? plain.slice(prefix.length) : plain;
}
