// "Continue on another model": where a chat goes on when its model's plan is used up.
import { limitsOf, resetOf } from "./limits.ts";

type Json = any;

/** The model to go on with, or null when there is none: not chosen, gone, the same one, or out itself. */
export function backupFor(wanted: string | null, current: Json, models: Json[], limits = limitsOf): Json {
  if (wanted === null) return null;
  const at = models.find((model) => `${model.providerID}/${model.id}` === wanted);
  if (at === undefined || (at.providerID === current.providerID && at.id === current.id)) return null;
  if (resetOf(limits(at.providerID), Date.now(), at.id) !== null) return null;
  return { providerID: at.providerID, id: at.id };
}
