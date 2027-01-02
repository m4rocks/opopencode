/**
 * Skills for Settings › Skills and for the agents that run through ACP. OpenCode's own list is the truth; installs are
 * plain files in OpenCode's own skill folder, and "off" is OpenCode's own `skill.use` policy. Nothing is ever run.
 */
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { Offered } from "./mcp.ts";
import { must } from "./run.ts";
import { editJsonc, META, parseJsonc } from "./sync.ts";

type Json = any;
export const MAX_FILES_PER_SKILL = 100;
export const MAX_BYTES_PER_FILE = 1024 * 1024;
export const MAX_BYTES_PER_SKILL = 4 * 1024 * 1024;
const CATALOG_LIMIT = 2 * 1024 * 1024;
const TREE_LIMIT = 4 * 1024 * 1024;
const REFS_LIMIT = 256 * 1024;
const MAX_TREE_ENTRIES = 20_000;
const TIMEOUT_MS = 20_000;
const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const USER_AGENT = "opopencode/0.0.1";
const FOLDERS = /^(\.git|node_modules|__pycache__|\.venv)$/i;

export interface CatalogEntry { source: string; skillId: string; name: string; installs: number; isOfficial: boolean; ref?: string }
/** `own`: it is in OpenCode's own folder, so it can be removed. Otherwise `from` says where it was found. */
export interface InstalledSkill { name: string; description: string; scope: Scope; source?: string; commit?: string; managed: boolean; off: boolean; own: boolean; from: string }
type Scope = "global" | "project";
/** What a search found, or in plain words why it found nothing. */
export interface Search { entries: CatalogEntry[]; repo?: string; empty?: { title: string; hint: string; retry?: boolean } }
/** A skill as OpenCode's `ctx.skill.list` reports it. */
export interface Discovered { id: string; description?: string; autoinvoke?: boolean; path: string; content: string }
export interface Preview { name: string; skillId: string; source: string; commit: string; description: string; skillMd: string; files: string[] }
export interface UpdateAvailable { name: string; scope: "global" | "project"; source: string; from: string; to: string }
export interface UpdateResult { updated: string[]; unchanged: string[]; conflicts: string[]; failures: { name: string; error: string }[] }
export interface TreeEntry { path: string; type: string; mode: string; /** Git's own hash of a file. */ sha?: string }
/** A GitHub repository URL or `owner/repo`, plus an optional ref and folder from a tree/blob link. */
export interface GitHubInput { source: string; ref?: string; path: string; fromUrl: boolean }
interface Meta { source: string; skillId: string; name: string; commit: string; ref?: string; /** Where it is in the repository, when more than its name says so. */ folder?: string; files: Record<string, string>; installedAt: number }
interface Rule { action: string; resource: string; effect: string }

export interface Roots { skillsSh: string; github: string; api: string; raw: string }
const ROOTS: Roots = { skillsSh: "https://skills.sh", github: "https://github.com", api: "https://api.github.com", raw: "https://raw.githubusercontent.com" };

export interface SkillOptions {
  /** OpenCode's global config folder (`~/.config/opencode`, or OPENCODE_CONFIG_DIR). */
  config: string;
  /** Default project folder when a call doesn't name one. */
  project?: string;
  /** Overridable hosts, for tests. */
  roots?: Partial<Roots>;
  /** OpenCode's own list for a folder. Without it the folders are read directly. */
  discover?: (project: string | null) => Promise<Discovered[]>;
  /** The user's home, where `.claude` and `.agents` skills are. */
  home?: string;
  /** Asks GitHub's API as the user, through the `gh` they signed in with. */
  gh?: (path: string) => Promise<Json>;
}

/** A failure a person can act on: what happened, and what to try. */
class Trouble extends Error {
  readonly title: string;
  readonly hint: string;
  readonly retry: boolean;
  constructor(title: string, hint: string, retry = false) { super(`${title}. ${hint}`); this.title = title; this.hint = hint; this.retry = retry; }
}
class NoRepository extends Trouble {
  constructor(source: string) { super(`Can't open ${source}`, "Check the spelling. For a private repository, sign in with gh auth login on this computer."); }
}

function rateLimit(response: Response): Trouble {
  const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
  const wait = Number(response.headers.get("retry-after")) * 1000 || reset - Date.now();
  const minutes = Math.max(1, Math.ceil(wait / 60_000));
  return new Trouble("GitHub is limiting requests from this computer", Number.isFinite(minutes) ? `Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.` : "Try again in a while.", true);
}

