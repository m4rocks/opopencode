import type { Store } from "./computers.ts";
import { type CoreName, flow } from "./core.ts";

type Json = any;

/**
 * The sessions of this computer that are open as tabs in some window, here or on a linked computer. Every change gives
 * the list a higher `rev`, so a window can drop an answer older than one it has used.
 */
export class OpenSessions {
  private readonly store: Store;
  private readonly get: (id: string) => Promise<Json>;
  private readonly changed: (state: { rev: number; ids: string[] }) => void;
  constructor(store: Store, get: (id: string) => Promise<Json>, changed: (state: { rev: number; ids: string[] }) => void) { this.store = store; this.get = get; this.changed = changed; }

  /**
   * What a window reports. `ids` are the tabs it has, which may be stale, so one closed since stays closed and is named
   * in the answer's `closed`. `opened` are those the user opened just now, which wins over an earlier close.
   */
  add(ids: string[], opened: string[] = []): Promise<{ rev: number; ids: string[]; closed: string[] }> { return this.update("open.add", ids, opened); }

  remove(id: string): Promise<{ rev: number; ids: string[] }> { return this.update("open.remove", id); }

  // One at a time, however many project folders have the plugin open.
  private update(name: CoreName, ...args: Json[]): Promise<Json> {
    const next = lock.last.catch(() => {}).then(() => flow(name, args, {
      "store.get": (key) => this.store.get(key), "store.set": (key, value) => this.store.set(key, value),
      session: (id) => this.get(id), changed: (state) => { this.changed(state); },
    }));
    lock.last = next;
    return next;
  }
}

/** Editors and other apps run an OpenCode of their own on the same data, and their sessions are no business of the windows. */
export const servesWindows = (args = process.argv): boolean => args.includes("serve") && !args.includes("--stdio");

const lock: { last: Promise<unknown> } = ((globalThis as Json).__opopencode_open ??= { last: Promise.resolve() });
