import assert from "node:assert/strict";
import { test } from "node:test";

import { run, runShell } from "../src/run.ts";

const windows = process.platform === "win32";
/** A program that starts another and waits for it. The inner one says its id, then holds the output open. */
const nested = `require("node:child_process").spawn(process.execPath, ["-e", "console.log(process.pid); setTimeout(() => {}, 20000)"], { stdio: "inherit" })`;
const gone = async (pid: number) => {
  for (let tries = 0; tries < 100; tries++) {
    try { process.kill(pid, 0); } catch { return true; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
};

test("a command that takes too long ends with all it started", async () => {
  const began = Date.now();
  const ran = await run(process.execPath, ["-e", nested], { timeout: 2_000 });
  assert.equal(ran.timedOut, true);
  assert.ok(Date.now() - began < 12_000, "it waited for what the command had started");
  assert.ok(Number(ran.stdout) > 0);
  assert.equal(ran.code, null);
  assert.equal(await gone(Number(ran.stdout)), true);
});

test("Stop ends a shell command with all it started", { skip: windows }, async () => {
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 500);
  const began = Date.now();
  const ran = await runShell("sleep 20 & echo $!; sleep 20 | cat; echo after", { signal: stop.signal });
  assert.ok(Date.now() - began < 5_000);
  assert.equal(ran.timedOut, false);
  assert.ok(!ran.stdout.includes("after"));
  assert.equal(await gone(Number(ran.stdout)), true);
});

test("what was stopped didn't succeed, also when its shell had ended well", { skip: windows }, async () => {
  const command = "sleep 20 & echo $!; exit 0";
  const late = await runShell(command, { timeout: 500 });
  assert.deepEqual([late.code, late.timedOut, await gone(Number(late.stdout))], [null, true, true]);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 300);
  const stopped = await runShell(command, { timeout: 400, signal: stop.signal });
  assert.deepEqual([stopped.code, stopped.timedOut, await gone(Number(stopped.stdout))], [null, false, true]);
});

test("one that left the group is not waited for", { skip: windows }, async () => {
  const away = `const child = require("node:child_process").spawn("sleep", ["8"], { stdio: "inherit", detached: true }); console.log(child.pid); setTimeout(() => {}, 20000)`;
  const began = Date.now();
  const ran = await run(process.execPath, ["-e", away], { timeout: 1_000 });
  const pid = Number(ran.stdout);
  // 0 would be this test's own group.
  assert.ok(pid > 0);
  process.kill(pid);
  assert.ok(ran.timedOut && Date.now() - began < 6_000);
});

test("a command stopped before it began doesn't run", async () => {
  const ran = await run(process.execPath, ["-e", "console.log('ran')"], { signal: AbortSignal.abort() });
  assert.deepEqual(ran, { code: null, stdout: "", stderr: "", timedOut: false });
});

test("an ordinary command keeps its code, its output and its input", async () => {
  const ran = await run(process.execPath, ["-e", "process.stdin.pipe(process.stdout); console.error('err'); process.exitCode = 3"], { input: "in" });
  assert.deepEqual(ran, { code: 3, stdout: "in", stderr: "err\n", timedOut: false });
  await assert.rejects(run("opopencode-no-such-program", []), { code: "ENOENT" });
});
