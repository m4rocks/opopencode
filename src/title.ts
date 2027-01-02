type Json = any;

/** What apps call a session before it has a name. */
const UNNAMED = /^New session - \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

/** A session of an agent with a harness of its own is named after its first message, so that naming it uses no model. */
export const titleOf = (text: string): string => text.replace(/\s+/g, " ").trim().slice(0, 60);

/**
 * Names a session whose app gave it the placeholder as its title. OpenCode takes that for a name somebody chose unless its
 * time is exactly when the server made the session, which an app that makes sessions ahead of the server can't know.
 */
export async function nameSession(ctx: Json, sessionID: string): Promise<void> {
  const unnamed = async () => { const found = await ctx.session.get({ sessionID }); return UNNAMED.test((found?.data ?? found)?.title ?? ""); };
  if (!(await unnamed())) return;
  const messages = await ctx.session.context({ sessionID });
  const title = titleOf((messages?.data ?? messages).find((message: Json) => message.type === "user")?.text ?? "");
  // The user may have named it meanwhile.
  if (title !== "" && await unnamed()) await ctx.session.update({ sessionID, title });
}
