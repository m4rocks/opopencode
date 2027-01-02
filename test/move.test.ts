import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { all, change, get, git, open, pair, put, state, texts } from "./move-setup.ts";

test("a clean clone at the same commit gets every uncommitted change, staged ones staged", async () => {
  const { a, b, here, there, session } = await pair();
  change(here);
  const before = state(here);
  const moved = await a.moves.send(session, "there");
  assert.deepEqual([moved.computer, moved.directory, moved.sessionID, moved.note], ["there", there, session, ""]);
  const { ".env": _, ...sent } = all(here);
  assert.deepEqual(all(there), sent);
  assert.equal(git(there, "status", "--porcelain", "--untracked-files=all"), git(here, "status", "--porcelain", "--untracked-files=all"));
  assert.match(git(there, "ls-files", "-s", "staged.sh"), /^100755/);
  assert.equal(git(there, "show", ":staged.sh"), "#!/bin/sh");
  assert.deepEqual([open(a), open(b), texts(b, session), a.sessions.has(session)], [[], [session], ["one", "two"], false]);
  // The files here stay as they were, and no helper refs are left on either side.
  assert.equal(state(here), before);
  assert.equal(git(there, "for-each-ref", "refs/opopencode"), "");
});

test("unpushed commits go along, and a folder inside the project stays that folder", async () => {
  const { a, b, here, there, session } = await pair();
  put(here, "extra.txt", "committed\n"); git(here, "add", "-A"); git(here, "commit", "-qm", "unpushed"); put(here, "edit.txt", "dirty\n");
  a.sessions.get(session)!.info.location.directory = join(here, "sub");
  const [before, main] = [all(there), git(there, "rev-parse", "main")];
  const moved = await a.moves.send(session, "there");
  const root = git(moved.directory, "rev-parse", "--show-toplevel");
  assert.equal(realpathSync(moved.directory), realpathSync(join(root, "sub")));
  assert.notEqual(realpathSync(root), realpathSync(there));
  assert.equal(git(root, "log", "-1", "--format=%s"), "unpushed");
  assert.equal(get(root, "edit.txt").toString(), "dirty\n");
  // `main` there is at another commit, so it keeps its place and the work is on a branch of its own.
  assert.match(git(root, "branch", "--show-current"), /^main-\w{6}$/);
  assert.match(moved.note, /worktree of its own/);
  assert.equal(JSON.stringify(all(there)), JSON.stringify(before));
  assert.equal(git(there, "rev-parse", "main"), main);
  assert.deepEqual(open(b), [session]);
});

test("a commit that was pushed is fetched there, on its own branch", async () => {
  const { a, here, session } = await pair();
  git(here, "checkout", "-qb", "feature"); put(here, "f.txt", "f\n"); git(here, "add", "-A"); git(here, "commit", "-qm", "f"); git(here, "push", "-q", "origin", "feature");
  const moved = await a.moves.send(session, "there");
  assert.equal(git(moved.directory, "branch", "--show-current"), "feature");
  assert.equal(git(moved.directory, "rev-parse", "HEAD"), git(here, "rev-parse", "HEAD"));
});

for (const [what, dirty] of Object.entries<(there: string) => void>({
  "a changed file": (there) => put(there, "keep.txt", "mine\n"),
  "an untracked file": (there) => put(there, "raw.bin", "mine"),
  "a staged change": (there) => { put(there, "keep.txt", "mine\n"); git(there, "add", "-A"); },
  "an ignored file where a new one goes": (there) => { put(there, ".git/info/exclude", "raw.bin\n"); put(there, "raw.bin", "mine"); },
  "another branch": (there) => void git(there, "checkout", "-qb", "other"),
  "a merge that isn't finished": (there) => put(there, ".git/MERGE_HEAD", `${git(there, "rev-parse", "HEAD")}\n`),
})) test(`a folder there with ${what} isn't touched`, async () => {
  const { a, here, there, session } = await pair();
  change(here); dirty(there);
  const [files, status, head] = JSON.parse(state(there));
  const moved = await a.moves.send(session, "there");
  assert.notEqual(moved.directory, there);
  assert.deepEqual(JSON.parse(state(there)).slice(0, 3), [files, status, head]);
  const { ".env": _, ...sent } = all(here);
  assert.deepEqual(all(moved.directory), sent);
});