const compareLex = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const asciiLower = (text: string) => text.replace(/[A-Z]/g, (letter) => String.fromCharCode(letter.charCodeAt(0) + 32));
const eqIgnoreAsciiCase = (a: string, b: string) => a.length === b.length && asciiLower(a) === asciiLower(b);
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const plain = (value: unknown): value is Record<string, Json> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A name that means the same single file or folder on every system, including Windows' reserved names. */
export function safeName(name: string): boolean {
  return name.length > 0 && name.length <= 200 && !/^\.{1,2}$|[\\/:*?"<>|\u0000-\u001f]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name);
}

/** Safe skill folder name: ASCII alphanumeric plus `-`, `_`, `.`, starting with alphanumeric, no `..`. */
export function validSkillName(name: string): boolean {
  return name.length > 0 && name.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !name.includes("..") && safeName(name);
}

function validRepoSegment(part: string): boolean {
  return part.length > 0 && part.length <= 100 && part !== "." && part !== ".." && !part.includes("..") && /^[A-Za-z0-9._-]+$/.test(part);
}

/** Safe GitHub `owner/repo` string. */
export function validSource(source: string): boolean {
  const slash = source.indexOf("/");
  if (slash < 0) return false;
  return validRepoSegment(source.slice(0, slash)) && validRepoSegment(source.slice(slash + 1));
}

function validRef(ref: string): boolean {
  return ref.length > 0 && ref.length <= 200 && !/[~^:?*\[\]\\\s\u0000-\u001f\u007f]/.test(ref) && !ref.includes("..") && !ref.includes("@{") && !ref.startsWith("/") && !ref.endsWith("/") && !ref.endsWith(".lock");
}

function decodeSegment(raw: string): string | null {
  let value: string;
  try { value = decodeURIComponent(raw); } catch { return null; }
  if (value === "" || value === "." || value === ".." || value.includes("/") || value.includes("\\") || /[\u0000-\u001f\u007f]/.test(value)) return null;
  return value;
}

const GITHUB_TABS = new Set(["issues", "pulls", "pull", "actions", "releases", "wiki", "commits", "commit", "discussions", "projects", "security", "graphs", "settings", "tags", "branches", "stargazers", "watchers", "network", "blame"]);

/**
 * Reads the repository from a GitHub URL or `owner/repo`. A tree or blob URL also keeps its ref and folder, so a link
 * copied from a skill's page installs that skill rather than searching for the whole URL on skills.sh.
 */
export function parseGitHubInput(input: string): GitHubInput | null {
  const raw = input.trim();
  if (raw === "") return null;
  if (!raw.includes("://") && !/^(?:www\.)?github\.com\//i.test(raw) && !/^git@github\.com:/i.test(raw)) {
    const plain = raw.replace(/\.git$/i, "");
    return validSource(plain) ? { source: plain, path: "", fromUrl: false } : null;
  }
  const ssh = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(raw);
  if (ssh) {
    const source = `${ssh[1]}/${ssh[2]!.replace(/\.git$/i, "")}`;
    return validSource(source) ? { source, path: "", fromUrl: true } : null;
  }
  const sourceText = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  // URL normalizes `.` and `..` before we can see them, so reject those raw path segments first.
  const pathStart = sourceText.indexOf("/", sourceText.indexOf("//") + 2);
  if (pathStart >= 0) {
    const rawPath = sourceText.slice(pathStart).split(/[?#]/, 1)[0]!;
    for (const part of rawPath.split("/")) {
      if (part === "") continue;
      let value: string;
      try { value = decodeURIComponent(part); } catch { return null; }
      if (value === "." || value === ".." || value.includes("/") || value.includes("\\")) return null;
    }
  }
  let url: URL;
  try { url = new URL(sourceText); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (host !== "github.com" && host !== "www.github.com" && host !== "raw.githubusercontent.com") return null;
  const rawSegments = url.pathname.split("/").slice(1);
  if (rawSegments.length > 0 && rawSegments[rawSegments.length - 1] === "") rawSegments.pop();
  const segments: string[] = [];
  for (const part of rawSegments) {
    const value = decodeSegment(part);
    if (value === null) return null;
    segments.push(value);
  }
  if (segments.length < 2) return null;
  const repo = segments[1]!.replace(/\.git$/i, "");
  const source = `${segments[0]}/${repo}`;
  if (!validSource(source)) return null;
  const rest = segments.slice(2);
  if (host === "raw.githubusercontent.com") {
    if (rest.length === 0) return { source, path: "", fromUrl: true };
    if (!validRef(rest[0]!)) return null;
    const path = rest.slice(1).join("/");
    if (path !== "" && !isSafeRelPath(path)) return null;
    return { source, ref: rest[0]!, path, fromUrl: true };
  }
  if (rest.length === 0) return { source, path: "", fromUrl: true };
  if (rest[0] === "tree" || rest[0] === "blob") {
    if (rest.length < 2 || !validRef(rest[1]!)) return null;
    const path = rest.slice(2).join("/");
    if (path !== "" && !isSafeRelPath(path)) return null;
    return { source, ref: rest[1]!, path, fromUrl: true };
  }
  if (GITHUB_TABS.has(rest[0]!)) return { source, path: "", fromUrl: true };
  const path = rest.join("/");
  if (!isSafeRelPath(path)) return null;
  return { source, path, fromUrl: true };
}

/** A relative path with no absolute root, no `..`, no backslash and every segment safe everywhere. */
export function isSafeRelPath(path: string): boolean {
  if (typeof path !== "string" || path === "" || path.length > 400 || path.includes("\\") || path.includes("\0")) return false;
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return false;
  return path.split("/").every(safeName);
}

export function folderName(entry: Pick<CatalogEntry, "name" | "skillId">): string | null {
  for (const candidate of [entry.name, entry.skillId]) if (validSkillName(candidate)) return candidate;
  return null;
}

export function percentEncode(input: string): string {
  const bytes = Buffer.from(input, "utf8");
  let out = "";
  for (const byte of bytes) {
    const safe = (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a) || byte === 0x2d || byte === 0x5f || byte === 0x2e || byte === 0x7e;
    out += safe ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

const BLOCK_SCALARS = new Set([">", ">-", ">+", "|", "|-", "|+"]);
function unquoteYaml(raw: string): string {
  for (const quote of ['"', "'"]) if (raw.length >= 2 && raw.startsWith(quote) && raw.endsWith(quote)) return raw.slice(1, -1);
  return raw;
}

/** `[name, description]` from a `SKILL.md`'s leading YAML frontmatter, including folded or literal blocks. */
export function parseFrontmatter(markdown: string): [string | null, string | null] {
  const text = markdown.startsWith("\ufeff") ? markdown.slice(1) : markdown;
  const lines = text.split(/\r?\n/);
  if (lines.length === 0 || lines[0]!.trim() !== "---") return [null, null];
  const rest = lines.slice(1);
  const end = rest.findIndex((line) => { const trimmed = line.trim(); return trimmed === "---" || trimmed === "..."; });
  if (end < 0) return [null, null];
  const frontmatter = rest.slice(0, end);
  let name: string | null = null;
  let description: string | null = null;
  let at = 0;
  while (at < frontmatter.length) {
    const line = frontmatter[at++]!;
    if (/^\s/.test(line) || line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    let parsed: string;
    if (BLOCK_SCALARS.has(value)) {
      const parts: string[] = [];
      while (at < frontmatter.length && (frontmatter[at] === "" || /^\s/.test(frontmatter[at]!))) {
        const trimmed = frontmatter[at++]!.trim();
        if (trimmed !== "") parts.push(trimmed);
      }
      parsed = parts.join(" ");
    } else parsed = unquoteYaml(value);
    if (parsed === "") continue;
    if (key === "name") name = parsed;
    else if (key === "description") description = parsed;
  }
  return [name, description];
}

interface Advertisement { head: string | null; refs: Map<string, string> }

function parseAdvertisement(body: Uint8Array): Advertisement {
  const text = Buffer.from(body).toString("latin1");
  let pos = 0;
  const pktLine = (): string | null => {
    const raw = text.slice(pos, pos + 4);
    if (raw.length < 4 || !/^[0-9a-fA-F]{4}$/.test(raw)) throw new Error("truncated or malformed pkt-line length");
    const length = parseInt(raw, 16);
    pos += 4;
    if (length <= 2) return null;
    if (length < 4) throw new Error("malformed pkt-line length");
    if (pos + length - 4 > text.length) throw new Error("truncated pkt-line payload");
    const payload = text.slice(pos, pos + length - 4);
    pos += length - 4;
    return payload;
  };
  const banner = pktLine();
  if (banner === null || !banner.startsWith("# service=")) throw new Error("missing service banner");
  if (pktLine() !== null) throw new Error("expected a flush packet after the service banner");
  let head: string | null = null;
  const refs = new Map<string, string>();
  for (;;) {
    const record = pktLine();
    if (record === null) break;
    const space = record.indexOf(" ");
    if (space < 0) throw new Error("malformed ref record");
    const oid = record.slice(0, space);
    const rest = record.slice(space + 1);
    const end = rest.search(/[\0\n]/);
    const ref = end < 0 ? rest : rest.slice(0, end);
    if (ref === "HEAD") {
      if (!OID.test(oid)) throw new Error(`malformed HEAD oid “${oid}”`);
      if (/^0+$/.test(oid)) throw new Error("the repository has no commits yet");
      head = oid;
    } else if (OID.test(oid) && !/^0+$/.test(oid)) refs.set(ref, oid);
  }
  return { head, refs };
}

/** The commit `HEAD` points at in a git smart-HTTP ref advertisement, as `git ls-remote` parses it. */
export function headFromRefAdvertisement(body: Uint8Array): string {
  const { head } = parseAdvertisement(body);
  if (head === null) throw new Error("the ref advertisement does not name HEAD");
  return head;
}

export function decodeCatalogEntries(raw: Uint8Array): CatalogEntry[] {
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(raw).toString("utf8")); } catch { throw new Error("skills.sh sent something unexpected."); }
  if (!plain(parsed)) throw new Error("skills.sh sent something unexpected.");
  const list = parsed["skills"];
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new Error("skills.sh sent something unexpected.");
  if (list.length > 500) throw new Error("skills.sh sent too many results.");
  return list.flatMap((item): CatalogEntry[] => {
    if (!plain(item)) return [];
    const { source, skillId, name } = item;
    if (typeof source !== "string" || typeof skillId !== "string" || typeof name !== "string") return [];
    if (!validSource(source) || !validSkillName(skillId)) return [];
    const installs = typeof item["installs"] === "number" && Number.isFinite(item["installs"]) && item["installs"] >= 0 ? Math.floor(item["installs"]) : 0;
    return [{ source, skillId, name, installs, isOfficial: item["isOfficial"] === true }];
  });
}

export function decodeTree(raw: Uint8Array): TreeEntry[] {
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(raw).toString("utf8")); } catch { throw new Error("GitHub sent something unexpected."); }
  if (!plain(parsed)) throw new Error("GitHub sent something unexpected.");
  if (parsed["truncated"] === true) throw new Error("That repository is too large to list.");
  const tree = parsed["tree"];
  if (!Array.isArray(tree)) throw new Error("GitHub sent something unexpected.");
  if (tree.length > MAX_TREE_ENTRIES) throw new Error("That repository has too many files to list.");
  return tree.map((item): TreeEntry => {
    if (!plain(item) || typeof item["path"] !== "string" || typeof item["type"] !== "string") throw new Error("GitHub sent something unexpected.");
    return { path: item["path"], type: item["type"], mode: typeof item["mode"] === "string" ? item["mode"] : "100644", ...(typeof item["sha"] === "string" ? { sha: item["sha"] } : {}) };
  });
}

function packageDir(path: string): string | null {
  if (path === "SKILL.md") return "";
  return path.endsWith("/SKILL.md") ? path.slice(0, -"/SKILL.md".length) : null;
}

function repoName(source: string): string {
  const slash = source.indexOf("/");
  return slash < 0 ? source : source.slice(slash + 1);
}

function slashCount(text: string): number {
  let count = 0;
  for (const letter of text) if (letter === "/") count++;
  return count;
}

interface FoundRepoSkill { entry: CatalogEntry; dir: string }

/** Every `SKILL.md` package in a repository tree, one per folder name, as catalog entries. */
function findRepoSkills(source: string, entries: TreeEntry[]): FoundRepoSkill[] {
  const found: FoundRepoSkill[] = [];
  for (const entry of entries) {
    if (entry.type !== "blob" || entry.mode === "120000") continue;
    const dir = packageDir(entry.path);
    if (dir === null) continue;
    if (dir !== "" && !isSafeRelPath(dir)) continue;
    const id = dir === "" ? repoName(source) : dir.slice(dir.lastIndexOf("/") + 1);
    if (!validSkillName(id)) continue;
    found.push({ entry: { source, skillId: id, name: id, installs: 0, isOfficial: false }, dir });
  }
  found.sort((a, b) => compareLex(a.entry.name, b.entry.name) || compareLex(a.dir, b.dir));
  const seen = new Set<string>();
  return found.filter(({ entry }) => {
    if (seen.has(entry.name)) return false;
    seen.add(entry.name);
    return true;
  });
}

export function entriesFromTree(source: string, entries: TreeEntry[]): CatalogEntry[] {
  return findRepoSkills(source, entries).map(({ entry }) => entry);
}

/** Whether a skill folder is what a tree/blob URL points at: the folder itself, a parent, or a file inside it. */
function matchesRepoPath(dir: string, path: string, all: FoundRepoSkill[]): boolean {
  if (path === "") return true;
  const skillDir = packageDir(path);
  if (skillDir !== null) return dir === skillDir;
  if (dir === path) return true;
  if (dir !== "" && (dir.startsWith(`${path}/`) || path.startsWith(`${dir}/`))) return true;
  if (dir === "") return !all.some((other) => other.dir !== "" && (other.dir === path || other.dir.startsWith(`${path}/`) || path.startsWith(`${other.dir}/`)));
  return false;
}

/**
 * The folder holding `skillId`'s `SKILL.md` and every file under it. Throws on a link or an unsafe path instead of
 * silently dropping it. A root-level `SKILL.md` goes by the repository's name, like m4code.
 */
export function locateSkillFiles(source: string, entries: TreeEntry[], skillId: string, folder?: string): { prefix: string; files: string[] } | null {
  const candidates: string[] = [];
  for (const entry of entries) {
    if (entry.type !== "blob" || entry.mode === "120000") continue;
    const dir = packageDir(entry.path);
    if (dir !== null) candidates.push(dir);
  }
  if (candidates.length === 0) return null;
  const named = (dir: string) => eqIgnoreAsciiCase(dir === "" ? repoName(source) : dir.slice(dir.lastIndexOf("/") + 1), skillId);
  const isStandard = (dir: string) => dir.startsWith("skills/") || dir.startsWith(".agents/skills/") || dir.includes("/skills/");
  let chosen: string;
  if (folder !== undefined) {
    if (folder !== "" && !isSafeRelPath(folder)) return null;
    if (!candidates.includes(folder)) return null;
    chosen = folder;
  } else {
    candidates.sort((a, b) => {
      const exact = Number(!named(a)) - Number(!named(b));
      if (exact !== 0) return exact;
      const standard = Number(!isStandard(a)) - Number(!isStandard(b));
      if (standard !== 0) return standard;
      const depth = slashCount(a) - slashCount(b);
      if (depth !== 0) return depth;
      return Buffer.byteLength(a) - Buffer.byteLength(b);
    });
    chosen = candidates[0]!;
    if (!named(chosen) && candidates.length > 1) return null;
  }
  const elsewhere = (path: string) => chosen === "" && candidates.some((dir) => dir !== "" && path.startsWith(`${dir}/`));
  const files: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "blob" || elsewhere(entry.path)) continue;
    let rel: string;
    if (chosen === "") rel = entry.path;
    else if (entry.path.startsWith(`${chosen}/`)) rel = entry.path.slice(chosen.length + 1);
    else continue;
    if (entry.mode === "120000") throw new Error(`Skill “${skillId}” contains a symbolic link: ${rel}.`);
    if (!isSafeRelPath(rel)) throw new Error(`Refusing unsafe file path “${rel}” in ${source}.`);
    if (seen.has(rel)) throw new Error(`Skill “${skillId}” lists “${rel}” twice.`);
    seen.add(rel);
    files.push(rel);
    if (files.length > MAX_FILES_PER_SKILL) throw new Error(`Skill “${skillId}” has more than ${MAX_FILES_PER_SKILL} files.`);
  }
  if (!seen.has("SKILL.md")) return null;
  return { prefix: chosen, files };
}

const isRule = (value: unknown): value is Rule => plain(value) && typeof value.action === "string" && typeof value.resource === "string" && typeof value.effect === "string";

function wildcard(pattern: string, value: string): boolean {
  if (!pattern.includes("*")) return eqIgnoreAsciiCase(pattern, value);
  const source = pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${source}$`, "i").test(value);
}

/** Whether the last matching rule denies it. */
function isSkillOff(policies: unknown[], id: string): boolean {
  let off = false;
  for (const rule of policies) if (isRule(rule) && rule.action === "skill.use" && wildcard(rule.resource, id)) off = rule.effect === "deny";
  return off;
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function unreachable(label: string, error: unknown): Trouble {
  const name = (error as Json)?.name;
  if (name === "TimeoutError" || name === "AbortError") return new Trouble(`${label} took too long to answer`, "Try again in a moment.", true);
  return new Trouble(`Couldn't reach ${label}`, "Check your network connection and try again.", true);
}

/** Project config files, then OpenCode's global ones, in the order OpenCode reads them. */
const PROJECT_CONFIGS = ["opencode.json", "opencode.jsonc", ".opencode/opencode.json", ".opencode/opencode.jsonc"];
const GLOBAL_CONFIGS = ["config.json", "opencode.json", "opencode.jsonc"];
interface Doc { path: string; text: string; policies: unknown[] }

/** OpenCode's order: the global config outranks the project's, and inside a file the later rule wins. */
const ruled = (global: Doc[], project: Doc[]) => [...[...project].reverse(), ...[...global].reverse()].flatMap((doc) => doc.policies);

async function configDocs(folder: string, names: string[], strict: boolean): Promise<Doc[]> {
  const docs: Doc[] = [];
  for (const rel of names) {
    const path = join(folder, ...rel.split("/"));
    const info = await lstat(path).catch(() => null);
    if (info === null) continue;
    try {
      if (info.isSymbolicLink()) throw new Error(`${rel} is a link; edit it yourself.`);
      if (!info.isFile()) continue;
      if (info.size > MAX_BYTES_PER_FILE) throw new Error(`${rel} is too large to read.`);
      const text = await readFile(path, "utf8");
      let document: Record<string, Json>;
      try { document = parseJsonc(text); } catch { throw new Error(`${rel} isn't valid JSON.`); }
      if (document["policies"] !== undefined && !Array.isArray(document["policies"])) throw new Error(`The policies setting in ${rel} isn't a list.`);
      docs.push({ path, text, policies: document["policies"] ?? [] });
    } catch (error) { if (strict) throw error; }
  }
  return docs;
}

interface Found { id: string; file: string; link: boolean }

/** The skills in one folder, found as OpenCode finds them: links followed, dot folders skipped, loose `.md` files at the top. */
async function scan(root: string): Promise<Found[]> {
  const found: Found[] = [];
  const queue = [{ dir: root, depth: 0, link: false }];
  for (const item of queue) {
    const children: { name: string; path: string; folder: boolean; link: boolean }[] = [];
    for (const name of (await readdir(item.dir).catch(() => [] as string[])).sort(compareLex)) {
      if (name.startsWith(".") || FOLDERS.test(name)) continue;
      const path = join(item.dir, name);
      const own = await lstat(path).catch(() => null);
      const info = own?.isSymbolicLink() ? await stat(path).catch(() => null) : own;
      if (info) children.push({ name, path, folder: info.isDirectory(), link: item.link || own!.isSymbolicLink() });
    }
    const skill = children.find((child) => !child.folder && child.name === "SKILL.md");
    if (skill) { found.push({ id: basename(item.dir), file: skill.path, link: skill.link }); continue; }
    for (const child of children) {
      if (child.folder) { if (item.depth < 6) queue.push({ dir: child.path, depth: item.depth + 1, link: child.link }); }
      else if (item.depth === 0 && child.name.endsWith(".md")) found.push({ id: child.name.slice(0, -3), file: child.path, link: child.link });
    }
  }
  return found;
}

/** A project folder and those above it, up to the repository it is in. */
async function upward(folder: string, home: string): Promise<string[]> {
  const out: string[] = [];
  for (let at = folder; at !== home && dirname(at) !== at; at = dirname(at)) {
    out.push(at);
    if ((await lstat(join(at, ".git")).catch(() => null)) !== null) break;
  }
  return out.reverse();
}

function parseEntry(value: unknown): CatalogEntry {
  if (!plain(value) || typeof value.source !== "string" || typeof value.skillId !== "string" || typeof value.name !== "string") throw new Error("Pick a skill from the catalog.");
  const entry: CatalogEntry = { source: value.source, skillId: value.skillId, name: value.name, installs: 0, isOfficial: false };
  if (value.ref !== undefined) {
    if (typeof value.ref !== "string" || !validRef(value.ref)) throw new Error("Invalid GitHub ref.");
    entry.ref = value.ref;
  }
  return entry;
}

async function readTextFile(path: string, limit: number): Promise<string | null> {
  const info = await lstat(path).catch(() => null);
  if (info === null || info.isSymbolicLink() || !info.isFile() || info.size > limit) return null;
  return readFile(path, "utf8").catch(() => null);
}

async function readMeta(dir: string): Promise<Meta | null> {
  const text = await readTextFile(join(dir, META), 64 * 1024);
  if (text === null) return null;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!plain(value)) return null;
  const { source, skillId, name, commit, ref, folder, files, installedAt } = value;
  if (typeof source !== "string" || !validSource(source) || typeof skillId !== "string" || !validSkillName(skillId) || typeof name !== "string" || !validSkillName(name) || typeof commit !== "string" || !OID.test(commit) || !plain(files)) return null;
  if (ref !== undefined && (typeof ref !== "string" || !validRef(ref))) return null;
  const hashes: Record<string, string> = {};
  for (const [path, hash] of Object.entries(files)) {
    if (!isSafeRelPath(path) || typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) return null;
    hashes[path] = hash;
  }
  return { source, skillId, name, commit, ...(ref === undefined ? {} : { ref }), ...(typeof folder === "string" ? { folder } : {}), files: hashes, installedAt: typeof installedAt === "number" ? installedAt : 0 };
}

