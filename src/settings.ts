import { COMPACT_K } from "./compact.ts";

type Json = any;

export interface Store {
  get(key: string): Promise<Json>;
  set(key: string, value: Json): Promise<void>;
}

const ON_LIMIT = ["wait", "switch", "stop"] as const;
export type OnLimit = (typeof ON_LIMIT)[number];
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
const compactable = (value: unknown) => value === null || (Number.isInteger(value) && (value as number) >= COMPACT_K.least && (value as number) <= COMPACT_K.most);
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
      onLimit: ON_LIMIT.includes(saved.onLimit) ? saved.onLimit : fallback,
      backup: typeof saved.backup === "string" ? saved.backup : null,
      showLeft: saved.showLeft === true,
      limitNudge: saved.limitNudge !== false,
      cacheNotice: saved.cacheNotice !== false,
      compactAt: saved.compactAt !== undefined && compactable(saved.compactAt) ? saved.compactAt : COMPACT_K.usual,
      noCredits: saved.noCredits === true,
      checkDone: saved.checkDone === true,
    };
  }

  set(patch: Json): Promise<PluginSettings> {
    if (patch === null || typeof patch !== "object" || Array.isArray(patch)) throw new Error("Settings have to be an object");
    if ("autoHideMissing" in patch && typeof patch.autoHideMissing !== "boolean") throw new Error("autoHideMissing has to be true or false");
    if ("onLimit" in patch && !ON_LIMIT.includes(patch.onLimit)) throw new Error("onLimit has to be wait, switch or stop");
    if ("backup" in patch && patch.backup !== null && !(typeof patch.backup === "string" && /^[^/\s]+\/\S+$/.test(patch.backup))) throw new Error("backup has to be provider/model, or null");
    if ("showLeft" in patch && typeof patch.showLeft !== "boolean") throw new Error("showLeft has to be true or false");
    if ("limitNudge" in patch && typeof patch.limitNudge !== "boolean") throw new Error("limitNudge has to be true or false");
    if ("cacheNotice" in patch && typeof patch.cacheNotice !== "boolean") throw new Error("cacheNotice has to be true or false");
    if ("noCredits" in patch && typeof patch.noCredits !== "boolean") throw new Error("noCredits has to be true or false");
    if ("checkDone" in patch && typeof patch.checkDone !== "boolean") throw new Error("checkDone has to be true or false");
    if ("compactAt" in patch && !compactable(patch.compactAt)) throw new Error(`The Auto-compact limit has to be a whole number from ${COMPACT_K.least} to ${COMPACT_K.most}, in thousands of tokens`);
    return alone(async () => {
      const saved: Json = (await this.store.get(KEY)) ?? {};
      const next: Json = { ...saved };
      if ("autoHideMissing" in patch) next.autoHideMissing = patch.autoHideMissing;
      if ("onLimit" in patch) next.onLimit = patch.onLimit;
      if ("backup" in patch) next.backup = patch.backup;
      if ("showLeft" in patch) next.showLeft = patch.showLeft;
      if ("limitNudge" in patch) next.limitNudge = patch.limitNudge;
      if ("cacheNotice" in patch) next.cacheNotice = patch.cacheNotice;
      if ("noCredits" in patch) next.noCredits = patch.noCredits;
      if ("checkDone" in patch) next.checkDone = patch.checkDone;
      if ("compactAt" in patch) next.compactAt = patch.compactAt;
      await this.store.set(KEY, next);
      return this.read();
    });
  }
}
