import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, delimiter, dirname, extname, join, parse, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

type Json = any;
const WINDOWS = process.platform === "win32";

export interface Language {
  name: string;
  /** File extensions, and what the protocol calls their language. */
  files: Record<string, string>;
  markers: string[];
  /** TypeScript comes from the project; the others are programs the user installs. */
  program?: string;
  args?: string[];
  install: string;
  /** One server for the whole Cargo workspace, not one per crate. */
  outermost?: boolean;
  options?: Json;
}

export const LANGUAGES: Language[] = [
  {
    name: "TypeScript", markers: ["tsconfig.json", "jsconfig.json", "package.json"], install: "npm install -D typescript",
    files: { ts: "typescript", mts: "typescript", cts: "typescript", tsx: "typescriptreact", js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascriptreact" },
  },
  {
    name: "Rust", markers: ["Cargo.toml"], files: { rs: "rust" }, program: "rust-analyzer", install: "rustup component add rust-analyzer", outermost: true,
    // It searches only types by default, and would read every dependency ahead before it says it is ready.
    options: { checkOnSave: false, cachePriming: { enable: false }, workspace: { symbol: { search: { kind: "all_symbols" } } } },
  },
  { name: "Go", markers: ["go.mod"], files: { go: "go" }, program: "gopls", install: "go install golang.org/x/tools/gopls@latest" },
  { name: "Python", markers: ["pyproject.toml", "pyrightconfig.json", "requirements.txt", "setup.py"], files: { py: "python", pyi: "python" }, program: "pyright-langserver", args: ["--stdio"], install: "npm install -g pyright" },
  {
    name: "C and C++", markers: ["compile_commands.json", "compile_flags.txt", "CMakeLists.txt"], program: "clangd", install: "clangd from LLVM",
    files: { c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", hxx: "cpp" },
  },
];

const extension = (file: string) => extname(file).slice(1).toLowerCase();
export const languageOf = (file: string) => LANGUAGES.find((each) => extension(file) in each.files);
export const languageID = (language: Language, file: string) => language.files[extension(file)]!;
export const languageNamed = (name: string) => LANGUAGES.find((each) => each.name.toLowerCase() === name.toLowerCase() || Object.values(each.files).includes(name.toLowerCase()));

export const isInside = (path: string, folder: string) => { const way = relative(folder, path); return way !== ".." && !way.startsWith(`..${sep}`) && parse(way).root === ""; };
const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() === true;
const marked = (folder: string, language: Language) => language.markers.some((marker) => existsSync(join(folder, marker)));

/** `folder` and the folders above it, leaving out the drive's own root, where anyone may put a `node_modules` on Windows. */
function* upwards(folder: string) { for (let at = folder; dirname(at) !== at; at = dirname(at)) yield at; }

/** A program and how to start it, without a shell: an npm command on Windows is a batch file around a script, so Node runs that script. */
function runnable(path: string): string[] | null {
  if (!isFile(path)) return null;
  if (!WINDOWS) { try { accessSync(path, constants.X_OK); return [path]; } catch { return null; } }
  if (!path.toLowerCase().endsWith(".cmd")) return [path];
  const script = /"%(?:~dp0|dp0%)\\?([^"%]+\.[cm]?js)"/i.exec(readFileSync(path, "utf8"))?.[1];
  const node = script === undefined ? null : onPath("node");
  return node === null ? null : [...node, join(dirname(path), script!)];
}

function onPath(name: string, first: string[] = []): string[] | null {
  // An app started from the dock has a short PATH, without the places these programs are installed to.
  const usual = [join(homedir(), ".cargo", "bin"), join(homedir(), "go", "bin"), ...(WINDOWS ? [] : ["/opt/homebrew/bin", "/usr/local/bin"])];
  for (const folder of [...first, ...(process.env.PATH ?? "").split(delimiter), ...usual]) {
    if (folder === "") continue;
    for (const ending of WINDOWS ? [".exe", ".cmd"] : [""]) {
      const found = runnable(join(folder, name + ending));
      if (found !== null) return found;
    }
  }
  return null;
}

