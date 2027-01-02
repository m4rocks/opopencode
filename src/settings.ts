import { COMPACT_K } from "./compact.ts";
import { queue } from "./shared.ts";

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
const alone = queue("settings");
const SWITCH = [(value: unknown) => typeof value === "boolean", "true or false"] as const;
/** What each setting may be. */
const RULES: Record<keyof PluginSettings, readonly [(value: any) => boolean, string]> = {
  autoHideMissing: SWITCH, showLeft: SWITCH, limitNudge: SWITCH, cacheNotice: SWITCH, noCredits: SWITCH, checkDone: SWITCH,
  onLimit: [(value) => ON_LIMIT.includes(value), "wait, switch or stop"],
  backup: [(value) => value === null || (typeof value === "string" && /^[^/\s]+\/\S+$/.test(value)), "provider/model, or null"],
  compactAt: [compactable, `a whole number from ${COMPACT_K.least} to ${COMPACT_K.most}, in thousands of tokens`],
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
    // What this version doesn't know is left out.
    const known = Object.entries(patch).filter(([name]) => Object.hasOwn(RULES, name));
    for (const [name, value] of known) { const [fits, wanted] = RULES[name as keyof PluginSettings]; if (!fits(value)) throw new Error(`${name === "compactAt" ? "The Auto-compact limit" : name} has to be ${wanted}`); }
    return alone(async () => {
      await this.store.set(KEY, { ...(await this.store.get(KEY)), ...Object.fromEntries(known) });
      return this.read();
    });
  }
}
