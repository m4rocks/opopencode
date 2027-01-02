import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

import * as format from "./lsp/format.ts";
import { type Server, serverFor } from "./lsp/server.ts";
import { isInside, type Language, LANGUAGES, languageNamed, languageOf, someFile, startFor, usable } from "./lsp/servers.ts";
import { assert, object, text, type Tool } from "./tools.ts";

export { stopLsp } from "./lsp/server.ts";

type Json = any;
const real = (path: string) => { try { return realpathSync.native(path); } catch { return null; } };

/** How long an edit may wait for what it broke, in milliseconds. What comes too late is told after the next one. */
export const PATIENCE = { before: 1_500, after: 3_000 };
const EDITS = new Set(["edit", "write", "patch"]);
const SHOWN = 10;

/** What the language servers installed here are used for: tools, and telling an agent at once what its edit broke. */
export function languageTools(ctx: Json): { tools: Tool[]; before(event: Json): Promise<void>; after(event: Json): Promise<void> } {
  const cwd: string = ctx.location.directory;
  const project = real(cwd);
  if (project === null) return { tools: [], before: async () => {}, after: async () => {} };

  const languages = usable(project);
  const shown = (file: string) => relative(project, file).replaceAll("\\", "/");
  // The same rules as for reading those files, since their text is shown.
  const mayRead = (call: Json, files: string[]) => (files.length === 0 ? undefined : assert(ctx, call, "read", [...new Set(files.map(shown))]));
  const answer = (server: Server, language: Language, content: string) => ({
    content: format.shorten(content) + (server.busy ? `\n(${language.name}'s language server is still loading the project, so this may be incomplete.)` : ""),
  });

  /** The file, open in its server as it is on disk now. */
  const open = async (input: Json, call: Json) => {
    const file = real(resolve(project, input.path));
    if (!isInside(file ?? resolve(project, input.path), project)) throw new Error(`${input.path} is outside the project folder`);
    if (file === null || !statSync(file).isFile()) throw new Error(`There is no file ${input.path}`);
    const language = languageOf(file);
    if (language === undefined) throw new Error(`No language server here is for ${input.path}. They cover ${LANGUAGES.map((each) => each.name).join(", ")}`);
    await mayRead(call, [file]);
    const server = await serverFor(cwd, language, startFor(language, dirname(file), project));
    return { file, path: shown(file), language, server, uri: await server.open(file, call.signal) };
  };

  const at = async (method: string, input: Json, call: Json, more: Json = {}) => {
    const opened = await open(input, call);
    const line = readFileSync(opened.file, "utf8").split(/\r?\n/)[input.line - 1];
    if (line === undefined) throw new Error(`${opened.path} has no line ${input.line}`);
    const character = input.symbol ? line.indexOf(input.symbol) : (input.column ?? line.search(/\S|$/) + 1) - 1;
    if (character < 0) throw new Error(`"${input.symbol}" is not on line ${input.line} of ${opened.path}, which reads: ${line.trim().slice(0, 200)}`);
    return { ...opened, found: await opened.server.request(method, { textDocument: { uri: opened.uri }, position: { line: input.line - 1, character }, ...more }, call.signal) };
  };

  const path = text("The file, relative to the project folder");
  const position = {
    path, line: { type: "integer", minimum: 1, description: "Line number, from 1" },
    symbol: text("The name to look at, as written on that line. Simpler than a column"), column: { type: "integer", minimum: 1, description: "Column number, from 1" },
  };

  const tools: Tool[] = [
    {
      name: "lsp_definition", group: "lsp",
      description: "Where a name is defined, with the code there. Prefer it over searching when you know a place the name is used.",
      input: object(position, ["path", "line"]),
      async execute(input, call) {
        const { server, language, found } = await at("textDocument/definition", input, call);
        const places = format.places(project, found).slice(0, 8);
        await mayRead(call, places.flatMap((each) => each.file ?? []));
        return answer(server, language, format.definitions(places));
      },
    },
    {
      name: "lsp_references", group: "lsp",
      description: "Every use of a name across the project, without the false matches of a text search. Use it before changing or removing something.",
      input: object({ ...position, limit: { type: "integer", minimum: 1, maximum: 100, description: "How many to show. Default 30" } }, ["path", "line"]),
      async execute(input, call) {
        const { server, language, found } = await at("textDocument/references", input, call, { context: { includeDeclaration: true } });
        const all = format.places(project, found);
        const places = all.slice(0, input.limit ?? 30);
        await mayRead(call, places.flatMap((each) => each.file ?? []));
        return answer(server, language, format.references(places, all.length));
      },
    },
    {
      name: "lsp_symbols", group: "lsp",
      description: "The outline of a file (`path`), or functions, types and variables by name across the project (`query`).",
      input: object({ path, query: text("Part of a name to find in the project"), language: text("With query: typescript, rust, go, python or cpp. Default: the project's first") }, []),
      async execute(input, call) {
        if (input.path) {
          const { server, language, path, uri } = await open(input, call);
          return answer(server, language, format.outline(path, await server.request("textDocument/documentSymbol", { textDocument: { uri } }, call.signal)));
        }
        if (!input.query) throw new Error("Give a path for a file's outline, or a query to search the project");
        const wanted = input.language ? languageNamed(input.language) : undefined;
        if (input.language && wanted === undefined) throw new Error(`No language server here is for ${input.language}`);
        const here = usable(project);
        const { language, folder } = here.find((each) => wanted === undefined || each.language === wanted) ?? { language: wanted ?? LANGUAGES[0]!, folder: project };
        const start = startFor(language, folder, project);
        const server = await serverFor(cwd, language, start);
        const first = server.hasOpen ? undefined : someFile(language, start.root);
        if (first !== undefined) await server.open(first, call.signal);
        await server.loaded(call.signal);
        return answer(server, language, format.symbols(project, await server.request("workspace/symbol", { query: input.query }, call.signal)));
      },
    },
    {
      name: "lsp_hover", group: "lsp",
      description: "The type, signature and documentation of a name at a place in a file.",
      input: object(position, ["path", "line"]),
      async execute(input, call) {
        const { server, language, found } = await at("textDocument/hover", input, call);
        return answer(server, language, format.hover(found));
      },
    },
  ];

  /** The errors there were in each file before a running edit, by what they say: an edit moves the lines of the others. Null when that can't be told. */
  const baselines = new Map<string, Map<string, string[] | null>>();
  /** Files whose last edit was never answered for. */
  const late = new Set<string>();
  const errorsIn = async (file: string, signal: AbortSignal): Promise<Json[] | null> => {
    const language = languageOf(file)!;
    const server = await serverFor(cwd, language, startFor(language, dirname(file), project));
    const found = await server.diagnostics(await server.open(file, signal), signal);
    // What it finds while it loads the project is mostly that the rest isn't there yet.
    return server.busy ? null : (found?.filter((each) => (each?.severity ?? 1) === 1 && each?.range?.start !== undefined) ?? null);
  };
  /** Null when it takes too long or can't be told: an edit is never held up or failed by this. */
  const soon = (file: string, patience: number) => new Promise<Json[] | null>((resolve) => {
    // The server itself goes on starting, but isn't left with questions nobody waits for.
    const stop = new AbortController();
    const timer = setTimeout(() => { stop.abort(); resolve(null); }, patience);
    errorsIn(file, stop.signal).catch(() => null).then((found) => { clearTimeout(timer); resolve(found); });
  });
  const messageOf = (each: Json) => String(each.message?.value ?? each.message);
  const here = new Set<Language | undefined>(languages.map((each) => each.language));
  /** A language whose first files came after the plugin has no server yet when it looks. */
  const served = (language: Language | undefined) => {
    if (language !== undefined && !here.has(language)) for (const each of usable(project)) here.add(each.language);
    return here.has(language);
  };
  /** The files of an edit that a server here knows, each with where it was before. */
  const edited = (event: Json): { file: string; was: string }[] => {
    if (!EDITS.has(event.tool) || event.codemode) return [];
    const named: { path: unknown; was: unknown }[] = [];
    if (event.tool !== "patch") named.push({ path: event.input?.path, was: event.input?.path });
    else for (const [, kind, path] of String(event.input?.patchText ?? "").matchAll(/^\*\*\* (Add File|Update File|Move to): (.+)$/gm)) {
      if (kind === "Move to" && named.length > 0) named.push({ path: path!.trim(), was: named.at(-1)!.path });
      else named.push({ path: path!.trim(), was: path!.trim() });
    }
    const files = new Map<string, string>();
    for (const { path, was } of named) {
      const file = typeof path === "string" ? real(resolve(project, path)) : null;
      if (file !== null && isInside(file, project) && served(languageOf(file))) files.set(file, resolve(project, String(was)));
    }
    return [...files].map(([file, was]) => ({ file, was }));
  };
  /** Whatever goes wrong here is no reason for an edit to fail. */
  const safely = (work: (event: Json) => Promise<void>) => (event: Json) => work(event).catch(() => {});
  return {
    tools: languages.length === 0 ? [] : tools,
    before: safely(async (event) => {
      const files = edited(event);
      if (files.length === 0) return;
      // Read anew each time: a command or a person may have changed the file since.
      const found = await Promise.all(files.map(async ({ file, was }) => [was, late.has(file) ? null : (await soon(file, PATIENCE.before))?.map(messageOf) ?? null] as const));
      baselines.set(event.id, new Map(found.flatMap(([was, errors]) => [[was, errors], [real(was) ?? was, errors]])));
      // An edit that was refused never gets to `after`.
      if (baselines.size > 100) baselines.delete(baselines.keys().next().value!);
    }),
    after: safely(async (event) => {
      const before = baselines.get(event.id);
      baselines.delete(event.id);
      if (event.status !== "completed") return;
      let sure = true;
      const said = (await Promise.all(edited(event).map(async ({ file, was }) => {
        const found = await soon(file, PATIENCE.after);
        if (found === null) { late.add(file); return []; }
        late.delete(file);
        // A file that wasn't there had no errors.
        const known = before?.has(was) ? before.get(was)! : before?.has(file) ? before.get(file)! : [];
        const old = [...(known ?? [])];
        const own = found.filter((each) => { const at = old.indexOf(messageOf(each)); if (at >= 0) old.splice(at, 1); return at < 0; });
        if (known === null && own.length > 0) sure = false;
        return own.map((each) => `- ${shown(file)}:${each.range.start.line + 1}:${each.range.start.character + 1} ${messageOf(each).replace(/\s*\n\s*/g, " ")}`);
      }))).flat();
      if (said.length === 0) return;
      const title = sure ? "New errors after this edit:" : "Errors in what was edited, some maybe older than this edit:";
      const text = `${title}\n${said.slice(0, SHOWN).join("\n")}${said.length > SHOWN ? `\n… and ${said.length - SHOWN} more` : ""}`;
      const { content } = event.result;
      event.result = { ...event.result, content: typeof content === "string" ? `${content}\n\n${text}` : [...(content ?? []), { type: "text", text }] };
    }),
  };
}