export interface Start { root: string; command: string[]; options?: Json; /** Runs the project's tsserver, which is asked for diagnostics directly. */ tsserver?: boolean }

/** How to run the server for files in `folder`, or an error that says what to install. Both folders are real paths. */
export function startFor(language: Language, folder: string, project: string): Start {
  const inProject = [...upwards(folder)].filter((each) => isInside(each, project));
  if (language.program === undefined) return typescript(folder, project);
  const roots = inProject.filter((each) => marked(each, language));
  const command = onPath(language.program, inProject.map((each) => join(each, "node_modules", ".bin")));
  if (command === null) throw new Error(`${language.name} has no language server here: ${language.program} was not found. Install it: ${language.install}`);
  return { root: (language.outermost ? roots.at(-1) : roots[0]) ?? project, command: [...command, ...(language.args ?? [])], options: language.options };
}

function typescript(folder: string, project: string): Start {
  for (const at of upwards(folder)) {
    const manifest = join(at, "node_modules", "typescript", "package.json");
    if (!isFile(manifest)) continue;
    const root = isInside(at, project) ? at : project;
    // From version 7 TypeScript is a native program with its own language server. Before, it is a library that needs one around it.
    const tsserver = join(dirname(manifest), "lib", "tsserver.js");
    if (isFile(tsserver)) {
      const node = onPath("node");
      if (node === null) throw new Error("TypeScript's language server needs Node.js, which was not found. Install it from https://nodejs.org");
      return {
        root, command: [...node, fileURLToPath(new URL("./typescript-language-server.mjs", import.meta.url)), "--stdio"], tsserver: true,
        // Its second process, for syntax only, would answer "nothing found" while the first still loads the project.
        options: { disableAutomaticTypingAcquisition: true, tsserver: { path: tsserver, useSyntaxServer: "never" } },
      };
    }
    const real = realpathSync.native(manifest);
    try {
      const native = createRequire(real).resolve(`@typescript/typescript-${process.platform}-${process.arch}/package.json`);
      return { root, command: [join(dirname(native), "lib", WINDOWS ? "tsc.exe" : "tsc"), "--lsp", "--stdio"], options: { disableAutomaticTypeAcquisition: true } };
    } catch { throw new Error(`The TypeScript in ${basename(at)} is incomplete. Install it again: npm install`); }
  }
  throw new Error("This project has no TypeScript of its own, which its language server needs. Install it: npm install -D typescript");
}

const SKIP = /^(\.|node_modules$|target$|dist$|build$|out$|vendor$)/;
const list = (folder: string) => { try { return readdirSync(folder, { withFileTypes: true }); } catch { return []; } };

/** The languages of a project that have a server, each with the folder that showed it. Looks at the project's top two levels only. */
export function usable(project: string): { language: Language; folder: string }[] {
  const entries = list(project);
  const folders = [project, ...entries.filter((each) => each.isDirectory() && !SKIP.test(each.name)).slice(0, 200).map((each) => join(project, each.name))];
  return LANGUAGES.flatMap((language) => {
    const shown = folders.filter((folder) => marked(folder, language));
    if (shown.length === 0 && entries.some((each) => each.isFile() && languageOf(each.name) === language)) shown.push(project);
    const folder = shown.find((each) => { try { startFor(language, each, project); return true; } catch { return false; } });
    return folder === undefined ? [] : [{ language, folder }];
  });
}

/** A file from the folder with the most of a language's code. TypeScript only searches projects with a file open. */
export function someFile(language: Language, root: string): string | undefined {
  let best: string[] = [];
  const folders = [root];
  for (let at = 0; at < folders.length && at < 1000; at++) {
    const entries = list(folders[at]!);
    const files = entries.filter((each) => each.isFile() && languageOf(each.name) === language).map((each) => join(folders[at]!, each.name));
    if (files.length > best.length) best = files;
    for (const each of entries) if (each.isDirectory() && !SKIP.test(each.name)) folders.push(join(folders[at]!, each.name));
  }
  return best[0];
}
