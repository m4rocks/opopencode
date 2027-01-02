// Builds core/ into dist/core.wasm. Used by build.mjs, and by itself as `node scripts/core.mjs`.
// `check` after that checks it and `test` runs the tests written in Blood.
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

/** A JSON Schema as a TypeScript type. What the core may leave out of its input is optional there; in an answer it is null. */
function type(schema, given) {
  const one = (each) => type(each, given);
  if (schema.anyOf) return schema.anyOf.map(one).join(" | ");
  if (schema.enum) return schema.enum.map((each) => JSON.stringify(each)).join(" | ");
  if (schema.type === "array") return schema.items.anyOf || schema.items.enum ? `(${one(schema.items)})[]` : `${one(schema.items)}[]`;
  if (schema.type === "object" && schema.properties === undefined) return `Record<string, ${one(schema.additionalProperties)}>`;
  if (schema.type === "object") return `{ ${Object.entries(schema.properties).map(([name, each]) => `${name}${(schema.required ?? []).includes(name) ? "" : "?"}: ${one(each)}`).join("; ")} }`;
  if (Array.isArray(schema.type)) return schema.type.map((each) => one({ ...schema, type: each })).join(" | ");
  return { string: "string", integer: "number", number: "number", boolean: "boolean", null: "null" }[schema.type] ?? "any";
}

/** Writes what each rule takes and answers as types, from the built core itself. */
async function types() {
  const { told } = await import("../src/core.ts");
  const file = join(root, "src", "core-types.ts");
  const names = [...(await readFile(join(root, "core", "logic", "main.blood"), "utf8")).matchAll(/^ +"([\w.]+)" =>/gm)].map((match) => match[1]);
  const lines = names.map((name) => { const { in: input, out } = JSON.parse(told(name, null, true)); return `  "${name}": { in: ${type(input, true)}; out: ${type(out, false)} };`; });
  const text = `// Written by scripts/core.mjs from the functions named in core/logic/main.blood.\nexport interface Core {\n${lines.join("\n")}\n}\n`;
  if (text !== (await readFile(file, "utf8").catch(() => ""))) await writeFile(file, text);
}

export async function core() {
  const out = join(root, "dist", "core.wasm");
  await mkdir(dirname(out), { recursive: true });
  const ran = blood(["build", "op.wasm.root", "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "-o", out]);
  if (ran.status !== 0) throw new Error(`Blood could not build core/:\n${ran.stdout}${ran.stderr}`);
  await types();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [what] = process.argv.slice(2);
  if (what === "check" || what === "test") process.exitCode = blood([what], { stdio: "inherit" }).status ?? 1;
  else await core();
}
