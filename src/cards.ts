// How an external agent's work, questions and approvals look in OpenCode's own terms.
import { blood } from "./core.ts";

type Json = any;

/** The OpenCode card for a tool the agent ran. Its built-in cards draw from the input, so edits show as diffs. */
export const card = (update: Json): { name: string; input: Json } => blood("cards.card", [update]);

export const resultOf = (update: Json): string => blood("cards.result", [update]);

export interface Ask { action: string; resources: string[]; metadata: Json }
/**
 * What OpenCode's permission rules are asked when the agent wants to do something. Every one has to be allowed; the
 * last is the action itself, and those before it are about reaching outside the project.
 */
export const permissionsOf = (call: Json, cwd: string): Ask[] => blood("cards.permissions", [call, cwd]);

/** An ACP form question as an OpenCode form. `<field>_other` holds a typed answer to `<field>`, so the two are one question. */
export const formOf = (params: Json): Json[] => blood("cards.form", [params ?? null]);

/** The user's answers in the shape the agent asked for. */
export const answerOf = (params: Json, answer: Record<string, Json>): Record<string, Json> => blood("cards.answer", [params ?? null, answer]);

/** Message content as ACP blocks: images and files travel with the text. */
export async function blocksOf(content: Json, read: (path: URL) => Promise<Buffer>): Promise<Json[]> {
  if (typeof content === "string") return [{ type: "text", text: content }];
  const blocks: Json[] = [];
  for (const part of content ?? []) {
    if (part.type === "text" && part.text !== "") blocks.push({ type: "text", text: part.text });
    if (part.type !== "file") continue;
    const data = part.data instanceof URL
      ? part.data.protocol === "file:" ? (await read(part.data)).toString("base64") : part.data.protocol === "data:" ? part.data.href.slice(part.data.href.indexOf(",") + 1) : null
      : typeof part.data === "string" ? part.data : Buffer.from(part.data).toString("base64");
    if (data === null) blocks.push({ type: "text", text: `Attached: ${part.data.href}` });
    else if (String(part.mediaType).startsWith("image/")) blocks.push({ type: "image", mimeType: part.mediaType, data });
    else blocks.push({ type: "resource", resource: { uri: `attachment:///${encodeURIComponent(part.filename ?? "file")}`, mimeType: part.mediaType, blob: data } });
  }
  return blocks;
}

/** Marks the calls an agent ran itself. OpenCode drops a part's metadata when another provider reads it, but keeps the id. */
export const callID = (id: unknown): string => `op_${id}`;

/**
 * OpenCode sends a chat's history to whichever model answers next, and other providers refuse tool calls that an agent
 * ran itself. They read them as text instead.
 */
export function plainHistory(messages: Json[]) {
  messages.forEach((message, index) => {
    if (message?.role !== "assistant" || !Array.isArray(message.content)) return;
    // Images and files are bytes, which don't survive as JSON. Only the calls cross over.
    const plain = message.content.map((part: Json) => (part.providerExecuted === true ? blood("cards.plain", [part]) ?? part : part));
    if (plain.some((part: Json, at: number) => part !== message.content[at])) messages[index] = { ...message, content: plain };
  });
}
