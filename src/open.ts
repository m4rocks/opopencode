import type { Store } from "./computers.ts";

type Json = any;
const KEY = "sessions.open";
const MOST = 200;
/** How many closes are remembered, for windows that slept through them. */
const REMEMBERED = 500;

interface State { rev: number; ids: string[]; closed: string[] }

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
   * in the answer's `closed`. `opened` are those the user opened just now, which wins over an earlier close. Archived
   * sessions and subagents' stay off the list.
   */
  add(ids: string[], opened: string[] = []): Promise<{ rev: number; ids: string[]; closed: string[] }> {
    const real = (list: string[]) => list.filter((id) => typeof id === "string" && id.startsWith("ses_"));
    return this.update(async (saved) => {
      const closed = saved.closed.filter((id) => !opened.includes(id));
      const all = [...new Set([...saved.ids, ...real(opened), ...real(ids).filter((id) => !closed.includes(id))])];
      const shown = await Promise.all(all.map(async (id) => {
        // One that can't be read right now keeps its place, since leaving the list closes its tabs.
        const found = await this.get(id).catch(() => null);
        const session = found?.data ?? found;
        return session === null ? saved.ids.includes(id) : session.time?.archived === undefined && session.parentID === undefined;
      }));
      // With the list full a new one stays off it: dropping an old one would close its tabs.
      return { ids: all.filter((_, index) => shown[index]).slice(0, MOST), closed };
    }).then((state) => ({ rev: state.rev, ids: state.ids, closed: ids.filter((id) => state.closed.includes(id)) }));
  }

  remove(id: string): Promise<{ rev: number; ids: string[] }> {
    return this.update(async (saved) => ({
      ids: saved.ids.filter((each) => each !== id),
      closed: saved.closed.includes(id) ? saved.closed : [...saved.closed, id].slice(-REMEMBERED),
    })).then(({ rev, ids }) => ({ rev, ids }));
  }

  // One at a time, however many project folders have the plugin open.
  private update(work: (saved: State) => Promise<Omit<State, "rev">>): Promise<State> {
    const next = lock.last.catch(() => {}).then(async () => {
      const found = await this.store.get(KEY);
      // Earlier versions saved the ids alone.
      const saved: State = Array.isArray(found) ? { rev: 0, ids: found, closed: [] } : (found ?? { rev: 0, ids: [], closed: [] });
      const now = await work(saved);
      const listed = now.ids.join() !== saved.ids.join();
      if (!listed && now.closed.join() === saved.closed.join()) return saved;
      // The clock keeps revisions growing even if the saved one is ever lost.
      const state = { rev: Math.max(saved.rev + 1, Date.now()), ids: now.ids, closed: now.closed };
      await this.store.set(KEY, state);
      if (listed) this.changed({ rev: state.rev, ids: state.ids });
      return state;
    });
    lock.last = next;
    return next;
  }
}

/** Editors and other apps run an OpenCode of their own on the same data, and their sessions are no business of the windows. */
export const servesWindows = (args = process.argv): boolean => args.includes("serve") && !args.includes("--stdio");

const lock: { last: Promise<unknown> } = ((globalThis as Json).__opopencode_open ??= { last: Promise.resolve() });
