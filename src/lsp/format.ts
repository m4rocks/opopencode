import { readFileSync, realpathSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";

import { isInside } from "./servers.ts";

type Json = any;
const MAX = 12_000;
export const shorten = (text: string) => (text.length <= MAX ? text : `${text.slice(0, MAX)}\n… [cut at ${MAX} characters]`);

/** A place in a file, its lines counted from 0. `path` is relative to the project for a file in it, whose text may be shown. */
export interface Place { path: string; file: string | null; line: number; end: number }

export function placeOf(project: string, uri: string, range: Json): Place {
  const line = range?.start?.line ?? 0;
  const end = range?.end?.line ?? line;
  let file: string;
  try { file = fileURLToPath(uri); } catch { return { path: uri, file: null, line, end }; }
  try { file = realpathSync.native(file); } catch { /* Named as the server did. */ }
  const inside = isInside(file, project);
  return { path: (inside ? relative(project, file) : file).replaceAll("\\", "/"), file: inside ? file : null, line, end };
}

/** The places in an answer about definitions or references, each once. */
export function places(project: string, answer: Json): Place[] {
  const all = (Array.isArray(answer) ? answer : answer ? [answer] : []).map((each: Json) => placeOf(project, each.targetUri ?? each.uri, each.targetSelectionRange ?? each.range));
  return [...new Map(all.map((each) => [`${each.path}:${each.line}`, each])).values()];
}

/** Reads each file once. A file outside the project, or gone, has no lines. */
export function linesOf(): (place: Place) => string[] {
  const read = new Map<string, string[]>();
  return ({ file }) => {
    if (file === null) return [];
    if (!read.has(file)) { let text = ""; try { text = readFileSync(file, "utf8"); } catch { /* No lines. */ } read.set(file, text.split(/\r?\n/)); }
    return read.get(file)!;
  };
}

export function definitions(found: Place[]): string {
  const lines = linesOf();
  return found.map((place) => [`${place.path}:${place.line + 1}`, ...lines(place).slice(place.line, place.line + 12).map((line, at) => `  ${String(place.line + at + 1).padStart(4)} | ${line}`)].join("\n")).join("\n\n") || "No definition found.";
}

export function references(found: Place[], total: number): string {
  const lines = linesOf();
  if (total === 0) return "No references found.";
  return [`${total} references${total > found.length ? `, the first ${found.length}` : ""}:`, ...found.map((place) => `- ${place.path}:${place.line + 1}  ${lines(place)[place.line]?.trim() ?? ""}`.trimEnd())].join("\n");
}

const SEVERITY = ["", "error", "warning", "info"];
/** Errors first. Hints are left out: they are for an editor to fade code with. */
export function diagnostics(path: string, all: Json[]): string {
  const found = all.filter((each) => each.severity !== 4).sort((a, b) => (a.severity ?? 1) - (b.severity ?? 1));
  if (found.length === 0) return `${path}: no problems.`;
  const lines = found.slice(0, 60).map((each) => `- ${path}:${each.range.start.line + 1}:${each.range.start.character + 1} [${SEVERITY[each.severity ?? 1]}] ${String(each.message?.value ?? each.message).replace(/\s*\n\s*/g, " ")}`);
  return [`${path}: ${found.length} problem${found.length === 1 ? "" : "s"}`, ...lines, ...(found.length > 60 ? [`… and ${found.length - 60} more`] : [])].join("\n");
}

const KIND = ["symbol", "file", "module", "namespace", "package", "class", "method", "property", "field", "constructor", "enum", "interface", "fn", "var", "const", "string", "number", "boolean", "array", "object", "key", "null", "enum_member", "struct", "event", "operator", "type"];
const kindOf = (each: Json) => KIND[each.kind] ?? "symbol";
const lineOf = (each: Json): number => (each.selectionRange ?? each.range ?? each.location?.range)?.start.line ?? 0;
const inOrder = (all: Json[] | null | undefined) => [...(all ?? [])].sort((a, b) => lineOf(a) - lineOf(b));

export function outline(path: string, all: Json[] | null): string {
  const lines: string[] = [];
  let left = 0;
  const add = (each: Json, depth: number) => {
    if (lines.length < 120) lines.push(`${"  ".repeat(depth)}- ${kindOf(each)} ${each.name} (L${lineOf(each) + 1})`);
    else left++;
    // What is inside a function is its own business.
    if (!["fn", "method", "constructor"].includes(kindOf(each))) for (const child of inOrder(each.children)) add(child, depth + 1);
  };
  for (const each of inOrder(all)) add(each, 0);
  return lines.length === 0 ? `${path}: no symbols.` : [`${path}:`, ...lines, ...(left > 0 ? [`… and ${left} more`] : [])].join("\n");
}

export function symbols(project: string, all: Json[] | null): string {
  const found = all ?? [];
  const lines = found.slice(0, 40).map((each) => { const place = placeOf(project, each.location.uri, each.location.range); return `- ${kindOf(each)} ${each.name}  ${place.path}:${place.line + 1}`; });
  return lines.length === 0 ? "No matching symbols." : [...lines, ...(found.length > 40 ? [`… and ${found.length - 40} more`] : [])].join("\n");
}

export function hover(answer: Json): string {
  const contents = answer?.contents;
  const parts = (Array.isArray(contents) ? contents : [contents]).map((each) => (typeof each === "string" ? each : each?.value ?? ""));
  return parts.join("\n\n").trim() || "Nothing is known about this position. Point at the name itself.";
}
