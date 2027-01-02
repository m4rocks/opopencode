import { type Computer, plugin, type Store } from "./computers.ts";

type Json = any;
export interface Scheme { scheme: string; time: number }
/** What a computer uses beyond the scheme. No plugin can set these, so the others are only told. */
export interface Look { theme?: string; font?: string; code?: string }
/** How the last look at a linked computer went. */
export interface Peer extends Look { name: string; problem?: string }

const SCHEMES = ["light", "dark", "system"];
const valid = (value: Json): value is Scheme => !!value && [...SCHEMES, "off"].includes(value.scheme) && Number.isSafeInteger(value.time) && value.time >= 0 && value.time < Number.MAX_SAFE_INTEGER;
const newer = (a: Scheme, than: Scheme) => a.time > than.time || (a.time === than.time && a.scheme > than.scheme);
/** A change's number: the clock, but always past what it replaces, so a slow clock can't lose the change. */
const after = (time: number) => Math.max(Date.now(), time + 1);
const look = (value: Json): Look => Object.fromEntries(["theme", "font", "code"].flatMap((name) => (typeof value?.[name] === "string" ? [[name, value[name].slice(0, 100)]] : [])));

// One writer across folders.
const queue: { last: Promise<unknown> } = ((globalThis as Json).__opopencode_scheme ??= { last: Promise.resolve() });
export function publishScheme(store: Store, next: Scheme): Promise<Scheme> {
  const write = queue.last.catch(() => {}).then(async () => {
    if (!valid(next)) throw new Error("Invalid scheme");
    const old: Scheme | undefined = await store.get("appearance");
    if (old && !newer(next, old)) return old;
    await store.set("appearance", { scheme: next.scheme, time: next.time });
    return next;
  });
  queue.last = write;
  return write;
}

/** What another computer reads from this one. */
export async function ownScheme(store: Store): Promise<(Scheme & { look: Look }) | null> {
  const saved = await store.get("appearance");
  return saved ? { ...saved, look: look(await store.get("appearance.look")) } : null;
}

type Ask = (computer: Computer, method: string, input?: Json) => Promise<Json>;
// Short patience: this runs every few seconds, and one computer still loading mustn't hold up the rest.
const askPeer: Ask = (computer, method, input) => plugin(computer, method, input, 5_000, 2);

/**
 * One round for a window: takes its scheme, reads every linked computer's, keeps the newest and hands it to the ones
 * that are behind. Reading and handing over both happen, so a link that only works one way is enough.
 */
export async function syncScheme(store: Store, computers: Computer[], input: Json, ask: Ask = askPeer): Promise<Scheme & { peers: Peer[] }> {
  const mine: Scheme = { scheme: input.scheme, time: input.time };
  if (!valid(mine)) throw new Error("Invalid scheme");
  if (input.look) await store.set("appearance.look", look(input.look));
  let stored = await publishScheme(store, mine);
  // The user just chose this, or keeps this computer out: it goes past whatever was there.
  if (stored.scheme !== mine.scheme && (input.edited === true || mine.scheme === "off")) stored = await publishScheme(store, { scheme: mine.scheme, time: after(stored.time) });
  if (stored.scheme === "off") return { ...stored, peers: [] };
  const found = await Promise.all(computers.map(async (computer) => {
    try {
      const value = await ask(computer, "scheme.get", {});
      return { computer, value: valid(value) ? value : null, peer: { name: computer.name, ...look((value as Json)?.look) } as Peer };
    } catch (error) {
      return { computer, value: undefined, peer: { name: computer.name, problem: error instanceof Error ? error.message : String(error) } as Peer };
    }
  }));
  let best = stored;
  for (const { value } of found) if (value && value.scheme !== "off" && newer(value, best)) best = { scheme: value.scheme, time: value.time };
  // Publishing may find a change the user made while the others were asked; that one is then the newest.
  if (best !== stored) best = await publishScheme(store, best);
  await Promise.all(found.map(async ({ computer, value, peer }) => {
    // Unreachable, or kept out of it by its user. One that was never asked anything has nothing yet.
    if (value === undefined || value?.scheme === "off" || best.scheme === "off" || (value && !newer(best, value))) return;
    await ask(computer, "scheme.set", { scheme: best.scheme, time: best.time }).catch((error) => { peer.problem = error instanceof Error ? error.message : String(error); });
  }));
  return { scheme: best.scheme, time: best.time, peers: found.map((each) => each.peer) };
}