/** Tells whether anything at `path` was changed between two looks. */
async function stampOf(path: string): Promise<string> {
  const info = await lstat(path).catch(() => null);
  if (!info?.isDirectory()) return info === null ? "" : `${info.ino} ${info.size} ${info.mtimeMs}`;
  const names = (await readdir(path)).filter((name) => !FOLDERS.test(name)).sort(compareLex);
  return JSON.stringify(await Promise.all(names.map(async (name) => [name, await stampOf(join(path, name))])));
}
const CHANGED = "It was changed meanwhile, so it was left alone. Try again.";

/** Where a record says its skill is in the repository. Found by name when it was moved there. */
const locate = (meta: Meta, entries: TreeEntry[]) => (meta.folder === undefined ? null : locateSkillFiles(meta.source, entries, meta.skillId, meta.folder)) ?? locateSkillFiles(meta.source, entries, meta.skillId);

/** Whether `dir` still holds exactly the files the last install wrote, ignoring bookkeeping and ignored folders. */
export async function matchesInstalled(dir: string, expected: Record<string, string>): Promise<boolean> {
  const actual: Record<string, string> = {};
  const walk = async (rel: string): Promise<boolean> => {
    const full = rel === "" ? dir : join(dir, ...rel.split("/"));
    const info = await lstat(full).catch(() => null);
    if (info === null || info.isSymbolicLink()) return false;
    if (info.isDirectory()) {
      const names = await readdir(full).catch(() => null);
      if (names === null) return false;
      for (const child of names) {
        if (child === META || child.startsWith(".opopencode-") || FOLDERS.test(child)) continue;
        if (!(await walk(rel === "" ? child : `${rel}/${child}`))) return false;
      }
      return true;
    }
    if (!info.isFile() || info.size > MAX_BYTES_PER_FILE) return false;
    const bytes = await readFile(full).catch(() => null);
    if (bytes === null) return false;
    if (rel === "" || rel in actual) return false;
    actual[rel] = sha256(bytes);
    return true;
  };
  if (!(await walk(""))) return false;
  const wanted = Object.keys(expected).sort(compareLex);
  const got = Object.keys(actual).sort(compareLex);
  return wanted.length === got.length && wanted.every((key, at) => key === got[at] && expected[key] === actual[key]);
}

