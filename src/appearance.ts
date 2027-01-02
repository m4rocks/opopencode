import { type Computer, plugin, type Store } from "./computers.ts";
import { flow } from "./core.ts";

type Json = any;
export interface Scheme { scheme: string; time: number }
/** What a computer uses beyond the scheme. No plugin can set these, so the others are only told. */
export interface Look { theme?: string; font?: string; code?: string }
/** How the last look at a linked computer went. */
export interface Peer extends Look { name: string; problem?: string }

const kept = (store: Store) => ({ "store.get": (key: string) => store.get(key), "store.set": (key: string, value: Json) => store.set(key, value) });

// One writer across folders.
const queue: { last: Promise<unknown> } = ((globalThis as Json).__opopencode_scheme ??= { last: Promise.resolve() });
export function publishScheme(store: Store, next: Scheme): Promise<Scheme> {
  const write = queue.last.catch(() => {}).then(() => flow("scheme.publish", [next ?? null], kept(store)));
  queue.last = write;
  return write;
}

/** What another computer reads from this one. */
export const ownScheme = (store: Store): Promise<(Scheme & { look: Look }) | null> => flow("scheme.own", [], kept(store));

type Ask = (computer: Computer, method: string, input?: Json) => Promise<Json>;
// Short patience: this runs every few seconds, and one computer still loading mustn't hold up the rest.
const askPeer: Ask = (computer, method, input) => plugin(computer, method, input, 5_000, 2);

/**
 * One round for a window: takes its scheme, reads every linked computer's, keeps the newest and hands it to the ones
 * that are behind. Reading and handing over both happen, so a link that only works one way is enough.
 */
export const syncScheme = (store: Store, computers: Computer[], input: Json, ask: Ask = askPeer): Promise<Scheme & { peers: Peer[] }> =>
  flow("scheme.sync", [computers, input], { ...kept(store), ask, "scheme.publish": (next: Scheme) => publishScheme(store, next) });
