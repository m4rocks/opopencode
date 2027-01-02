// "Continue on another model": where a chat goes on when its model's plan is used up.
import { blood } from "./core.ts";
import type { Limits } from "./limits.ts";

type Json = any;

/** The model to go on with, or null when there is none: not chosen, gone, one that just failed, or out itself. */
export function backupFor(wanted: string | null, failed: Json[], models: Json[], limitsOf: (providerID: string) => Limits | undefined): Json {
  if (wanted === null) return null;
  const ids = (each: Json) => ({ providerID: each?.providerID, id: each?.id });
  return blood("backup.for", [wanted, failed.map(ids), models.map(ids), limitsOf(wanted.slice(0, wanted.indexOf("/"))) ?? null]);
}