async function writeAtomic(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.opopencode-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, text);
    for (let tries = 0; ; tries++) {
      // Windows refuses while another program holds the file open for a moment.
      try { await rename(temporary, path); return; } catch (error) {
        if (tries === 10 || !["EPERM", "EBUSY", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
      }
    }
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

interface Old { path: string; stamp: string }
/** One skill is put in place at a time, whichever project's window asked. */
const placing: { last: Promise<void> } = ((globalThis as Json).__opopencode_placing ??= { last: Promise.resolve() });

export class Skills {
  readonly config: string;
  readonly project: string | undefined;
  readonly roots: Roots;
  readonly home: string;
  private readonly discover: SkillOptions["discover"];
  private readonly gh: (path: string) => Promise<Json>;
  /** Repositories only the user's own sign-in opens. */
  private readonly closed = new Set<string>();
  /** One switch is written at a time, so two can't overwrite each other. */
  private switching: Promise<unknown> = Promise.resolve();

  constructor(options: SkillOptions) {
    this.home = options.home ?? process.env.OPENCODE_TEST_HOME ?? homedir();
    this.discover = options.discover;
    this.gh = options.gh ?? (async (path) => JSON.parse(await must("gh", ["api", path], { timeout: TIMEOUT_MS })));
    this.config = options.config;
    this.project = options.project;
    this.roots = { ...ROOTS, ...(options.roots ?? {}) };
  }

  /**
   * Search skills.sh, or list the skills in a GitHub link or `owner/repo`; an empty query lists popular skills.
   * A search never fails: finding nothing says why.
   */
  async catalog(input: { query?: string } = {}): Promise<Search> {
    const query = typeof input.query === "string" ? input.query.trim() : "";
    try {
      return await this.search(query);
    } catch (error) {
      const empty = error instanceof Trouble ? { title: error.title, hint: error.hint, retry: error.retry } : { title: messageOf(error).replace(/\.$/, ""), hint: "Try again in a moment.", retry: true };
      return { entries: [], empty };
    }
  }

  private async search(query: string): Promise<Search> {
    const github = parseGitHubInput(query);
    if (github !== null) {
      let discovered: Awaited<ReturnType<Skills["repoSkills"]>>;
      try {
        discovered = await this.repoSkills(github.source, github.ref, github.path);
      } catch (error) {
        // "word/word" may have been a search rather than a repository.
        const found = !github.fromUrl && error instanceof NoRepository ? await this.skillsSh(query).catch(() => []) : [];
        if (found.length > 0) return { entries: found };
        throw error;
      }
      if (discovered.skills.length === 0) {
        if (discovered.all.length > 0) throw new Trouble(`No skills at ${github.path} in ${github.source}`, "Paste the link to the repository itself to see all of its skills.");
        throw new Trouble(`${github.source} has no skills`, "A skill is a folder with a SKILL.md file. Try another repository, or search for what you need.");
      }
      return { repo: github.source, entries: discovered.skills.map(({ entry }) => (github.ref === undefined ? entry : { ...entry, ref: github.ref })) };
    }
    if (query.includes("://")) throw new Trouble("Only GitHub links work here", "Paste a github.com link, or search for what you need.");
    if ([...query].length === 1) throw new Trouble("Type at least 2 characters", "skills.sh can't search for less.");
    const entries = await this.skillsSh(query);
    if (entries.length === 0) throw new Trouble(query === "" ? "skills.sh lists nothing right now" : `Nothing on skills.sh for “${query}”`, "Try fewer or other words, or paste a GitHub link.");
    return { entries };
  }

  private async skillsSh(query: string): Promise<CatalogEntry[]> {
    const path = query === "" ? "/api/skills/all-time/0" : `/api/search?q=${percentEncode(query)}&limit=30`;
    const { status, body } = await this.get(`${this.roots.skillsSh}${path}`, "skills.sh", CATALOG_LIMIT);
    if (status !== 200) throw new Trouble(`skills.sh answered HTTP ${status}`, "Try again in a moment.", true);
    return decodeCatalogEntries(body);
  }

  /** Shows SKILL.md and the file list of a catalog skill without writing anything. */
  async preview(input: { entry?: unknown } = {}): Promise<Preview> {
    const entry = parseEntry(input.entry);
    if (!validSource(entry.source)) throw new Error(`Invalid skill source “${entry.source}”.`);
    if (!validSkillName(entry.skillId)) throw new Error(`Invalid skill id “${entry.skillId}”.`);
    const name = folderName(entry);
    if (name === null) throw new Error(`Invalid skill name “${entry.name}”.`);
    const commit = await this.resolveRevision(entry.source, entry.ref);
    const entries = await this.tree(entry.source, commit);
    const located = locateSkillFiles(entry.source, entries, entry.skillId);
    if (located === null) throw new Error(`Couldn't find SKILL.md for “${entry.skillId}” in ${entry.source}.`);
    const repoPath = located.prefix === "" ? "SKILL.md" : `${located.prefix}/SKILL.md`;
    const { status, body } = await this.file(entry.source, commit, repoPath);
    if (status !== 200) throw new Error(`Downloading SKILL.md from GitHub answered HTTP ${status}.`);
    const skillMd = Buffer.from(body).toString("utf8");
    const files = ["SKILL.md", ...located.files.filter((file) => file !== "SKILL.md").sort(compareLex)];
    return { name, skillId: entry.skillId, source: entry.source, commit, description: parseFrontmatter(skillMd)[1] ?? "", skillMd, files };
  }

  /** Downloads into a hidden staging folder and moves it into place. An existing skill is only overwritten when told to. */
  async install(input: { entry?: unknown; scope?: string; project?: string | null; /** Also over a skill by that name whose source isn't known. */ replace?: boolean } = {}): Promise<InstalledSkill> {
    const entry = parseEntry(input.entry);
    if (!validSource(entry.source)) throw new Error(`Invalid skill source “${entry.source}”.`);
    if (!validSkillName(entry.skillId)) throw new Error(`Invalid skill id “${entry.skillId}”.`);
    const name = folderName(entry);
    if (name === null) throw new Error(`Invalid skill name “${entry.name}”.`);
    const scope = input.scope === "global" || input.scope === "project" ? input.scope : null;
    if (scope === null) throw new Error("Choose whether to install the skill for everyone or for this project.");
    const project = scope === "project" ? await this.findProject(input.project, true) : null;
    const old = input.replace === true ? (await this.installed({ scope, project })).findLast((each) => each.name === name) : undefined;
    // The one that counts can have a source after all, when it was replaced in another window.
    if (old?.meta) throw new Error(`A skill named “${name}” is already installed. Update it or remove it first.`);
    const before = old === undefined ? undefined : { path: old.path, stamp: await stampOf(old.path) };
    const root = old === undefined ? await this.installRoot(scope, project) : dirname(old.path);
    await mkdir(root, { recursive: true }).catch((error) => { throw new Error(`Couldn't create the skills folder: ${messageOf(error)}`); });
    if (old?.path !== join(root, name) && (await lstat(join(root, name)).catch(() => null)) !== null) throw new Error(`A skill named “${name}” is already installed. Update it or remove it first.`);
    const commit = await this.resolveRevision(entry.source, entry.ref);
    const entries = await this.tree(entry.source, commit);
    const located = locateSkillFiles(entry.source, entries, entry.skillId);
    if (located === null) throw new Error(`Couldn't find SKILL.md for “${entry.skillId}” in ${entry.source}.`);
    return this.writeSkill(entry, name, scope, project, root, commit, located, before);
  }

  /** Installs every skill in a GitHub repository URL or `owner/repo`. Existing skills are left alone. */
  async installRepo(input: { source?: unknown; url?: unknown; scope?: string; project?: string | null } = {}): Promise<InstalledSkill[]> {
    const raw = typeof input.source === "string" ? input.source : typeof input.url === "string" ? input.url : "";
    if (raw.trim() === "") throw new Error("Give a GitHub repository URL or owner/repo.");
    const parsed = parseGitHubInput(raw);
    if (parsed === null) throw new Error(`Invalid GitHub repository “${raw.trim()}”.`);
    const scope = input.scope === "global" || input.scope === "project" ? input.scope : null;
    if (scope === null) throw new Error("Choose whether to install the skills for everyone or for this project.");
    const project = scope === "project" ? await this.findProject(input.project, true) : null;
    const root = await this.installRoot(scope, project);
    await mkdir(root, { recursive: true }).catch((error) => { throw new Error(`Couldn't create the skills folder: ${messageOf(error)}`); });
    const discovered = await this.repoSkills(parsed.source, parsed.ref, parsed.path);
    if (discovered.skills.length === 0) {
      if (discovered.all.length === 0) throw new Error(`No SKILL.md packages found in ${parsed.source}.`);
      throw new Error(`No SKILL.md packages found at ${parsed.path} in ${parsed.source}.`);
    }
    type Target = { entry: CatalogEntry; name: string; dir: string };
    const targets: Target[] = [];
    const names = new Set<string>();
    let already = 0;
    for (const found of discovered.skills) {
      const name = folderName(found.entry);
      if (name === null) continue;
      const key = asciiLower(name);
      if (names.has(key)) throw new Error(`Several packages in ${parsed.source} would install to ${name}.`);
      names.add(key);
      const final = join(root, name);
      const existing = await lstat(final).catch(() => null);
      if (existing !== null) {
        const meta = existing.isDirectory() && !existing.isSymbolicLink() ? await readMeta(final) : null;
        if (meta !== null && eqIgnoreAsciiCase(meta.source, parsed.source) && meta.skillId === found.entry.skillId) { already++; continue; }
        if (existing.isSymbolicLink()) throw new Error(`“${name}” is a link; remove it yourself.`);
        if (meta !== null) throw new Error(`${name} is already installed from ${meta.source}.`);
        throw new Error(`A skill named “${name}” is already installed. Update it or remove it first.`);
      }
      const entry = parsed.ref === undefined ? found.entry : { ...found.entry, ref: parsed.ref };
      targets.push({ entry, name, dir: found.dir });
    }
    if (targets.length === 0) {
      if (already > 0) throw new Error(`All skills from ${parsed.source} are already installed. Use Update to refresh them.`);
      throw new Error(`No SKILL.md packages found in ${parsed.source}.`);
    }
    const prepared: { target: Target; staging: string; files: Record<string, string>; skillMd: string }[] = [];
    try {
      for (const target of targets) {
        const located = locateSkillFiles(parsed.source, discovered.entries, target.entry.skillId, target.dir);
        if (located === null) throw new Error(`Couldn't find SKILL.md for “${target.entry.skillId}” in ${parsed.source}.`);
        const staged = await this.stage(parsed.source, discovered.commit, target.name, target.entry.skillId, located, root);
        prepared.push({ target, staging: staged.staging, files: staged.files, skillMd: staged.skillMd });
      }
      for (const item of prepared) {
        const meta: Meta = {
          source: parsed.source, skillId: item.target.entry.skillId, name: item.target.name, commit: discovered.commit,
          ...(parsed.ref === undefined ? {} : { ref: parsed.ref }), files: item.files, installedAt: Date.now(),
        };
        await writeFile(join(item.staging, META), JSON.stringify(meta, null, 2));
      }
      const done: string[] = [];
      try {
        for (const item of prepared) {
          await this.place(root, item.target.name, item.staging);
          done.push(item.target.name);
        }
      } catch (error) {
        for (const name of done) await rm(join(root, name), { recursive: true, force: true }).catch(() => {});
        throw error;
      }
      const policies = await this.rules(project);
      return prepared.map((item) => ({
        name: item.target.name, description: parseFrontmatter(item.skillMd)[1] ?? "", scope,
        source: parsed.source, commit: discovered.commit, managed: true, off: isSkillOff(policies, item.target.name), own: true, from: "",
      }));
    } finally {
      for (const item of prepared) await rm(item.staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * The skills OpenCode has for a folder, one per name, plus the ones turned off (OpenCode drops those from its list,
   * and they have to be turned on again somewhere).
   */
  async list(input: { project?: string | null } = {}): Promise<InstalledSkill[]> {
    const project = await this.findProject(input.project, false);
    const rules = await this.rules(project);
    const skills = await this.everywhere(project);
    const out = new Map<string, InstalledSkill>();
    for (const [name, at] of skills) {
      const off = isSkillOff(rules, name);
      if (!at.listed && !off) continue;
      const meta = at.own && basename(at.file) === "SKILL.md" ? await readMeta(dirname(at.file)) : null;
      out.set(name, {
        name, description: at.description ?? parseFrontmatter(await readTextFile(at.file, MAX_BYTES_PER_FILE) ?? "")[1] ?? "", scope: at.scope,
        ...(meta === null ? {} : { source: meta.source, commit: meta.commit }), managed: meta !== null, off, own: at.own, from: at.from,
      });
    }
    for (const rule of rules) {
      // Off and nowhere to be read: a built-in, or a folder named in the config.
      if (!isRule(rule) || rule.action !== "skill.use" || rule.effect !== "deny" || /[*?]/.test(rule.resource) || out.has(rule.resource)) continue;
      if (!skills.has(rule.resource) && isSkillOff(rules, rule.resource)) out.set(rule.resource, { name: rule.resource, description: "", scope: "global", managed: false, off: true, own: false, from: "" });
    }
    return [...out.values()].sort((a, b) => compareLex(a.name, b.name));
  }

  /** One installed skill's text, to read before turning it on or removing it. */
  async read(input: { name?: unknown; project?: string | null } = {}): Promise<{ markdown: string; folder: string }> {
    const at = (await this.everywhere(await this.findProject(input.project, false))).get(String(input.name));
    if (at === undefined) throw new Error("That skill's text isn't available.");
    const markdown = at.content ?? await readTextFile(at.file, MAX_BYTES_PER_FILE);
    if (markdown === null) throw new Error("That skill's text can't be read.");
    return { markdown, folder: at.file.startsWith("skill://") ? "" : this.short(dirname(at.file)) };
  }

  private short(path: string): string {
    return (path === this.home || path.startsWith(this.home + sep) ? `~${path.slice(this.home.length)}` : path).replaceAll("\\", "/");
  }

  /** Every skill by name, where OpenCode's wins over a folder read here, and later folders over earlier ones. */
  private async everywhere(project: string | null) {
    interface At { file: string; scope: Scope; own: boolean; from: string; listed: boolean; description?: string; content?: string }
    const above = project === null ? [] : await upward(project, this.home);
    const own = [
      ...this.ownRoots("global", null).map((root) => ({ root, scope: "global" as Scope })),
      ...(project === null ? [] : this.ownRoots("project", project).map((root) => ({ root, scope: "project" as Scope }))),
    ];
    const compat = [".claude", ".agents"].flatMap((folder) => [this.home, ...above].map((base, index) => ({ root: join(base, folder, "skills"), scope: (index === 0 ? "global" : "project") as Scope })));
    const parents = above.filter((folder) => folder !== project).flatMap((folder) => this.ownRoots("project", folder).map((root) => ({ root, scope: "project" as Scope })));
    const out = new Map<string, At>();
    for (const [list, mine] of [[compat, false], [parents, false], [own, true]] as const) {
      for (const { root, scope } of list) {
        const linked = (await lstat(root).catch(() => null))?.isSymbolicLink() === true;
        for (const { id, file, link } of await scan(root)) {
          const removable = mine && !link && !linked;
          // Before OpenCode has seen a skill just installed, it is listed from its own folder.
          out.set(id, { file, scope, own: removable, from: removable ? "" : this.short(root), listed: this.discover === undefined || mine });
        }
      }
    }
    for (const skill of (await this.discover?.(project)) ?? []) {
      const virtual = skill.path.startsWith("skill://");
      // OpenCode's list can be a moment behind a removal.
      if (!virtual && (await stat(skill.path).catch(() => null)) === null) continue;
      const known = out.get(skill.id);
      const same = known !== undefined && resolve(known.file) === resolve(skill.path);
      out.set(skill.id, {
        file: skill.path, listed: true, ...(skill.description === undefined ? {} : { description: skill.description }), content: skill.content,
        scope: same ? known.scope : project !== null && skill.path.startsWith(project + sep) ? "project" : "global",
        own: same && known.own,
        from: same ? known.from : virtual ? "OpenCode" : this.short(dirname(dirname(skill.path))),
      });
    }
    return out;
  }

  /** Compares each recorded commit with its repository's current HEAD. */
  async updates(input: { project?: string | null; scope?: string } = {}): Promise<{ updates: UpdateAvailable[]; errors: { name: string; error: string }[] }> {
    const updates: UpdateAvailable[] = [];
    const errors: { name: string; error: string }[] = [];
    const heads = new Map<string, Promise<string>>();
    // Skills often share a repository, and GitHub allows few requests an hour.
    const trees = new Map<string, Promise<TreeEntry[]>>();
    const named = await this.named();
    for (const { name, scope, path, single, meta: recorded } of await this.installed(input)) {
      const meta = recorded ?? (scope === "global" && !single ? named.get(name) : undefined);
      if (meta === undefined) continue;
      let head: string;
      try {
        const key = `${meta.source}\0${meta.ref ?? ""}`;
        let pending = heads.get(key);
        if (pending === undefined) { pending = this.resolveRevision(meta.source, meta.ref); heads.set(key, pending); }
        head = await pending;
      } catch (error) {
        errors.push({ name, error: messageOf(error) });
        continue;
      }
      if (recorded === null) {
        // No record says what was installed, so the files themselves are compared. The same ones only lack the record.
        try { if (await this.adopt(path, meta, head, trees)) continue; } catch (error) { errors.push({ name, error: messageOf(error) }); continue; }
      }
      if (head !== meta.commit) updates.push({ name, scope, source: meta.source, from: meta.commit, to: head });
    }
    return { updates, errors };
  }

  /** Sources that `npx skills` wrote down, for skills that were copied here without a record. Their `commit` is empty: what is installed isn't known. */
  private async named(): Promise<Map<string, Meta>> {
    const out = new Map<string, Meta>();
    let lock: unknown;
    try { lock = JSON.parse(await readTextFile(join(this.home, ".agents", ".skill-lock.json"), MAX_BYTES_PER_FILE) ?? "null"); } catch { return out; }
    for (const [name, each] of Object.entries(plain(lock) && plain(lock["skills"]) ? lock["skills"] : {})) {
      if (!plain(each) || each["sourceType"] !== "github" || typeof each["source"] !== "string" || !validSource(each["source"]) || !validSkillName(name) || typeof each["skillPath"] !== "string") continue;
      const folder = packageDir(each["skillPath"]);
      const skillId = folder ? folder.slice(folder.lastIndexOf("/") + 1) : name;
      const ref = each["ref"];
      if (validSkillName(skillId)) out.set(name, { source: each["source"], skillId, name, commit: "", ...(typeof ref === "string" && validRef(ref) ? { ref } : {}), ...(folder === null ? {} : { folder }), files: {}, installedAt: 0 });
    }
    return out;
  }

  /** Records the source of a skill that is the same, file for file, as the one there at `commit`. False when it isn't. */
  private async adopt(dir: string, meta: Meta, commit: string, trees: Map<string, Promise<TreeEntry[]>>): Promise<boolean> {
    const key = `${meta.source}\0${commit}`;
    if (!trees.has(key)) trees.set(key, this.tree(meta.source, commit));
    const entries = await trees.get(key)!;
    const located = locate(meta, entries);
    if (located === null) throw new Error(`Couldn't find SKILL.md for “${meta.skillId}” in ${meta.source}.`);
    const shas = new Map(entries.map((entry) => [entry.path, entry.sha]));
    const files: Record<string, string> = {};
    for (const rel of located.files) {
      const path = join(dir, ...rel.split("/"));
      const info = await lstat(path).catch(() => null);
      if (!info?.isFile() || info.size > MAX_BYTES_PER_FILE) return false;
      const bytes = await readFile(path);
      if (createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") !== shas.get(located.prefix === "" ? rel : `${located.prefix}/${rel}`)) return false;
      files[rel] = sha256(bytes);
    }
    // A file of the user's own beside them is an edit.
    if (!(await matchesInstalled(dir, files))) return false;
    await writeAtomic(join(dir, META), JSON.stringify({ ...meta, commit, files, installedAt: Date.now() } satisfies Meta, null, 2));
    return true;
  }

  /** The skills in OpenCode's own folders, with what was recorded when this plugin installed them. */
  private async installed(input: { project?: string | null; scope?: string }): Promise<{ name: string; scope: Scope; /** Its folder, or its file when it is a `single` one. */ path: string; single: boolean; meta: Meta | null }[]> {
    const out: { name: string; scope: Scope; path: string; single: boolean; meta: Meta | null }[] = [];
    for (const scope of await this.scopesFor(input.scope, input.project)) {
      const project = scope === "project" ? await this.findProject(input.project, true) : null;
      for (const root of this.ownRoots(scope, project)) {
        if ((await lstat(root).catch(() => null))?.isSymbolicLink()) continue;
        for (const { id, file, link } of await scan(root)) {
          // A SKILL.md lying in the root makes no folder of its own either.
          const single = basename(file) !== "SKILL.md" || dirname(file) === root;
          if (!link) out.push({ name: id, scope, path: single ? file : dirname(file), single, meta: single ? null : await readMeta(dirname(file)) });
        }
      }
    }
    return out;
  }

  /**
   * Updates the named skills, or every managed skill in scope when no names are given. A skill whose files changed
   * since it was installed is reported in `conflicts` and left alone until called again with `force`.
   */
  async update(input: { names?: unknown; scope?: string; project?: string | null; force?: boolean } = {}): Promise<UpdateResult> {
    const result: UpdateResult = { updated: [], unchanged: [], conflicts: [], failures: [] };
    const force = input.force === true;
    const names = Array.isArray(input.names) ? input.names.filter((name): name is string => typeof name === "string") : null;
    if (names !== null && names.length === 0) return result;
    type Target = { name: string; path: string; meta: Meta };
    const named = await this.named();
    const candidates = (await this.installed(input)).filter((each) => names === null || names.includes(each.name)).map((each) => ({ ...each, meta: each.meta ?? (each.scope === "global" && !each.single ? named.get(each.name) ?? null : null) }));
    const targets: Target[] = [];
    if (names === null) {
      for (const candidate of candidates) if (candidate.meta !== null) targets.push({ ...candidate, meta: candidate.meta });
    } else {
      for (const name of names) {
        const found = candidates.findLast((candidate) => candidate.name === name && candidate.meta !== null);
        if (found?.meta) targets.push({ ...found, meta: found.meta });
        else if (candidates.some((candidate) => candidate.name === name)) result.failures.push({ name, error: `${name} has no recorded source, so it can't be updated. Find it under Skills and choose Replace.` });
        else result.failures.push({ name, error: `No installed skill is named “${name}”.` });
      }
    }
    const heads = new Map<string, Promise<string>>();
    for (const target of targets) {
      const { name, path, meta } = target;
      const root = dirname(path);
      try {
        const before = { path, stamp: await stampOf(path) };
        const key = `${meta.source}\0${meta.ref ?? ""}`;
        let pending = heads.get(key);
        if (pending === undefined) { pending = this.resolveRevision(meta.source, meta.ref); heads.set(key, pending); }
        const commit = await pending;
        if (commit === meta.commit) { result.unchanged.push(name); continue; }
        const entries = await this.tree(meta.source, commit);
        const located = locate(meta, entries);
        if (located === null) throw new Error(`Couldn't find SKILL.md for “${meta.skillId}” in ${meta.source}.`);
        const staged = await this.stage(meta.source, commit, name, meta.skillId, located, root);
        let keep = false;
        try {
          if (!force && !(await matchesInstalled(path, meta.files)) && !(await matchesInstalled(path, staged.files))) {
            result.conflicts.push(name);
            continue;
          }
          await writeFile(join(staged.staging, META), JSON.stringify({ source: meta.source, skillId: meta.skillId, name: name, commit, ...(meta.ref === undefined ? {} : { ref: meta.ref }), ...(meta.folder === undefined ? {} : { folder: located.prefix }), files: staged.files, installedAt: Date.now() } satisfies Meta, null, 2));
          await this.place(root, name, staged.staging, before);
          keep = true;
          result.updated.push(name);
        } finally {
          if (!keep) await rm(staged.staging, { recursive: true, force: true }).catch(() => {});
        }
      } catch (error) {
        result.failures.push({ name: name, error: messageOf(error) });
      }
    }
    return result;
  }

  /** Deletes a skill from OpenCode's own folder. Links are refused, never followed. */
  async remove(input: { name?: unknown; scope?: string; project?: string | null } = {}): Promise<{ name: string; scope: Scope }> {
    const name = typeof input.name === "string" ? input.name : "";
    if (!safeName(name) || name.startsWith(".")) throw new Error("Invalid skill name.");
    const scope: Scope = input.scope === "project" ? "project" : "global";
    const project = scope === "project" ? await this.findProject(input.project, true) : null;
    let removed = false;
    for (const root of this.ownRoots(scope, project)) {
      const linked = (await lstat(root).catch(() => null))?.isSymbolicLink() === true;
      for (const { id, file, link } of await scan(root)) {
        if (id !== name) continue;
        if (link || linked) throw new Error(`“${name}” is a link; remove it yourself.`);
        const target = basename(file) === "SKILL.md" ? dirname(file) : file;
        if (!within(root, target)) continue;
        await rm(target, { recursive: true, force: true });
        removed = true;
      }
    }
    if (!removed) throw new Error(`No skill named “${name}” is installed${scope === "project" ? " in this project" : ""}.`);
    return { name, scope };
  }

  /**
   * Turns a skill off or on with a `skill.use` rule, in the project's config for a project's skill and in the global one
   * otherwise. OpenCode then leaves it out everywhere: its own tool, its instructions and the list lent to the others.
   */
  toggle(input: { name?: unknown; scope?: string; project?: string | null; on?: unknown } = {}): Promise<{ name: string; off: boolean }> {
    const done = this.switching.then(() => this.flip(input));
    this.switching = done.catch(() => {});
    return done;
  }

  private async flip(input: { name?: unknown; scope?: string; project?: string | null; on?: unknown }): Promise<{ name: string; off: boolean }> {
    const name = typeof input.name === "string" ? input.name : "";
    // A star would make the rule cover other skills too.
    if (name === "" || /[*?\u0000-\u001f]/.test(name)) throw new Error("Invalid skill name.");
    if (typeof input.on !== "boolean") throw new Error("Say whether the skill should be on or off.");
    const on = input.on;
    const project = await this.findProject(input.project, input.scope === "project");
    const global = await configDocs(this.config, GLOBAL_CONFIGS, true);
    const local = project === null ? [] : await configDocs(project, PROJECT_CONFIGS, true);
    const fresh = (folder: string): Doc => ({ path: join(folder, "opencode.json"), text: "{}\n", policies: [] });
    if (global.length === 0) global.push(fresh(this.config));
    if (project !== null && local.length === 0) local.push(fresh(project));
    const docs = [...global, ...local];
    const before = docs.map((doc) => JSON.stringify(doc.policies));
    for (const doc of docs) doc.policies = doc.policies.filter((rule) => !(isRule(rule) && rule.action === "skill.use" && eqIgnoreAsciiCase(rule.resource, name)));
    const rule = { action: "skill.use", resource: name, effect: on ? "allow" : "deny" };
    const target = (input.scope === "project" ? local : global).at(-1)!;
    // Turning on needs a rule only when a wildcard still denies. The global config has the last word.
    if (!on || isSkillOff(ruled(global, local), name)) target.policies.push(rule);
    if (isSkillOff(ruled(global, local), name) === on && target !== global.at(-1)) global.at(-1)!.policies.push(rule);
    for (const [at, doc] of docs.entries()) {
      if (JSON.stringify(doc.policies) !== before[at]) await writeAtomic(doc.path, editJsonc(doc.text, "policies", doc.policies.length === 0 ? undefined : doc.policies));
    }
    return { name, off: !on };
  }

  private async rules(project: string | null): Promise<unknown[]> {
    return ruled(await configDocs(this.config, GLOBAL_CONFIGS, false), project === null ? [] : await configDocs(project, PROJECT_CONFIGS, false));
  }

  /** The two folder names OpenCode reads. */
  private ownRoots(scope: Scope, project: string | null): string[] {
    const base = scope === "global" ? this.config : join(project!, ".opencode");
    return [join(base, "skills"), join(base, "skill")];
  }

  /** Never into a linked folder: the files would land in whatever it points at, such as `~/.agents`. */
  private async installRoot(scope: Scope, project: string | null): Promise<string> {
    const linked = async (path: string) => (await lstat(path).catch(() => null))?.isSymbolicLink() === true;
    for (const root of this.ownRoots(scope, project)) if (!(await linked(root)) && !(scope === "project" && (await linked(dirname(root))))) return root;
    throw new Error("OpenCode's skills folder is a link, so nothing is installed into it.");
  }

  private async findProject(value: unknown, required: boolean): Promise<string | null> {
    const given = value === undefined ? this.project : value;
    if (given === undefined || given === null || given === "") {
      if (required) throw new Error("Pick a project folder first.");
      return null;
    }
    if (typeof given !== "string" || !isAbsolute(given)) throw new Error("Project folder must be an absolute path.");
    const folder = resolve(given);
    const info = await stat(folder).catch(() => null);
    if (info?.isDirectory() !== true) {
      if (required) throw new Error("That project folder doesn't exist.");
      return null;
    }
    return folder;
  }

  private async scopesFor(scope: unknown, project: string | null | undefined): Promise<("global" | "project")[]> {
    if (scope === "global") return ["global"];
    if (scope === "project") {
      await this.findProject(project, true);
      return ["project"];
    }
    const found = await this.findProject(project, false);
    return found === null ? ["global"] : ["global", "project"];
  }

  private async file(source: string, commit: string, repoPath: string): Promise<{ status: number; body: Uint8Array }> {
    const path = repoPath.split("/").map(percentEncode).join("/");
    if (!this.closed.has(source)) return this.get(`${this.roots.raw}/${source}/${commit}/${path}`, "GitHub", MAX_BYTES_PER_FILE);
    const found = await this.gh(`repos/${source}/contents/${path}?ref=${commit}`);
    // GitHub leaves the content out of a file over 1 MiB, the largest a skill may have.
    if (found?.encoding !== "base64" || found.size > MAX_BYTES_PER_FILE) throw new Error(`GitHub sent more than ${MAX_BYTES_PER_FILE} bytes.`);
    return { status: 200, body: Buffer.from(found.content, "base64") };
  }

  private async repoSkills(source: string, ref: string | undefined, path: string): Promise<{ commit: string; entries: TreeEntry[]; all: FoundRepoSkill[]; skills: FoundRepoSkill[] }> {
    const commit = await this.resolveRevision(source, ref);
    const entries = await this.tree(source, commit);
    const all = findRepoSkills(source, entries);
    const skills = path === "" ? all : all.filter(({ dir }) => matchesRepoPath(dir, path, all));
    return { commit, entries, all, skills };
  }

  private async writeSkill(entry: CatalogEntry, name: string, scope: "global" | "project", project: string | null, root: string, commit: string, located: { prefix: string; files: string[] }, old?: Old): Promise<InstalledSkill> {
    const staged = await this.stage(entry.source, commit, name, entry.skillId, located, root);
    try {
      const description = parseFrontmatter(staged.skillMd)[1] ?? "";
      const meta: Meta = {
        source: entry.source, skillId: entry.skillId, name, commit,
        ...(entry.ref === undefined ? {} : { ref: entry.ref }), files: staged.files, installedAt: Date.now(),
      };
      await writeFile(join(staged.staging, META), JSON.stringify(meta, null, 2));
      await this.place(root, name, staged.staging, old);
      const off = isSkillOff(await this.rules(project), name);
      return { name, description, scope, source: entry.source, commit, managed: true, off, own: true, from: "" };
    } finally {
      await rm(staged.staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async resolveRevision(source: string, ref?: string): Promise<string> {
    if (!validSource(source)) throw new Error(`Invalid skill source “${source}”.`);
    if (ref !== undefined && !validRef(ref)) throw new Error("Invalid GitHub ref.");
    if (ref !== undefined && OID.test(ref)) return ref;
    const url = `${this.roots.github}/${source}/info/refs?service=git-upload-pack`;
    const { status, body } = await this.get(url, "GitHub", REFS_LIMIT);
    // GitHub asks for a password for a repository that isn't there or isn't public.
    if (status === 401 || status === 403 || status === 404) {
      const repository = await this.gh(`repos/${source}`).catch(() => null);
      if (repository === null) throw new NoRepository(source);
      const found = await this.gh(`repos/${source}/commits/${percentEncode(ref ?? repository.default_branch)}`).catch(() => null);
      if (!OID.test(found?.sha ?? "")) throw new Error(ref === undefined ? `GitHub's ${source} is empty.` : `GitHub's ${source} has no ${ref}.`);
      this.closed.add(source);
      return found.sha;
    }
    if (status !== 200) throw new Trouble(`GitHub answered HTTP ${status} for ${source}`, "Try again in a moment.", true);
    let advertisement: Advertisement;
    try { advertisement = parseAdvertisement(body); } catch (error) { throw new Error(`GitHub sent something unexpected for ${source}: ${messageOf(error)}`); }
    if (ref === undefined) {
      if (advertisement.head === null) throw new Error(`GitHub sent something unexpected for ${source}: the ref advertisement does not name HEAD`);
      return advertisement.head;
    }
    const candidates = [`refs/heads/${ref}`, `refs/tags/${ref}^{}`, `refs/tags/${ref}`, ref.startsWith("refs/") ? ref : `refs/${ref}`];
    for (const candidate of candidates) {
      const found = advertisement.refs.get(candidate);
      if (found !== undefined) return found;
    }
    throw new Error(`GitHub's ${source} has no ${ref}.`);
  }

  private async tree(source: string, commit: string): Promise<TreeEntry[]> {
    const path = `repos/${source}/git/trees/${commit}?recursive=1`;
    if (this.closed.has(source)) return decodeTree(Buffer.from(JSON.stringify(await this.gh(path))));
    const { status, body } = await this.get(`${this.roots.api}/${path}`, "GitHub", TREE_LIMIT);
    if (status !== 200) throw new Error(`GitHub answered HTTP ${status} for ${source}.`);
    return decodeTree(body);
  }

  /** Downloads every file into a hidden temporary folder next to its final place. */
  private async stage(source: string, commit: string, name: string, skillId: string, located: { prefix: string; files: string[] }, root: string): Promise<{ staging: string; files: Record<string, string>; skillMd: string }> {
    await mkdir(root, { recursive: true }).catch((error) => { throw new Error(`Couldn't create the skills folder: ${messageOf(error)}`); });
    const staging = join(root, `.opopencode-staging-${randomUUID()}`);
    await mkdir(staging, { recursive: true });
    try {
      const files: Record<string, string> = {};
      let total = 0;
      for (const rel of located.files) {
        const repoPath = located.prefix === "" ? rel : `${located.prefix}/${rel}`;
        const { status, body } = await this.file(source, commit, repoPath);
        if (status !== 200) throw new Error(`Downloading ${rel} from GitHub answered HTTP ${status}.`);
        total += body.byteLength;
        if (total > MAX_BYTES_PER_SKILL) throw new Error(`Skill “${name}” is larger than ${MAX_BYTES_PER_SKILL / (1024 * 1024)} MiB.`);
        const dst = resolve(staging, ...rel.split("/"));
        if (!within(staging, dst) || !isSafeRelPath(rel)) throw new Error(`Refusing unsafe file path “${rel}”.`);
        await mkdir(dirname(dst), { recursive: true });
        await writeFile(dst, body);
        files[rel] = sha256(body);
      }
      const markdown = await readFile(join(staging, "SKILL.md")).catch(() => null);
      if (markdown === null) throw new Error(`The download for “${skillId}” has no SKILL.md.`);
      return { staging, files, skillMd: markdown.toString("utf8") };
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  /** `old` is what it takes the place of, as it was when that was decided. */
  private place(root: string, name: string, staging: string, old?: Old): Promise<void> {
    const done = placing.last.then(() => this.swap(root, name, staging, old));
    placing.last = done.catch(() => {});
    return done;
  }

  private async swap(root: string, name: string, staging: string, old?: Old) {
    const final = join(root, name);
    if (old !== undefined && (await stampOf(old.path)) !== old.stamp) throw new Error(CHANGED);
    const existing = await lstat(final).catch(() => null);
    if (existing !== null && old?.path !== final) throw new Error(`A skill named “${name}” is already installed. Update it or remove it first.`);
    if (existing?.isSymbolicLink()) throw new Error(`“${name}” is a link; remove it yourself.`);
    if (existing !== null && !existing.isDirectory()) throw new Error(`A file named “${name}” is in the way.`);
    const backup = join(root, `.opopencode-old-${randomUUID()}`);
    let moved = false;
    try {
      if (existing !== null) { await rename(final, backup); moved = true; }
      try { await rename(staging, final); }
      catch (error) { if (moved) await rename(backup, final).catch(() => {}); throw error; }
      if (moved) await rm(backup, { recursive: true, force: true }).catch(() => {});
      // A single file, which now has a folder in its place.
      else if (old !== undefined) await rm(old.path, { force: true });
    } catch (error) {
      throw new Error(`Couldn't place “${name}”: ${messageOf(error)}`);
    }
  }

  private async get(url: string, label: string, limit: number): Promise<{ status: number; body: Uint8Array }> {
    let response: Response;
    try {
      response = await fetch(url, { headers: { "user-agent": USER_AGENT, accept: "application/json, text/plain, */*" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (error) {
      throw unreachable(label, error);
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 429 || (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0")) throw rateLimit(response);
      return { status: response.status, body: new Uint8Array() };
    }
    const length = Number(response.headers.get("content-length"));
    if (Number.isFinite(length) && length > limit) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`${label} sent more than ${limit} bytes.`);
    }
    if (!response.body) return { status: response.status, body: new Uint8Array() };
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) {
          await reader.cancel().catch(() => {});
          throw new Error(`${label} sent more than ${limit} bytes.`);
        }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof Error && / sent more than /.test(error.message)) throw error;
      throw unreachable(label, error);
    } finally {
      reader.releaseLock();
    }
    return { status: response.status, body: Buffer.concat(chunks, total) };
  }
}

const LINE = 200;

/** What one agent's rules say about an action, by OpenCode's wildcards: the last that fits counts. */
export const effectOf = (rules: unknown, action: string, resource: string): string | undefined => (Array.isArray(rules) ? rules : []).findLast((rule: Json) => wildcard(rule.action, action) && wildcard(rule.resource, resource))?.effect;

/**
 * OpenCode's `skill` tool for the agents that don't have OpenCode's tools. The list is OpenCode's own, so a skill that
 * is off or denied is gone here too, and nothing is copied or linked into the agent's folders.
 */
export function skillTool(ctx: Json): Offered {
  const all = async (): Promise<Discovered[]> => { const found = await ctx.skill.list(); return found?.data ?? found; };
  const rulesOf = async (agent: string | undefined): Promise<unknown> => {
    const found = await ctx.agent.list().catch(() => null);
    return (found?.data ?? found)?.find((each: Json) => each.id === (agent ?? "build"))?.permissions;
  };
  const load = "Load a skill: expert instructions and files for one kind of task. Call it before starting work a skill below covers, or when the user names a skill.";
  return {
    name: "skill", reads: true, description: load,
    async describe(agent) {
      const rules = await rulesOf(agent);
      const lines = (await all())
        .filter((skill) => skill.description !== undefined && skill.autoinvoke !== false && effectOf(rules, "skill", skill.id) !== "deny")
        .sort((a, b) => compareLex(a.id, b.id))
        .map((skill) => {
          const text = skill.description!.replace(/\s+/g, " ").trim();
          return `- ${skill.id}: ${text.length > LINE ? `${text.slice(0, LINE).trimEnd()}…` : text}`;
        });
      return lines.length === 0 ? `${load}\nNo skills are listed right now.` : `${load}\nSkills:\n${lines.join("\n")}`;
    },
    input: { type: "object", properties: { id: { type: "string", description: "The skill's id" } }, required: ["id"], additionalProperties: false },
    async execute(input: Json, call: Json) {
      const skill = (await all()).find((each) => each.id === input.id);
      if (skill === undefined) throw new Error(`No skill is called ${input.id}, or it is turned off.`);
      await ctx.permission.assert({ sessionID: call.sessionID, agent: call.agent, action: "skill", resources: [skill.id], save: [skill.id], metadata: { opopencode: true }, source: { type: "tool", messageID: call.messageID, id: call.id } });
      return { content: await modelOutput(skill) };
    },
  };
}

/** The same text OpenCode's own tool answers with. */
async function modelOutput(skill: Discovered): Promise<string> {
  const head = [`<skill_content name="${skill.id}">`, `# Skill: ${skill.id}`, "", skill.content.trim()];
  if (skill.path.startsWith("skill://")) return [...head, "</skill_content>"].join("\n");
  const folder = dirname(skill.path);
  const files: string[] = [];
  if (basename(skill.path) === "SKILL.md") {
    const entries = await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(entry.parentPath, entry.name);
      if (entry.isFile() && entry.name !== "SKILL.md" && entry.name !== META && !relative(folder, path).split(sep).some((part) => FOLDERS.test(part))) files.push(path);
    }
  }
  return [
    ...head, "", `Base directory for this skill: ${folder}`, "Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.",
    "Note: file list is sampled.", "", "<skill_files>", ...files.sort(compareLex).slice(0, 10).map((file) => `<file>${file}</file>`), "</skill_files>", "</skill_content>",
  ].join("\n");
}
