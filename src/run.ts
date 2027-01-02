import { spawn } from "node:child_process";

export interface Ran { code: number | null; stdout: string; stderr: string; timedOut: boolean }

const KEEP = 4 * 1024 * 1024;

/** Runs a program without a shell, so nothing in `args` can be read as a command. */
export function run(program: string, args: string[], options: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv; timeout?: number; signal?: AbortSignal } = {}): Promise<Ran> {
  return start(program, args, options, false);
}

/** Runs one shell command line, as the user's agent would: bash where there is one on POSIX, cmd on Windows. */
export function runShell(command: string, options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; signal?: AbortSignal; shell?: string | undefined } = {}): Promise<Ran> {
  return start(command, [], options, options.shell ?? true);
}

function start(program: string, args: string[], options: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv; timeout?: number; signal?: AbortSignal }, shell: boolean | string): Promise<Ran> {
  // An abort that came before the program is never heard by a listener.
  if (options.signal?.aborted) return Promise.resolve({ code: null, stdout: "", stderr: "", timedOut: false });
  return new Promise((resolve, reject) => {
    // A group of its own on POSIX, so that a stop reaches what the program started too.
    const child = spawn(program, args, { cwd: options.cwd, env: options.env ?? process.env, shell, windowsHide: true, detached: process.platform !== "win32", stdio: "pipe" });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let stopped = false;
    let forced: NodeJS.Timeout | undefined;
    const end = () => { clearTimeout(timer); clearTimeout(forced); options.signal?.removeEventListener("abort", kill); };
    // What was stopped didn't succeed, even if its first program had ended well by then.
    const finish = (code: number | null) => { end(); resolve({ code: stopped ? null : code, stdout, stderr, timedOut }); };
    const kill = () => {
      if (child.pid === undefined || stopped) return;
      stopped = true;
      clearTimeout(timer);
      // A shell's own children outlive it unless the whole tree is stopped, and keep its output open.
      if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => child.kill()).on("close", (code) => { if (code !== 0) child.kill(); });
      else try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      // One that left the group may still hold the output. Nobody waits for that.
      forced = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(null); }, 2_000);
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, options.timeout ?? 60_000);
    options.signal?.addEventListener("abort", kill, { once: true });
    child.stdout.setEncoding("utf8").on("data", (text: string) => { if (stdout.length < KEEP) stdout += text; });
    child.stderr.setEncoding("utf8").on("data", (text: string) => { if (stderr.length < KEEP) stderr += text; });
    child.once("error", (error) => { end(); reject(error); });
    child.once("close", finish);
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
  });
}

/** stdout of a program that has to succeed; its own words when it does not. */
export async function must(program: string, args: string[], options: Parameters<typeof run>[2] = {}): Promise<string> {
  const ran = await run(program, args, options);
  if (ran.code !== 0) throw new Error((ran.stderr || ran.stdout).trim() || `${program} exited with ${ran.code}`);
  return ran.stdout;
}
