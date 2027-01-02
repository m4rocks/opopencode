import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { delimiter, extname, isAbsolute, join, relative, resolve } from "node:path";

import { distill } from "./distill.ts";
import { type Ran, run } from "./run.ts";
import { announcers, assert, object, text, type Tool, waiting } from "./tools.ts";

type Json = any;
type Options = { cwd: string; timeout: number; signal?: AbortSignal };

/** What the tests replace: who runs things as administrator. */
export interface System {
  platform: NodeJS.Platform;
  sudo: string;
  /** Starts PowerShell with this encoded script as administrator, and ends when it does. */
  elevate(encoded: string, options: Options): Promise<Ran>;
}

const windowsFolder = process.env.SystemRoot ?? "C:\\Windows";
const powershell = `${windowsFolder}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
/** Goes before what Windows said when it did not start the command: the prompt was refused, or nobody answered it. */
const REFUSED = "opopencode-refused:";

/** The one line that makes Windows ask. Nothing of the command is in it, except inside `encoded`. */
export const elevator = (encoded: string) =>
  `[Console]::OutputEncoding = [Text.Encoding]::UTF8; try { $p = Start-Process -FilePath '${powershell.replaceAll("'", "''")}' -Verb RunAs -WindowStyle Hidden -PassThru -ArgumentList '-NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}' -ErrorAction Stop; $p.WaitForExit() } catch { [Console]::Out.Write('${REFUSED}' + $_.Exception.Message) }`;

const system: System = {
  platform: process.platform,
  // By its full path: an agent can put a `sudo` of its own in a folder on the PATH.
  sudo: "/usr/bin/sudo",
  elevate: (encoded, options) => run(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", elevator(encoded)], options),
};

const LONGEST = 30 * 60_000;
const PATIENCE = 5 * 60_000;
const LEFT_RUNNING = "It may still be running as administrator: only an administrator can stop it.";
const DECLINED = "The user declined, or didn't answer. The command did not run, and that is final: don't ask again or try another way, unless the user tells you to.";
/** Characters that would show the user another command than the one that runs. */
const UNSEEN = /(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** The folder a command may run in: one inside the project, without links that lead out of it. */
async function folderOf(project: string, asked?: string): Promise<string> {
  const [root, folder] = await Promise.all([realpath(project), realpath(resolve(project, asked ?? "."))]).catch(() => { throw new Error(`${asked ?? project} is not a folder`); });
  const inside = relative(root, folder);
  if (isAbsolute(inside) || /^\.\.([\\/]|$)/.test(inside)) throw new Error("`cwd` has to be inside the project");
  if (!(await lstat(folder)).isDirectory()) throw new Error(`${asked} is not a folder`);
  return folder;
}

/** A Windows program by its full path, so the user sees which one runs. */
async function programOf(name: string, folder: string): Promise<string> {
  const extensions = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";").filter(Boolean);
  const endings = extensions.includes(extname(name).toLowerCase()) ? [""] : extensions;
  const places = /[\\/]/.test(name) ? [folder] : (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const place of places) for (const ending of endings) {
    const path = resolve(place, name + ending);
    // Not `stat`: the Store's app aliases are links that can't be followed.
    const found = await lstat(path).catch(() => null);
    if (found?.isFile() || found?.isSymbolicLink()) return path;
  }
  throw new Error(`${name} was not found, so nothing ran`);
}

/** An argument as Windows programs split their command line: backslashes count only before a quote. */
export const windowsArgument = (word: string): string =>
  word !== "" && !/[\s"]/.test(word) ? word : `"${word.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;

/** The command as one line that reads back as the same words, as its system writes them. */
export const shown = (words: string[], windows = process.platform === "win32"): string =>
  words.map(windows ? windowsArgument : (word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)).join(" ");

/** An argument for a batch file, which cmd reads first: `%NAME%` expands even inside quotes, and a line break ends the command. */
export function batchArgument(word: string): string {
  if (/[\r\n\0]/.test(word)) throw new Error("A batch file can't take an argument with a line break");
  if (/^[\w./\\:+-]+$/.test(word)) return word;
  // An empty piece of a variable between the percent signs, so that no variable's name can form.
  return `"${word.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, "$1$1").replaceAll("%", "%%cd:~,%")}"`;
}

const startOf = (program: string, args: string[]): { file: string; line: string } =>
  /\.(cmd|bat)$/i.test(program)
    ? { file: join(windowsFolder, "System32", "cmd.exe"), line: `/e:ON /v:OFF /d /s /c "${[`"${program}"`, ...args.map(batchArgument)].join(" ")}"` }
    : { file: program, line: args.map(windowsArgument).join(" ") };

const KEEP = 500_000;
/**
 * Runs as administrator, whose programs can't share the output of one that is not. So it sends what the command printed over
 * a named pipe: `token`, the exit code or "failed", and the output. The command itself is data, so nothing in it can end a string.
 */
export const inner = (data: { pipe: string; token: string; file: string; line: string; cwd: string }): string => `
$ErrorActionPreference = 'Stop'
$d = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(JSON.stringify(data)).toString("base64")}')))
$pipe = New-Object IO.Pipes.NamedPipeClientStream('.', $d.pipe, [IO.Pipes.PipeDirection]::Out)
$pipe.Connect(10000)
try {
  $i = New-Object Diagnostics.ProcessStartInfo
  $i.FileName = $d.file; $i.Arguments = $d.line; $i.WorkingDirectory = $d.cwd
  $i.UseShellExecute = $false; $i.CreateNoWindow = $true
  $i.RedirectStandardInput = $true; $i.RedirectStandardOutput = $true; $i.RedirectStandardError = $true
  $i.StandardOutputEncoding = [Text.Encoding]::UTF8; $i.StandardErrorEncoding = [Text.Encoding]::UTF8
  $p = [Diagnostics.Process]::Start($i)
  $p.StandardInput.Close()
  $from = @($p.StandardOutput, $p.StandardError)
  $part = @((New-Object char[] 8192), (New-Object char[] 8192))
  $all = @((New-Object Text.StringBuilder), (New-Object Text.StringBuilder))
  [Threading.Tasks.Task[]]$reads = @($from[0].ReadAsync($part[0], 0, 8192), $from[1].ReadAsync($part[1], 0, 8192))
  $open = 2
  $until = $null
  while ($open -gt 0) {
    # Something it left running can hold its output open for ever.
    if ($p.HasExited) { if ($until -eq $null) { $until = [DateTime]::UtcNow.AddSeconds(2) } elseif ([DateTime]::UtcNow -gt $until) { break } }
    $n = [Threading.Tasks.Task]::WaitAny($reads, 200)
    if ($n -lt 0) { continue }
    $count = $reads[$n].Result
    if ($count -eq 0) {
      # Never done, so that only the other one is waited for.
      $reads[$n] = (New-Object 'Threading.Tasks.TaskCompletionSource[int]').Task
      $open--
      continue
    }
    # Read to the end all the same, or the command would wait for a reader.
    if ($all[$n].Length -lt ${KEEP}) { [void]$all[$n].Append($part[$n], 0, $count) }
    $reads[$n] = $from[$n].ReadAsync($part[$n], 0, 8192)
  }
  $p.WaitForExit()
  $said = "$($p.ExitCode)\`n" + $all[0].ToString() + "\`n" + $all[1].ToString()
} catch { $said = "failed\`n$_" }
$b = [Text.Encoding]::UTF8.GetBytes($d.token + "\`n" + $said)
$pipe.Write($b, 0, $b.Length); $pipe.Flush(); $pipe.WaitForPipeDrain(); $pipe.Dispose()
`;

/** Ends when `work` does, its time is up or the user stops it: a command that runs as administrator can't be made to end. */
async function patiently(work: Promise<Ran>, { timeout, signal }: Options): Promise<Ran | null> {
  // Stopping it fails for a program of another user, which changes nothing about how it ends.
  const ended = work.catch((error) => { if (signal?.aborted) return null; throw error; });
  let over = () => {};
  const end = new Promise<null>((resolve) => { over = () => resolve(null); });
  const timer = setTimeout(over, timeout);
  signal?.addEventListener("abort", over, { once: true });
  if (signal?.aborted) over();
  try { return await Promise.race([ended, end]); } finally { clearTimeout(timer); signal?.removeEventListener("abort", over); }
}

/** What a command run through the prompt of Windows printed and how it ended, or null when it was left running. */
export async function runElevated(program: string, args: string[], options: Options, elevate = system.elevate): Promise<{ code: number; output: string } | null> {
  const token = randomUUID();
  const pipe = `opopencode-${randomUUID()}`;
  const script = inner({ pipe, token, ...startOf(program, args), cwd: options.cwd });
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  if (elevator(encoded).length > 30_000) throw new Error("The command is too long for Windows to run as administrator");
  let hear = (_: string) => {};
  const heard = new Promise<string>((resolve) => { hear = resolve; });
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    const parts: Buffer[] = [];
    let size = 0;
    socket.on("error", () => {});
    socket.on("data", (part: Buffer) => { size += part.length; if (size > 8 * KEEP + 1024) socket.destroy(); else parts.push(part); });
    // Others on this PC could write to the pipe, but only the program started here knows the token.
    socket.on("end", () => { const said = Buffer.concat(parts).toString("utf8"); if (said.startsWith(`${token}\n`)) hear(said.slice(token.length + 1)); });
  });
  // For all, since the prompt can be answered with another account than this one.
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen({ path: `\\\\.\\pipe\\${pipe}`, writableAll: true, readableAll: true }, resolve); });
  try {
    const ran = await patiently(elevate(encoded, { ...options, timeout: options.timeout + 5_000 }), options);
    if (ran === null || ran.timedOut || options.signal?.aborted) return null;
    const refused = ran.stdout.indexOf(REFUSED);
    if (refused >= 0) throw new Error(`Windows did not start the command: ${ran.stdout.slice(refused + REFUSED.length).trim()} ${DECLINED}`);
    // The last of the pipe can come after the program that wrote it has ended.
    const said = await Promise.race([heard, new Promise<null>((resolve) => setTimeout(resolve, 2_000, null))]);
    if (said === null) throw new Error("Windows accepted the prompt, but how the command ended was not heard");
    const end = said.indexOf("\n");
    if (!/^-?\d+$/.test(said.slice(0, end))) throw new Error(`Windows could not start the command: ${said.slice(end + 1).trim()}`);
    return { code: Number(said.slice(0, end)), output: said.slice(end + 1) };
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
}

/**
 * What sudo starts. It drops the input the password came through before the command exists, since sudo leaves the password
 * unread when its rules ask for none. Then it says that sudo let it in, which tells a refusal from a command that failed.
 */
const LET_IN = 'exec </dev/null; printf "%s\\n" "$0"; exec "$@"';
/**
 * On a Mac whose sudo takes Touch ID, `-S` would first wait for a finger on that Mac. With a helper program (`-A`) it doesn't.
 * The helper has sudo's own input, so `cat -` hands the password on, and `-p` is what makes that `-`.
 */
const passwordArgs = (platform: NodeJS.Platform) => (platform === "darwin" ? ["-A", "-p", "-"] : ["-S", "-p", ""]);

async function runSudo(words: string[], password: string, options: Options, { sudo, platform }: System): Promise<{ code: number | null; output: string } | null> {
  const mark = randomUUID();
  // `-k`: a password sudo still remembers doesn't stand in for the user's answer, and this one isn't remembered.
  const ran = await patiently(run(sudo, ["-k", ...passwordArgs(platform), "--", "/bin/sh", "-c", LET_IN, mark, ...words], { ...options, timeout: options.timeout + 5_000, env: { ...process.env, SUDO_ASKPASS: "/bin/cat" }, input: `${password}\n` }), options);
  if (ran === null || ran.timedOut || options.signal?.aborted) return null;
  // A sudo that gives the command a terminal of its own ends its lines as a terminal does.
  const printed = ran.stdout.replaceAll("\r\n", "\n");
  const from = printed.indexOf(`${mark}\n`);
  if (from < 0) throw new Error("sudo did not accept the password, or this user may not use sudo. The command did not run. Tell the user, and try again only if they want to");
  const output = [printed.slice(from + mark.length + 1), ran.stderr].filter(Boolean).join("\n");
  // The command never had it, but could have found the same text elsewhere.
  return { code: ran.code, output: output.includes(password) ? "What it printed can't be shown." : output };
}

/** Waits for the password typed in the plugin's private box, or null when none comes. */
function password(call: Json, title: string, command: string): Promise<string | null> {
  return new Promise((resolve) => {
    const gone = () => done(null);
    const done = (value: string | null) => { clearTimeout(timer); call.signal?.removeEventListener("abort", gone); waiting.delete(call.id); resolve(value || null); };
    const timer = setTimeout(gone, PATIENCE);
    if (call.signal?.aborted) return gone();
    call.signal?.addEventListener("abort", gone, { once: true });
    const each = { id: call.id, sessionID: call.sessionID, title, command };
    waiting.set(call.id, { ...each, answer: done });
    for (const announce of announcers) announce(each);
  });
}

/** The forms this plugin waits for, which the event loop in index.ts answers. */
const answers: Map<string, (answer: Record<string, Json> | null) => void> = ((globalThis as Json).__opopencode_answers2 ??= new Map());

/** Asks with a form and not a permission, which auto-accept would answer. */
async function allowed(ctx: Json, call: Json, title: string, detail: string): Promise<boolean> {
  const made = await ctx.session.form.create({
    sessionID: call.sessionID, title, metadata: { kind: "question", opopencode: true },
    fields: [{ key: "answer", type: "string", title, description: detail, required: true, options: [{ value: "Run it", label: "Run it", description: "Windows then asks for an administrator" }, { value: "Decline", label: "Decline", description: "Nothing runs" }] }],
  });
  const formID = made.id ?? made.data?.id;
  const answer = await new Promise<Record<string, Json> | null>((resolve) => {
    const close = () => { void ctx.session.form.cancel({ sessionID: call.sessionID, formID }).catch(() => {}); done(null); };
    const done = (value: Record<string, Json> | null) => { clearTimeout(timer); call.signal?.removeEventListener("abort", close); answers.delete(formID); resolve(value); };
    const timer = setTimeout(close, PATIENCE);
    answers.set(formID, done);
    if (call.signal?.aborted) return close();
    call.signal?.addEventListener("abort", close, { once: true });
  });
  return answer?.answer === "Run it";
}

export function adminTool(ctx: Json, { platform, sudo, elevate }: System = system): Tool {
  return {
    name: "run_as_admin",
    description: "Run one command as administrator (sudo, or the administrator prompt of Windows). The user sees the exact command and approves it every time; you never get the password. It has no input and no terminal, so pass flags such as `-y`. Use it only when a command really needs administrator rights, and join steps that belong together.",
    input: object({
      reason: text("Why it is needed, in one plain sentence the user can judge"),
      command: { type: "array", items: { type: "string" }, minItems: 1, description: 'The program and its arguments, without sudo, such as ["apt-get", "install", "-y", "jq"]. No shell reads it; for shell syntax use ["sh", "-c", "..."], or ["powershell", "-Command", "..."] on Windows' },
      cwd: text("A folder inside the project to run it in (default: the project)"),
    }, ["reason", "command"]),
    async execute(input: Json, call: Json) {
      let words: string[] = input.command;
      const reason = String(input.reason ?? "").trim();
      if (!Array.isArray(words) || !words[0]?.trim() || words.some((word) => typeof word !== "string")) throw new Error("Give `command` as a list of words, the program first");
      if (/^-|(^|[\\/])sudo(\.exe)?$/i.test(words[0].trim())) throw new Error("Leave sudo and its options out of `command`: they are added for you");
      if (words.some((word) => UNSEEN.test(word)) || UNSEEN.test(reason)) throw new Error("`command` or `reason` holds a character the user could not see");
      if (reason === "" || reason.length > 500) throw new Error("Give a short, plain `reason`");
      const folder = await folderOf(ctx.location.directory, input.cwd);
      const windows = platform === "win32";
      if (windows) words = [await programOf(words[0], folder), ...words.slice(1)];
      const command = shown(words, windows);
      if (command.length > 4_000) throw new Error("`command` is too long for the user to check. Split it, or put it in a script they can read");
      // Only what the user's rules refuse stops here. The question itself comes next, whatever the rules allow.
      await assert(ctx, call, "shell", [windows ? command : `sudo ${command}`], { command: windows ? command : `sudo ${command}`, asksItself: true });
      const typed = windows
        ? await allowed(ctx, call, "Run this as administrator?", `${reason}\n\n${command}\n\nIn ${folder}`)
        : await password(call, `Your password, to run a command as administrator: ${reason}`, `sudo ${command}\n\nIn ${folder}`);
      if (!typed) return { content: DECLINED };
      // The question can stay open for a while, and the folder can be another one by now.
      if ((await folderOf(ctx.location.directory, input.cwd)) !== folder) throw new Error("The folder changed while the question was open. The command did not run");
      const options = { cwd: folder, timeout: LONGEST, signal: call.signal };
      const ran = typed === true ? await runElevated(words[0]!, words.slice(1), options, elevate) : await runSudo(words, typed, options, { platform, sudo, elevate });
      if (ran === null) return { content: `${call.signal?.aborted ? "The call was stopped." : "It did not finish in 30 minutes."} ${LEFT_RUNNING}` };
      return { content: `Exit code ${ran.code}\n${distill(ran.output)}`.trim() };
    },
  };
}
