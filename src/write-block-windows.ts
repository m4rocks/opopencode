// The write block on Windows: Microsoft's MXC ProcessContainer through its `wxc-exec.exe`. Ported from m4code.
// MXC is not part of Windows and not a dependency here; it is used when the computer has it.
//
// What MXC does not do itself, found by trying:
// - A rule holds for its place in its parent folder, not for the path: a program that may rename a folder above it can
//   build the path anew. So in each such folder a file is held open, which Windows lets nobody rename past.
// - A rule on a link holds what it points to, not the link, so a writable folder that may be a planted link is refused.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, release } from "node:os";
import { dirname, join, resolve } from "node:path";

import { configFolder } from "./computers.ts";
import { CACHES } from "./write-block-mac.ts";
import { base, real, type Rules, within } from "./write-block.ts";

/** Where `wxc-exec.exe` is: named by the user, in the plugin's data folder (not its own, which OpenCode watches and updates replace), or on PATH. */
export function wxcExec(): string | null {
  const named = process.env.OPOPENCODE_WXC;
  if (named) return existsSync(named) ? named : null;
  const installed = join(dirname(base), "mxc", "node_modules", "@microsoft", "mxc-sdk", "bin", process.arch === "arm64" ? "arm64" : "x64", "wxc-exec.exe");
  if (existsSync(installed)) return installed;
  return (process.env.PATH ?? "").split(";").map((folder) => join(folder, "wxc-exec.exe")).find((path) => existsSync(path)) ?? null;
}

/** Git Bash needs things of Windows that the container doesn't give it, so every command would be refused. */
export function shellProblem(directory: string): string | null {
  const named = [directory, join(directory, ".opencode"), configFolder()].flatMap((folder) => ["opencode.jsonc", "opencode.json"].map((name) => {
    try { return /^\s*(?:\{\s*)?"shell"\s*:\s*"([^"]+)"/m.exec(readFileSync(join(folder, name), "utf8"))?.[1]; } catch { return undefined; }
  })).find(Boolean) ?? process.env.SHELL ?? "";
  return /(?:^|[\\/])(?:ba)?sh(?:\.exe)?$/i.test(named) ? "Git Bash can't run with this on. It needs PowerShell as OpenCode's shell" : null;
}

const compiler = () => join(process.env.SystemRoot || "C:\\Windows", "Microsoft.NET", process.arch === "arm64" ? "FrameworkArm64" : "Framework64", "v4.0.30319", "csc.exe");

export function unavailable(): string | null {
  // Windows 11 24H2, the first with the container MXC needs.
  if (Number(release().split(".")[2]) < 26100) return "Needs Windows 11 24H2 or newer";
  const exe = wxcExec();
  if (exe === null) return "Needs Microsoft's MXC, which isn't installed";
  if (!existsSync(compiler())) return "Needs the .NET Framework compiler that comes with Windows";
  try {
    const found = JSON.parse(execFileSync(exe, ["--probe"], { encoding: "utf8", timeout: 20_000, windowsHide: true }));
    return found.tier === "base-container" && found.probes?.baseContainerSupportsDenyPaths === true && found.probes.baseContainerSupportsIngressHostLoopbackAllow === true ? null : "This Windows can't enforce it";
  } catch {
    return "MXC could not check this computer";
  }
}

let drives: { root: string; type: string; format: string }[] | null = null;
function fixed(): string[] {
  drives ??= execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[IO.DriveInfo]::GetDrives() | Where-Object IsReady | ForEach-Object { $_.Name + '|' + $_.DriveType + '|' + $_.DriveFormat }"], { encoding: "utf8", timeout: 20_000, windowsHide: true })
    .split(/\r?\n/).flatMap((line) => { const [root, type, format] = line.split("|"); return root && type && format ? [{ root, type, format }] : []; });
  return drives.filter((drive) => drive.type === "Fixed" && (drive.format === "NTFS" || drive.format === "ReFS")).map((drive) => drive.root);
}

/** Why the rules can't be trusted to hold at `path`, or null. */
export const unholdable = (path: string): string | null =>
  !path.startsWith("\\\\") && fixed().some((root) => within(path, root)) ? null : "The project is not on a local NTFS drive";

const isLink = (path: string) => { try { return lstatSync(path).isSymbolicLink(); } catch { return false; } };

const held = new Map<string, [number, string]>();
/** libuv's flag for "nobody else may open this". */
const EXCLUSIVE = 0x1000_0000;
function pin(folder: string) {
  if (held.has(folder)) return;
  for (const name of readdirSync(folder)) if (name.startsWith(".opopencode-hold-")) try { rmSync(join(folder, name), { force: true }); } catch {}
  const path = join(folder, `.opopencode-hold-${process.pid}`);
  held.set(folder, [openSync(path, constants.O_CREAT | constants.O_RDWR | EXCLUSIVE, 0o600), path]);
}
/** Of one folder, or of all. */
export function unpin(only?: string) {
  for (const [folder, [file, path]] of held) {
    if (only !== undefined && folder.toLowerCase() !== only.toLowerCase()) continue;
    try { closeSync(file); rmSync(path, { force: true }); } catch {}
    held.delete(folder);
  }
}

