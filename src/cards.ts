// How an external agent's work, questions and approvals look in OpenCode's own terms.
import { isAbsolute, relative, resolve } from "node:path";

type Json = any;
const first = (source: Json, ...names: string[]) => { for (const name of names) if (typeof source?.[name] === "string") return source[name] as string; return undefined; };

/** The OpenCode card for a tool the agent ran. Its built-in cards draw from the input, so edits show as diffs. */
export function card(update: Json): { name: string; input: Json } {
  const raw = update.rawInput ?? update.args ?? {};
  const named = String(update.name ?? "");
  const path = first(raw, "Path", "AbsolutePath", "TargetFile", "file_path", "path") ?? update.locations?.[0]?.path;
  const command = first(raw, "CommandLine", "command", "cmd");
  if (named === "update_steps" && Array.isArray(raw.steps)) {
    return { name: "todowrite", input: { todos: raw.steps.map((step: Json) => ({ content: String(step.title), status: step.status === "done" ? "completed" : ["pending", "in_progress", "cancelled"].includes(step.status) ? step.status : "pending" })) } };
  }
  if (update.kind === "execute" && command !== undefined) return { name: "shell", input: { command, ...(first(raw, "toolSummary") ? { description: raw.toolSummary } : {}) } };
  if (path !== undefined) {
    const content = first(raw, "Content", "CodeContent", "content");
    const [from, to] = [first(raw, "Target", "TargetContent", "old_string"), first(raw, "Replacement", "ReplacementContent", "new_string")];
    if (from !== undefined && to !== undefined) return { name: "edit", input: { path, oldString: from, newString: to } };
    if (update.kind === "edit" && content !== undefined) return { name: "write", input: { path, content } };
    if (update.kind === "read") return { name: "read", input: { path } };
  }
  const pattern = first(raw, "Query", "Pattern", "query", "pattern");
  if (update.kind === "search" && pattern !== undefined) return { name: "grep", input: { pattern, ...(path === undefined ? {} : { path }) } };
  const label = named || String(update.kind ?? "tool");
  return { name: `agent_${label.replace(/\W/g, "_")}`, input: { title: update.title ?? label, ...raw } };
}

export const resultOf = (update: Json): string => {
  const shown = (update.content ?? []).map((each: Json) => (each.type === "diff" ? "" : (each.content?.text ?? ""))).filter(Boolean).join("\n");
  const output = typeof update.rawOutput === "string" ? update.rawOutput : (update.rawOutput?.output ?? update.rawOutput?.error ?? update.rawOutput?.stdout);
  return shown || (typeof output === "string" ? output : "") || (update.status === "failed" ? "Failed" : "Done");
};

export interface Ask { action: string; resources: string[]; metadata: Json }
const PATHS = ["Path", "AbsolutePath", "TargetFile", "DirectoryPath", "SearchPath", "SearchDirectory", "file_path", "path"];

/**
 * What OpenCode's permission rules are asked when the agent wants to do something. Every one has to be allowed; the
 * last is the action itself, and those before it are about reaching outside the project.
 */
