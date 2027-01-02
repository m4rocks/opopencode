// "Check before done": an agent that changed code and ran no check since is asked to, once, before the chat goes idle.
import { blood, flow } from "./core.ts";

type Json = any;
type Own = (method: string, path: string) => Promise<Json>;

/** Whether a command runs a check, and not one that only names it, as in `cat test/a.ts`. */
export const checks = (command: string): boolean => blood("chat.checks", [command]);

/** Whether the turn that is about to end changed code and didn't check it. */
export const unchecked = (messages: Json[]): boolean => blood("chat.unchecked", [messages]);

/** For OpenCode's hook that runs just before a session goes idle. What it adds runs in the same turn. */
export const checkBeforeDone = (ctx: Json, own: Own, on: () => Promise<boolean>) => ({ sessionID, background }: Json): Promise<void> => flow("chat.checkBeforeDone", [{ sessionID, background }], {
  on, own, "session.get": (input) => ctx.session.get(input), "session.synthetic": (input) => ctx.session.synthetic(input).then(() => null),
}).then(() => {});
