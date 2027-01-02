// Slash commands that run here and not in a window, for the apps that show no plugin windows: the phone's. They ask with
// a form, which every app shows, and no model is involved.
import type { Computers } from "./computers.ts";
import { clock, type Limits } from "./limits.ts";
import type { Moves } from "./move.ts";
import type { permissions } from "./permissions.ts";

type Json = any;
type Answer = Record<string, Json> | null;

export interface CommandDeps {
  ask(sessionID: string, title: string, fields: Json[]): Promise<Answer>;
  limits(refresh?: boolean): Promise<Limits[]>;
  switches: Pick<ReturnType<typeof permissions>, "get" | "set">;
  computers: Pick<Computers, "list">;
  moves: Pick<Moves, "send">;
}

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));
const choice = (key: string, title: string, description: string, options: string[]) => ({ key, type: "string", title, description, required: true, custom: false, options: options.map((value) => ({ value, label: value })) });

/** One line for each window of each plan. */
export const limitLines = (plans: Limits[], now = Date.now()) => plans.map(({ name, windows, error }) => [
  name, ...(windows.length > 0 ? windows.map((each) => `  ${each.label}: ${Math.round(each.used)}% used${each.resetsAt === null ? "" : `, resets ${clock(each.resetsAt, now)}`}`) : [`  ${error ?? "Nothing known yet"}`]),
].join("\n")).join("\n\n") || "No connected plan tells its limits.";

export function commands({ ask, limits, switches, computers, moves }: CommandDeps) {
  const tell = (sessionID: string, title: string, text: string) => ask(sessionID, title, [choice("answer", title, text, ["OK"])]);

  async function showLimits(sessionID: string) {
    for (let refresh = false; ; refresh = true) {
      const answer = await ask(sessionID, "Plan limits", [choice("answer", "Plan limits", limitLines(await limits(refresh)), ["Close", "Refresh"])]);
      if (answer?.answer !== "Refresh") return;
    }
  }

  async function changePermissions(sessionID: string) {
    const now = await switches.get({ sessionID });
    const answer = await ask(sessionID, "Permissions of this session", [
      { key: "auto", type: "boolean", title: "Auto-accept permissions", description: "Answers what the agent would ask you.", default: now.auto === true },
      ...(now.problem === null || now.lock ? [{ key: "lock", type: "boolean", title: "Only write in this project", description: "The agent and its commands can't change files anywhere else.", default: now.lock }] : []),
    ]);
    if (answer === null) return;
    // Left as it was, a session that follows OpenCode's own setting goes on doing so.
    const auto = typeof answer.auto === "boolean" && answer.auto !== (now.auto === true) ? { auto: answer.auto } : {};
    const lock = typeof answer.lock === "boolean" && answer.lock !== now.lock ? { lock: answer.lock } : {};
    if ("auto" in auto || "lock" in lock) await switches.set({ sessionID, ...auto, ...lock });
  }

  async function move(sessionID: string, text: string) {
    const names = (await computers.list()).map((each) => each.name);
    if (names.length === 0) return void await tell(sessionID, "Move this session", "No computer is linked yet. Link one in OpenCode on your computer: Settings, Server, Linked computers.");
    const named = names.find((name) => name.toLowerCase() === text.trim().toLowerCase());
    const answer = named ?? (await ask(sessionID, "Move this session", [choice("answer", "Move this session to", "Its conversation and uncommitted changes go along. Once it has arrived, the session is deleted here. The files stay.", [...names, "Cancel"])]))?.answer;
    if (names.includes(answer)) await moves.send(sessionID, answer);
  }

  const all: [name: string, description: string, title: string, run: (sessionID: string, text: string) => Promise<unknown>][] = [
    ["limits", "Show how much of your plans is used", "Plan limits", showLimits],
    ["permissions", "Auto-accept, or only write in this project", "Permissions of this session", changePermissions],
    ["move", "Move this session to a linked computer", "Move this session", move],
  ];
  return all.map(([name, description, title, run]) => ({
    name, description,
    // Not waited for: the app's request would stay open until the form is answered.
    async execute({ sessionID, prompt }: Json) {
      void run(sessionID, prompt?.text ?? "").catch((error) => tell(sessionID, title, `That didn't work: ${said(error)}`)).catch(() => {});
    },
  }));
}
