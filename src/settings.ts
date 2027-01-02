import { blood } from "./core.ts";

type Json = any;

export interface Store {
  get(key: string): Promise<Json>;
  set(key: string, value: Json): Promise<void>;
}

export type OnLimit = "wait" | "switch" | "stop";
export interface PluginSettings {
  autoHideMissing: boolean;
  onLimit: OnLimit;
  /** Where "switch" goes on, as provider/model. Until one is chosen it waits. */
  backup: string | null;
  /** Shows what is left of each limit, not what is used. */
  showLeft: boolean;
  limitNudge: boolean;
  cacheNotice: boolean;
  /** Thousands of tokens at which a conversation is compacted, or null to leave it to OpenCode. */
  compactAt: number | null;
  /** Tells agents to leave themselves out of commits and pull requests. */
  noCredits: boolean;
  /** Asks an agent that changed code without checking it to do so before it finishes. */
  checkDone: boolean;
}

const KEY = "settings";
const lock: { last: Promise<unknown> } = ((globalThis as Json).__opopencode_settings ??= { last: Promise.resolve() });
const alone = <T>(work: () => Promise<T>): Promise<T> => {
  const next = lock.last.catch(() => {}).then(work);
  lock.last = next;
  return next;
};

/** The options of this plugin: defaults from opencode.json, overridden by the OPopencode settings page. */
export class Settings {
  private readonly store: Store;
  private readonly options: Json;

  constructor(store: Store, options: Json = {}) {
    this.store = store;
    this.options = options ?? {};
  }

  async read(): Promise<PluginSettings> {
    return blood("settings.read", [(await this.store.get(KEY)) ?? null, this.options]);
  }

  /** Throws at once at what can't be a setting. */
  set(patch: Json): Promise<PluginSettings> {
    // JSON drops what is undefined, and nothing said isn't the same as a key without a value.
    blood("settings.valid", [patch && typeof patch === "object" && !Array.isArray(patch) ? Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, value === undefined ? "" : value])) : patch ?? null]);
    return alone(async () => {
      await this.store.set(KEY, blood("settings.next", [(await this.store.get(KEY)) ?? null, patch]));
      return this.read();
    });
  }
}
