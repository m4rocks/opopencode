// Writes what people install to a folder: the built files, without what only building needs.
// usage: node scripts/release.mjs <folder>
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const folder = process.argv[2];
if (!folder) throw new Error("Name a folder");
await mkdir(folder); // A folder with something in it already would leave old files in the release.
for (const name of ["dist", "gui", "README.md", "LICENSE"]) await cp(name, join(folder, name), { recursive: true, filter: (path) => !path.endsWith("tsconfig.json") });
const { scripts: _, devDependencies: __, overrides: ___, ...manifest } = JSON.parse(await readFile("package.json", "utf8"));
await writeFile(join(folder, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
