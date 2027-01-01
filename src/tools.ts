import type { Computers } from "./computers.ts";
import * as remote from "./computers.ts";
import { distill } from "./distill.ts";
import { inWords, type Limits } from "./limits.ts";
import { runShell } from "./run.ts";

type Json = any;
const object = (properties: Json, required: string[] = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const text = (description: string) => ({ type: "string", description });

export interface Waiting { id: string; sessionID: string; title: string; command: string; answer: (secret: string | null) => void }
/** Passwords are typed in the desktop window. The window asks here for what is waiting, and answers over RPC. */
export const waiting: Map<string, Waiting> = ((globalThis as Json).__opopencode_secrets ??= new Map());

const assert = (ctx: Json, call: Json, action: string, resources: string[], metadata: Json = {}) =>
  ctx.permission.assert({ sessionID: call.sessionID, agent: call.agent, action, resources, metadata, source: { type: "tool", messageID: call.messageID, id: call.id } });

export async function addTools(ctx: Json, computers: Computers, limits: () => Promise<Limits[]>) {
  const cwd: string = ctx.location.directory;
  const tools: Json[] = [
    {
      name: "run_check",
      description: "Run a test, lint or build command. Passing checks return one line; failing ones return only the lines about what failed. Prefer it over the shell tool for checks.",
      input: object({ command: text("The shell command to run in the project folder"), timeout_seconds: { type: "number", description: "Default 300" } }, ["command"]),
      async execute(input: Json, call: Json) {
        await assert(ctx, call, "shell", [input.command], { command: input.command });
        const ran = await runShell(input.command, { cwd, timeout: Math.min(input.timeout_seconds ?? 300, 1800) * 1000, signal: call.signal });
        const output = [ran.stdout, ran.stderr].filter(Boolean).join("\n");
        if (ran.timedOut) return { content: `Timed out.\n${distill(output)}` };
        return { content: ran.code === 0 ? `Passed (${output.split("\n").length} lines of output left out)` : `Failed with exit code ${ran.code}\n\n${distill(output)}` };
      },
    },
    {
      name: "run_with_secret",
      description: "Run a command that needs a password or key. The user types it in a private box and you never see it. Refer to it in the command as the environment variable SECRET_INPUT ($SECRET_INPUT in bash, %SECRET_INPUT% in cmd).",
      input: object({ command: text("The command, using SECRET_INPUT"), reason: text("What the secret is and why it is needed, in one short line") }),
      async execute(input: Json, call: Json) {
        await assert(ctx, call, "shell", [input.command], { command: input.command });
        const secret = await new Promise<string | null>((resolve) => {
          const done = (value: string | null) => { clearTimeout(timer); waiting.delete(call.id); resolve(value); };
          const timer = setTimeout(() => done(null), 5 * 60_000);
          call.signal?.addEventListener("abort", () => done(null), { once: true });
          waiting.set(call.id, { id: call.id, sessionID: call.sessionID, title: input.reason, command: input.command, answer: done });
          for (const announce of announcers) announce({ id: call.id, sessionID: call.sessionID, title: input.reason, command: input.command });
        });
        if (!secret) return { content: "The user didn't enter it. The command did not run." };
        const ran = await runShell(input.command, { cwd, env: { ...process.env, SECRET_INPUT: secret }, timeout: 300_000, signal: call.signal });
        return { content: `Exit code ${ran.code}\n${distill([ran.stdout, ran.stderr].join("\n").replaceAll(secret, "[hidden]"))}` };
      },
    },
    {
      name: "ask_user_async",
      description: "Ask the user a question and keep working. Their answer arrives later as a message. Use the question tool instead when you can't go on without the answer.",
      input: object({ question: text("The question"), options: { type: "array", items: object({ label: text("Short choice"), description: text("What it means") }, ["label"]) } }),
      async execute(input: Json, call: Json) {
        const form = await ctx.session.form.create({
          sessionID: call.sessionID, title: "Question", metadata: { opopencodeAsync: true, question: input.question },
          fields: [{ key: "answer", type: "string", title: "Question", description: input.question, options: input.options.map((each: Json) => ({ value: each.label, label: each.label, ...(each.description ? { description: each.description } : {}) })), custom: true }],
        });
        asked.set(form.id ?? form.data?.id, { question: input.question, ctx });
        return { content: "Asked. Go on with other work; the answer will arrive as a message." };
      },
    },
    {
      name: "usage_limits",
      description: "How much of the user's ChatGPT, Antigravity and Vibe plans is used, whether spending is ahead of pace, and when each limit resets.",
      input: object({}),
      async execute() {
        return { content: (await limits()).map((each) => `${each.name}: ${each.error ?? each.windows.map((window) => inWords(window)).join("; ")}`).join("\n") };
      },
    },
    {
      name: "computers",
      description: "The user's other linked computers, and their recent sessions. Without `computer`, lists the computers.",
      input: object({ computer: text("A linked computer's name") }, []),
      async execute(input: Json) {
        if (!input.computer) return { content: (await computers.list()).map((each) => each.name).join("\n") || "No computer is linked. The user can link one in Settings, Servers." };
        return { content: (await remote.sessionsOn(await computers.named(input.computer))).map((each) => `${each.id}  ${each.title}  (${each.directory})`).join("\n") || "No sessions there." };
      },
    },
    {
      name: "computer_session_read",
      description: "Read a session on another linked computer.",
      input: object({ computer: text("The computer's name"), session: text("The session id, from `computers`") }),
      async execute(input: Json) { return { content: await remote.read(await computers.named(input.computer), input.session) }; },
    },
    {
      name: "computer_session_send",
      description: "Send a message to a session on another linked computer, or start one there. Only when the user asked for it.",
      input: object({ computer: text("The computer's name"), message: text("What to tell the agent there"), session: text("An existing session's id"), directory: text("For a new session: the folder on that computer"), wait: { type: "boolean", description: "Wait for its reply, up to 10 minutes" } }, ["computer", "message"]),
      async execute(input: Json, call: Json) {
        const computer = await computers.named(input.computer);
        await assert(ctx, call, "opopencode_computer", [computer.name], { message: input.message });
        if (input.session) return { content: await remote.send(computer, input.session, input.message, input.wait === true) };
        if (!input.directory) throw new Error("Give a session id, or a directory to start a new session in");
        return { content: `Started session ${await remote.start(computer, input.directory, input.message)}` };
      },
    },
  ];
  await ctx.tool.transform((editor: Json) => { for (const tool of tools) editor.add({ ...tool, options: { codemode: false } }); });
}

/** Questions whose agents went on working, until the answer is sent to them. */
export const asked: Map<string, { question: string; ctx: Json }> = ((globalThis as Json).__opopencode_asked ??= new Map());

/** Tells the open windows that a command waits for a password. */
export const announcers: Set<(each: Json) => void> = ((globalThis as Json).__opopencode_announce ??= new Set());
