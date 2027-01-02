// "Continue on another model": where a chat goes on when its model's plan is used up.
import { type Limits, windowsOf } from "./limits.ts";

type Json = any;

/** The model to go on with, or null when there is none: not chosen, gone, one that just failed, or out itself. */
export function backupFor(wanted: string | null, failed: Json[], models: Json[], limitsOf: (providerID: string) => Limits | undefined): Json {
  if (wanted === null) return null;
  const at = models.find((model) => `${model.providerID}/${model.id}` === wanted);
  if (at === undefined || failed.some((each) => each?.providerID === at.providerID && each.id === at.id)) return null;
  if (windowsOf(limitsOf(at.providerID), at.id).some((window) => window.used >= 100)) return null;
  return { providerID: at.providerID, id: at.id };
}