export function permissionsOf(call: Json, cwd: string): Ask[] {
  const { name, input } = card(call);
  const raw = call.rawInput ?? call.args ?? {};
  const place = (given: string) => {
    const path = resolve(cwd, given.replace(/^\/(?=[A-Za-z]:)/, ""));
    const inside = relative(cwd, path);
    const outside = inside.startsWith("..") || isAbsolute(inside);
    const shown = (outside ? path : inside || ".").replaceAll("\\", "/");
    return { path, shown, outside: outside ? [{ action: "external_directory", resources: [shown], metadata: { filepath: path } }] : [] };
  };
  if (name === "shell") {
    // A rule that allows `git *` must not allow what is chained after it, so each part has to be allowed too.
    const parts = String(input.command).split(/&&|\|\||[;|&\n`]|\$\(/).map((part) => part.trim()).filter(Boolean);
    const folder = first(raw, "Cwd", "cwd");
    return [...(folder === undefined ? [] : place(folder).outside), { action: "shell", resources: [...new Set([input.command, ...parts])], metadata: { command: input.command } }];
  }
  const paths = [...new Set<string>([first(raw, ...PATHS), ...(call.locations ?? []).map((each: Json) => each.path)].filter((each) => typeof each === "string"))];
  const action = ["edit", "delete", "move"].includes(call.kind) || name === "write" ? "edit" : call.kind === "read" ? "read" : call.kind === "search" ? "grep" : name;
  if (paths.length === 0) return [{ action, resources: ["*"], metadata: { title: call.title } }];
  const places = paths.map(place);
  return [...places.flatMap((each) => each.outside), { action, resources: places.map((each) => each.shown), metadata: { filepath: places[0]!.path } }];
}

const choices = (schema: Json) => (schema?.oneOf ?? schema?.anyOf ?? (schema?.enum ?? []).map((value: Json) => ({ const: value })))
  .filter((each: Json) => each?.const !== undefined)
  .map((each: Json) => ({ value: String(each.const), label: String(each.title ?? each.const), ...(each.description ? { description: String(each.description) } : {}) }));

/** An ACP form question as an OpenCode form. `<field>_other` holds a typed answer to `<field>`, so the two are one question. */
export function formOf(params: Json): Json[] {
  const properties: Record<string, Json> = params?.requestedSchema?.properties ?? {};
  const required: string[] = params?.requestedSchema?.required ?? [];
  return Object.entries(properties).filter(([key]) => !(key.endsWith("_other") && key.slice(0, -6) in properties)).map(([key, schema]) => {
    const base = { key, title: "Question", description: String(schema.title ?? schema.description ?? params.message ?? key), ...(required.includes(key) ? { required: true } : {}) };
    if (schema.type === "boolean") return { ...base, type: "boolean" };
    if (schema.type === "number" || schema.type === "integer") return { ...base, type: schema.type };
    const custom = `${key}_other` in properties;
    if (schema.type === "array") return { ...base, type: "multiselect", options: choices(schema.items), custom };
    const options = choices(schema);
    return options.length === 0 ? { ...base, type: "string" } : { ...base, type: "string", options, custom };
  });
}

/** The user's answers in the shape the agent asked for. */
export function answerOf(params: Json, answer: Record<string, Json>): Record<string, Json> {
  const properties: Record<string, Json> = params?.requestedSchema?.properties ?? {};
  const content: Record<string, Json> = {};
  for (const [key, value] of Object.entries(answer)) {
    const schema = properties[key];
    if (schema === undefined) continue;
    const known = new Set(choices(schema.type === "array" ? schema.items : schema).map((each: Json) => each.value));
    const typed = (Array.isArray(value) ? value : [value]).filter((each) => known.size > 0 && !known.has(String(each)));
    if (typed.length > 0 && `${key}_other` in properties) content[`${key}_other`] = typed.join(", ");
    if (Array.isArray(value)) content[key] = value.filter((each) => !typed.includes(each));
    else if (typed.length === 0) content[key] = value;
  }
  return content;
}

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
const ours = (part: Json): boolean => part.providerExecuted === true && String(part.id).startsWith("op_");

/**
 * OpenCode sends a chat's history to whichever model answers next, and other providers refuse tool calls that an agent
 * ran itself. They read them as text instead.
 */
export function plainHistory(messages: Json[]) {
  messages.forEach((message, index) => {
    if (message?.role !== "assistant" || !Array.isArray(message.content)) return;
    if (!message.content.some(ours)) return;
    messages[index] = { ...message, content: message.content.map((part: Json) => {
      if (!ours(part)) return part;
      if (part.type === "tool-call") return { type: "text", text: `[ran ${part.name}: ${JSON.stringify(part.input).slice(0, 1500)}]` };
      const value = part.result?.value ?? part.result;
      return { type: "text", text: `[result: ${(typeof value === "string" ? value : JSON.stringify(value)).slice(0, 4000)}]` };
    }) };
  });
}
