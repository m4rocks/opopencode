// Slash commands that run here and not in a window, for the apps that show no plugin windows: the phone's. They ask with
// a form, which every app shows, and no model is involved.
import type { Computers } from "./computers.ts";
import { blood, flow, type Of } from "./core.ts";
import type { Limits } from "./limits.ts";
import type { Moves } from "./move.ts";
import type { permissions } from "./permissions.ts";

type Json = any;
type Answer = Record<string, Json> | null;

export interface CommandDeps {
  ask(sessionID: string, title: string, fields: Json[]): Promise<Answer>;
  limits(refresh?: boolean): Promise<Limits[]>;
  /** Whether to show what is left, not what is used. */
  showLeft(): Promise<boolean>;
  switches: Pick<ReturnType<typeof permissions>, "get" | "set">;
  computers: Pick<Computers, "list">;
  moves: Pick<Moves, "send">;
}

/** Each plan's limits: all of them, or only the one that stops the agent first. */
export const limitLines = (plans: Limits[], { left = false, every = false, now = Date.now() } = {}): string => blood("command.lines", [plans, left, every, now]);

export function commands({ ask, limits, showLeft, switches, computers, moves }: CommandDeps) {
  const hands = {
    ask, limits, showLeft, "switches.get": (input: Json) => switches.get(input), "switches.set": (input: Json) => switches.set(input),
    "computers.list": () => computers.list(), "moves.send": (id: string, name: string) => moves.send(id, name).then(() => null),
  };
  const all: [name: Of<"command">, description: string, title: string][] = [
    ["limits", "Show how much of your plans is used or left", "Plan limits"],
    ["permissions", "Auto-accept, or only write in this project", "Permissions of this session"],
    ["move", "Move this session to a linked computer", "Move this session"],
  ];
  return all.map(([name, description, title]) => ({
    name, description,
    // Not waited for: the app's request would stay open until the form is answered.
    async execute({ sessionID, prompt }: Json) {
      void flow(`command.${name}`, [sessionID, prompt?.text ?? ""], hands).catch((error) => flow("command.failed", [sessionID, title, error instanceof Error ? error.message : String(error)], hands)).catch(() => {});
    },
  }));
}
