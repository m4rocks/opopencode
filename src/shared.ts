// What several parts need: one queue per thing that is written, and a file that is replaced whole.
import { randomUUID } from "node:crypto";
import { chmod, constants, copyFile, link, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

type Json = any;

export const said = (error: unknown): string => (error instanceof Error ? error.message : String(error));
export const plain = (value: unknown): value is Record<string, Json> => typeof value === "object" && value !== null && !Array.isArray(value);
export const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
export const ifMissing = <A>(value: A) => (error: unknown): A => { if (missing(error)) return value; throw error; };

// OpenCode loads the plugin once per project folder, and all of them write the same things.
const queues: Map<string, Promise<unknown>> = ((globalThis as Json).__opopencode_queues ??= new Map());
/** Runs what it is given one at a time per `name`, in order, in however many project folders. */
export const queue = (name: string) => <T>(work: () => Promise<T>): Promise<T> => {
  const next = (queues.get(name) ?? Promise.resolve()).catch(() => {}).then(work);
  queues.set(name, next);
  return next;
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
