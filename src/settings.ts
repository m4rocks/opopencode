type Json = any;

export interface Store {
  get(key: string): Promise<Json>;
  set(key: string, value: Json): Promise<void>;
}

export type OnLimit = "wait" | "stop";
export interface PluginSettings {
  autoHideMissing: boolean;
  onLimit: OnLimit;
  limitNudge: boolean;
  cacheNotice: boolean;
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
    const saved: Json = (await this.store.get(KEY)) ?? {};
    const fallback: OnLimit = this.options.onLimit === "stop" ? "stop" : "wait";
    return {
      autoHideMissing: saved.autoHideMissing !== false,
      onLimit: saved.onLimit === "wait" || saved.onLimit === "stop" ? saved.onLimit : fallback,
      limitNudge: saved.limitNudge !== false,
      cacheNotice: saved.cacheNotice !== false,
    };
  }

  set(patch: Json): Promise<PluginSettings> {
    if (patch === null || typeof patch !== "object" || Array.isArray(patch)) throw new Error("Settings have to be an object");
    if ("autoHideMissing" in patch && typeof patch.autoHideMissing !== "boolean") throw new Error("autoHideMissing has to be true or false");
    if ("onLimit" in patch && patch.onLimit !== "wait" && patch.onLimit !== "stop") throw new Error("onLimit has to be wait or stop");
    if ("limitNudge" in patch && typeof patch.limitNudge !== "boolean") throw new Error("limitNudge has to be true or false");
    if ("cacheNotice" in patch && typeof patch.cacheNotice !== "boolean") throw new Error("cacheNotice has to be true or false");
    return alone(async () => {
      const saved: Json = (await this.store.get(KEY)) ?? {};
      const next: Json = { ...saved };
      if ("autoHideMissing" in patch) next.autoHideMissing = patch.autoHideMissing;
      if ("onLimit" in patch) next.onLimit = patch.onLimit;
      if ("limitNudge" in patch) next.limitNudge = patch.limitNudge;
      if ("cacheNotice" in patch) next.cacheNotice = patch.cacheNotice;
      await this.store.set(KEY, next);
      return this.read();
    });
  }
}
