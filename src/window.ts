// Keeps a copy of the window half in the desktop app's own plugin folder, `<data>/plugins/<id>`, which OpenCode loads at
// every launch. Without it the app takes the half from the server of the session on screen: in a linked computer's
// session that is the other computer's, which the app keeps from reaching anything here.
import { lstat, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ID = "opopencode";
const exists = (path: string) => stat(path).then(() => true, () => false);

async function filesOf(folder: string): Promise<Map<string, Buffer>> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => []);
  return new Map(await Promise.all(entries.filter((each) => each.isFile()).map(async (each): Promise<[string, Buffer]> => {
    const path = join(each.parentPath, each.name);
    return [path.slice(folder.length + 1).replaceAll("\\", "/"), await readFile(path)];
  })));
}

/**
 * `dir` is the plugin's data folder in the app's, as the window knows it. "new" and "changed" wait for the app's next
 * launch, where it asks the user about them. Null where there is no such app folder on this computer.
 */
export async function installWindow(dir: string, from = fileURLToPath(new URL("../gui", import.meta.url))): Promise<"new" | "changed" | "same" | null> {
  if (basename(dir) !== ID || basename(dirname(dir)) !== "plugin-data") return null;
  const data = dirname(dirname(dir));
  if (!(await exists(join(data, "opencode.sqlite")))) return null;
  const to = join(data, "plugins", ID);
  const before = await lstat(to).catch(() => null);
  // Someone who works on the plugin links its folder there.
  if (before?.isSymbolicLink()) return "same";
  const [wanted, there] = [await filesOf(from), await filesOf(to)];
  if (!wanted.has("plugin.toml")) return null;
  const changed = [...wanted].filter(([name, bytes]) => !there.get(name)?.equals(bytes));
  const extra = [...there.keys()].filter((name) => !wanted.has(name));
  if (changed.length + extra.length === 0) return "same";
  // The manifest is last, so that a copy cut short isn't taken for a plugin.
  for (const [name, bytes] of changed.sort(([a], [b]) => Number(a === "plugin.toml") - Number(b === "plugin.toml"))) {
    await mkdir(dirname(join(to, name)), { recursive: true });
    await writeFile(join(to, name), bytes);
  }
  for (const name of extra) await rm(join(to, name), { force: true });
  return before === null ? "new" : "changed";
}
