import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const windows = process.platform === "win32";
const DENIED = JSON.stringify({ decision: "deny", reason: "Tools are off while writing a summary." });

/** Written beside its place and moved over it, so a run that reads it meanwhile never sees half a file. */
async function publish(path: string, body: string) {
  if ((await readFile(path, "utf8").catch(() => null)) === body) return;
  const staged = `${path}.${randomUUID()}.tmp`;
  await writeFile(staged, body);
  if (!windows) await chmod(staged, 0o755);
  await rename(staged, path);
}

/** A settings folder for Antigravity whose own hook refuses every tool, for titles, summaries and commit messages. */
export async function toolless(root = join(homedir(), ".local", "share", "opopencode")): Promise<string> {
  const folder = join(root, "antigravity-no-tools");
  const config = join(folder, "config");
  await mkdir(config, { recursive: true });
  const script = join(config, windows ? "deny.cmd" : "deny.sh");
  await publish(script, windows ? `@echo off\r\necho ${DENIED}\r\n` : `#!/bin/sh\necho '${DENIED}'\n`);
  await publish(join(config, "hooks.json"), JSON.stringify({ "opopencode": { PreToolUse: [{ matcher: "*", hooks: [{ command: `"${script}"`, timeout: 10 }] }] } }));
  return folder;
}
