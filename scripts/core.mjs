// Builds core/ into dist/core.wasm. Used by build.mjs, and by itself as `node scripts/core.mjs`.
// `node scripts/core.mjs check` checks it, and `test` runs the tests written in Blood.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
// Homebrew keeps LLVM and its linker off PATH, and Apple's Clang can't build WebAssembly.
const brew = (name, program) => ["/opt/homebrew/opt", "/usr/local/opt"].flatMap((base) => [`${name}@22`, name].map((each) => join(base, each, "bin", program))).find(existsSync);

function blood(args, options) {
  const env = { ...process.env };
  if (process.platform === "darwin") {
    env.BLOOD_CC ||= brew("llvm", "clang") ?? "";
    env.BLOOD_WASM_LD ||= brew("lld", "wasm-ld") ?? "";
    for (const name of ["BLOOD_CC", "BLOOD_WASM_LD"]) if (env[name] === "") delete env[name];
  }
  // OPOPENCODE_BLOOD names another compiler.
  const installed = join(homedir(), ".blood", "bin", "blood");
  const program = env.OPOPENCODE_BLOOD || (existsSync(installed) ? installed : "blood");
  const ran = spawnSync(program, args, { cwd: join(root, "core"), env, encoding: "utf8", ...options });
  if (ran.error) throw new Error(`Blood could not start: ${ran.error.message}. Install it from https://github.com/anomalyco/blood`);
  return ran;
}

/** What the core answers to, as a type, so that a wrong name is found by `npm run check`. Says whether it was up to date. */
async function names(write) {
  const file = join(root, "src", "core-names.ts");
  const found = [...(await readFile(join(root, "core", "logic", "main.blood"), "utf8")).matchAll(/^ +"([\w.]+)" =>/gm)].map((match) => match[1]).sort();
  const text = `// Written by scripts/core.mjs from core/logic/main.blood.\nexport type CoreName =\n${found.map((name) => `  | "${name}"`).join("\n")};\n`;
  const same = text === (await readFile(file, "utf8").catch(() => ""));
  if (!same && write) await writeFile(file, text);
  return same;
}

export async function core() {
  await names(true);
  const out = join(root, "dist", "core.wasm");
  await mkdir(dirname(out), { recursive: true });
  const ran = blood(["build", "op.wasm.root", "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "-o", out]);
  if (ran.status !== 0) throw new Error(`Blood could not build core/:\n${ran.stdout}${ran.stderr}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [what] = process.argv.slice(2);
  if (what === "check" && !(await names(false))) throw new Error("src/core-names.ts is not what core/logic/main.blood answers to. Run `node scripts/core.mjs`");
  if (what === "check" || what === "test") process.exitCode = blood([what], { stdio: "inherit" }).status ?? 1;
  else await core();
}
