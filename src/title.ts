import { blood, flow } from "./core.ts";

type Json = any;

/** A session of an agent with a harness of its own is named after its first message, so that naming it uses no model. */
export const titleOf = (text: string): string => blood("chat.title", [text]);

/** Names a session whose app gave it the placeholder as its title. */
export const nameSession = (ctx: Json, sessionID: string): Promise<void> => flow("chat.name", [sessionID], {
  "session.get": (input) => ctx.session.get(input), "session.context": (input) => ctx.session.context(input), "session.update": (input) => ctx.session.update(input),
}).then(() => {});