/** The session's file: lines of `NAME=value` for the program, an empty line, then the MXC policy with three gaps. */
export function spec(rules: Rules, home = homedir()): string {
  const exe = wxcExec()!;
  const local = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  const env: Record<string, string> = { TEMP: rules.scratch, TMP: rules.scratch, TMPDIR: rules.scratch };
  // Inside the container %LOCALAPPDATA% is the container's own, so tools are told where their caches are.
  const caches = CACHES.filter((path) => !path.startsWith("Library/")).map((path) => join(home, path));
  for (const [name, path] of [["npm_config_cache", "npm-cache"], ["PIP_CACHE_DIR", "pip\\Cache"], ["UV_CACHE_DIR", "uv\\cache"], ["GOCACHE", "go-build"], ["YARN_CACHE_FOLDER", "Yarn\\Cache"], ["PLAYWRIGHT_BROWSERS_PATH", "ms-playwright"], ["npm_config_store_dir", "pnpm\\store"], ["pnpm_config_store_dir", "pnpm\\store"]] as const) {
    if (process.env[name] === undefined) env[name] = join(local, path);
    if (process.env[name] ?? env[name]) caches.push(process.env[name] || env[name]!);
  }
  caches.push(join(rules.project.slice(0, 3), ".pnpm-store"));
  // A cache must be there to be allowed. One is made where the folder it goes in exists.
  for (const path of caches) if (!existsSync(path) && existsSync(dirname(path)) && unholdable(real(path)) === null) mkdirSync(path, { recursive: true });
  for (const path of Object.values(env)) if (unholdable(real(path)) === null) mkdirSync(path, { recursive: true });
  const needed = [rules.project, ...rules.worktrees.filter((path) => unholdable(path) === null), ...(rules.repository ? [rules.repository] : []), rules.scratch, ...rules.state];
  const wanted = [...needed, ...caches.filter((path) => existsSync(path) && unholdable(real(path)) === null)];
  // Where it may write, an earlier command could have put a link in place of a folder that is given next.
  const planted = (path: string) => {
    for (let at = resolve(path); dirname(at) !== at; at = dirname(at)) if (isLink(at) && wanted.some((folder) => within(real(dirname(at)), real(folder)))) return at;
    return null;
  };
  for (const path of needed) {
    const link = planted(path);
    if (link !== null) throw new Error(`Writes can't be kept in this project while “${link}” is a link a command could have put there`);
  }
  const writable = [...new Set(wanted.filter((path) => planted(path) === null).map((path) => real(path)))];
  // A rule whose parent folder is missing is silently not there.
  const protect = (paths: string[]) => [...new Set(paths.flatMap((path) => {
    const link = planted(path);
    if (link !== null) throw new Error(`Writes can't be kept in this project while “${link}” is a link`);
    const at = real(path);
    if (unholdable(at) !== null) return [];
    mkdirSync(dirname(at), { recursive: true });
    return [at];
  }))];
  const [kept, secret] = [protect(rules.kept), protect(rules.secret)];
  for (const path of [...kept, ...secret]) if (writable.some((root) => dirname(path).toLowerCase() !== root.toLowerCase() && within(dirname(path), root))) pin(dirname(path));
  const policy = {
    version: "1.0.0",
    containment: "processcontainer",
    process: { commandLine: "@COMMAND@", cwd: "@CWD@", env: "@ENV@" },
    filesystem: { readonlyPaths: [...new Set(["C:\\", ...fixed(), ...kept])], readwritePaths: writable, deniedPaths: secret },
    // The block is about writes.
    network: { egress: { default: "allow" }, ingress: { default: "allow", hostLoopback: "allow" } },
    ui: { disable: false, clipboard: "none", injection: false },
  };
  return [`@wxc=${exe}`, ...Object.entries(env).map(([name, value]) => `${name}=${value}`), "", JSON.stringify(policy)].join("\n");
}

