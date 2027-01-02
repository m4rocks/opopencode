// What several parts need: one queue per thing that is written, and a file that is replaced whole.
import { randomUUID } from "node:crypto";
import { chmod, constants, copyFile, link, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

type Json = any;

export const said = (error: unknown): string => (error instanceof Error ? error.message : String(error));
export const plain = (value: unknown): value is Record<string, Json> => typeof value === "object" && value !== null && !Array.isArray(value);
export const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
export const ifMissing = <A>(value: A) => (error: unknown): A => { if (missing(error)) return value; throw error; };

/** Runs what it is given one at a time, in order. `last` is what is waited for, and `keep` holds it for the next. */
export const inLine = (last: () => Promise<unknown> | undefined, keep: (next: Promise<void>) => void) => <T>(work: () => Promise<T>): Promise<T> => {
  const next = (last() ?? Promise.resolve()).catch(() => {}).then(work);
  // Without its result, which would be held until the next one.
  keep(next.then(() => {}, () => {}));
  return next;
};
/**
 * One line per `name`, in however many project folders, as OpenCode loads the plugin once for each and all of them write
 * the same things. 0.1.3 kept its lines at these places too. An update replaces the plugin while the old one may still
 * be writing, so they stay where they are.
 */
export const queue = (name: string, key = "last") => {
  const line: Record<string, Promise<unknown>> = ((globalThis as Json)[`__opopencode_${name}`] ??= {});
  line[key] ??= Promise.resolve();
  return inLine(() => line[key], (next) => { line[key] = next; });
};

/** Writes a file whole or not at all. `fresh`: only where there is none, failing with EEXIST otherwise. */
export async function writeAtomic(path: string, content: string | Buffer, { mode = 0o644, fresh = false }: { mode?: number; fresh?: boolean } = {}): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.opopencode-${randomUUID()}.tmp`);
  try {
    const old = fresh ? undefined : (await stat(path).catch(ifMissing(null)))?.mode;
    await writeFile(temporary, content, { mode });
    if (old !== undefined) await chmod(temporary, old);
    // A link is made only where nothing is. Some drives have none.
    if (fresh) return await link(temporary, path).catch((error) => { if (error.code === "EEXIST") throw error; return copyFile(temporary, path, constants.COPYFILE_EXCL); });
    for (let tries = 0; ; tries++) {
      // Windows refuses while another program holds the file open for a moment.
      try { return await rename(temporary, path); } catch (error) {
        if (tries === 10 || !["EPERM", "EBUSY", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  } finally { await rm(temporary, { force: true }).catch(() => {}); }
}
