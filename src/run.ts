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
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd: options.cwd, env: options.env ?? process.env, shell, windowsHide: true, stdio: "pipe" });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const kill = () => {
      // A shell's own children outlive it on Windows unless the whole tree is stopped.
      if (process.platform === "win32" && child.pid !== undefined) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      else child.kill("SIGKILL");
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, options.timeout ?? 60_000);
    options.signal?.addEventListener("abort", kill, { once: true });
    child.stdout.setEncoding("utf8").on("data", (text: string) => { if (stdout.length < KEEP) stdout += text; });
    child.stderr.setEncoding("utf8").on("data", (text: string) => { if (stderr.length < KEEP) stderr += text; });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", kill);
      resolve({ code, stdout, stderr, timedOut });
    });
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