/** A program with the shell's own name, so OpenCode starts it as it would the shell. Built by Windows' own compiler. */
const LAUNCHER = String.raw`
using System; using System.Collections; using System.Collections.Generic; using System.Diagnostics; using System.IO; using System.Runtime.InteropServices; using System.Text;
static class Launcher {
  [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] info, int length);
  [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  // If this program is killed, Windows closes the job and ends all it started. On a normal end the limit is lifted
  // first, so what a command left running stays, as without the launcher.
  static void KillWithMe(IntPtr job, bool kill) {
    var info = new byte[IntPtr.Size == 8 ? 144 : 112];
    if (kill) info[17] = 0x20;
    SetInformationJobObject(job, 9, info, info.Length);
  }
  static string Env(string name) { var value = Environment.GetEnvironmentVariable(name); return string.IsNullOrEmpty(value) ? null : value; }
  static string Json(string text) {
    var all = new StringBuilder("\"");
    foreach (var c in text) { if (c == '"' || c == '\\') all.Append('\\').Append(c); else if (c < ' ') all.AppendFormat("\\u{0:x4}", (int)c); else all.Append(c); }
    return all.Append('"').ToString();
  }
  static int Run(string program, string arguments) {
    var start = new ProcessStartInfo(program, arguments) { UseShellExecute = false };
    using (var child = Process.Start(start)) { child.WaitForExit(); return child.ExitCode; }
  }
  static int Main() {
    var job = CreateJobObject(IntPtr.Zero, null);
    KillWithMe(job, true); AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle);
    try { return Start(); } finally { KillWithMe(job, false); }
  }
  static int Start() {
    var real = Env("OPOPENCODE_SHELL"); var spec = Env("OPOPENCODE_SPEC");
    // "__SESSIONS__" is replaced with the sessions folder when this launcher is built. A spec anywhere else —
    // including one a held command wrote in the project — is not trusted and runs nothing. OpenCode names the session
    // of every agent's command, so one without is the user's own ("!" in the message box) and runs as it is.
    var sessions = "__SESSIONS__";
    if (spec == null && Env("OPENCODE_SESSION_ID") != null) spec = Path.Combine(sessions, Env("OPENCODE_SESSION_ID"));
    foreach (var name in new[] { "OPOPENCODE_SHELL", "OPOPENCODE_SPEC", "OPOPENCODE_SESSIONS" }) Environment.SetEnvironmentVariable(name, null);
    // The arguments exactly as they came: cmd.exe and other shells have quoting rules of their own.
    var line = Environment.CommandLine;
    var end = line.StartsWith("\"") ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
    var tail = end <= 0 || end >= line.Length ? "" : line.Substring(end).TrimStart();
    if (real != null && spec == null) return Run(real, tail);
    if (real == null || !string.Equals(Path.GetDirectoryName(Path.GetFullPath(spec)), Path.GetFullPath(sessions), StringComparison.OrdinalIgnoreCase)) { Console.Error.WriteLine("OPopencode couldn't tell whether this command may write outside the project, so it did not run."); return 126; }
    if (!File.Exists(spec)) { Console.Error.WriteLine("OPopencode couldn't tell whether this command may write outside the project, so it did not run."); return 126; }
    var lines = File.ReadAllText(spec).Split('\n');
    if (lines[0] == "open") return Run(real, tail);
    // MSYS needs named objects the container doesn't give it, and fails with a wall of text.
    var shell = Path.GetFileName(real).ToLowerInvariant();
    if (shell == "bash.exe" || shell == "sh.exe") { Console.Error.WriteLine("Git Bash can't run while writes are kept in the project. Set OpenCode's shell to PowerShell, or turn off Only write in this project."); return 126; }
    var env = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    foreach (DictionaryEntry each in Environment.GetEnvironmentVariables()) env[(string)each.Key] = (string)each.Value;
    env.Remove("OPENCODE_SERVER_PASSWORD"); env.Remove("OPENCODE_PASSWORD");
    var at = 1;
    for (; lines[at] != ""; at++) { var cut = lines[at].IndexOf('='); env[lines[at].Substring(0, cut)] = lines[at].Substring(cut + 1); }
    var all = new List<string>();
    foreach (var each in env) if (each.Key.Length > 0 && each.Key.IndexOf('=') < 0) all.Add(Json(each.Key + "=" + each.Value));
    var policy = lines[at + 1]
      .Replace("\"@ENV@\"", "[" + string.Join(",", all.ToArray()) + "]")
      .Replace("\"@CWD@\"", Json(Environment.CurrentDirectory))
      .Replace("\"@COMMAND@\"", Json("\"" + real + "\" " + tail));
    var folder = Path.Combine(Path.GetDirectoryName(Path.GetDirectoryName(spec)), "run");
    Directory.CreateDirectory(folder);
    var config = Path.Combine(folder, Guid.NewGuid().ToString("N") + ".json");
    File.WriteAllText(config, policy, new UTF8Encoding(false));
    try { return Run(lines[0].Substring(5), "--config \"" + config + "\""); }
    finally { try { File.Delete(config); } catch {} }
  }
}
`;

export function launcher(folder: string, name: string): string {
  const text = LAUNCHER.replaceAll("__SESSIONS__", join(base, "sessions").replaceAll("\\", "\\\\").replaceAll('"', '\\"'));
  // A new version gets a new folder: a running launcher can't be replaced.
  const own = join(folder, createHash("sha256").update(text).digest("hex").slice(0, 12));
  const path = join(own, name);
  if (existsSync(path)) return path;
  mkdirSync(own, { recursive: true });
  // The environment's values reach the policy through it, so what a crash left goes now.
  rmSync(join(base, "run"), { recursive: true, force: true });
  const source = join(own, "launcher.cs");
  writeFileSync(source, text);
  execFileSync(compiler(), ["/nologo", "/optimize", `/out:${path}`, source], { windowsHide: true, timeout: 60_000, stdio: "ignore" });
  return path;
}
