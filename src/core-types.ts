// Written by scripts/core.mjs from the functions named in core/logic/main.blood.
export interface Core {
  "risk": { in: string; out: string | null };
  "permissions.decide": { in: { request: { effect: "allow" | "ask" | "deny"; action: string; resources: string[]; caller: string; plan: boolean; askFirst: boolean; cd: boolean; automation: boolean }; hold: { auto?: boolean | null; lock: boolean }; disk?: { problem?: string | null; places: { path: string; inside: boolean; worktree: boolean; project: boolean; refused?: string | null }[]; plain: boolean; same: boolean } | null }; out: { effect: "allow" | "ask" | "deny"; message?: string | null; must: boolean; release: boolean } };
  "names.safe": { in: string; out: boolean };
  "names.path": { in: string; out: boolean };
  "names.skill": { in: string; out: boolean };
  "names.private": { in: string; out: boolean };
  "names.record": { in: string; out: boolean };
  "names.key": { in: string; out: boolean };
  "jsonc.clean": { in: string; out: string };
  "jsonc.edit": { in: { text: string; key: string; gone: boolean; value: any }; out: string };
  "secrets.leaks": { in: string; out: boolean };
  "secrets.share": { in: { key: string; value: any }; out: { hidden: boolean; value: any; held: { path: string[]; whole: boolean; value: any; at?: number | null }[]; left: { path: string[]; whole: boolean }[]; hollow: boolean } };
  "secrets.merge": { in: { older: any; recent: any; plugins: boolean }; out: any };
  "secrets.lacks": { in: { config: any; left: { path: string[]; whole: boolean }[] }; out: string[] };
  "secrets.takeIn": { in: { files: { text: string; values: any }[]; key: string; gone: boolean; value: any; left: { path: string[]; whole: boolean }[] }; out: { texts: string[]; shared: { hidden: boolean; value: any; held: { path: string[]; whole: boolean; value: any; at?: number | null }[]; left: { path: string[]; whole: boolean }[]; hollow: boolean } } };
  "sync.newer": { in: { item: { hash: string; size: number; time: number; origin: string; deleted: boolean; seen?: string | null; left?: { path: string[]; whole: boolean }[] | null }; than?: { hash: string; size: number; time: number; origin: string; deleted: boolean; seen?: string | null; left?: { path: string[]; whole: boolean }[] | null } | null }; out: boolean };
  "sync.after": { in: { before: number; time: number; now: number }; out: number };
  "sync.checked": { in: any; out: { id: string; met: string[]; items: Record<string, { hash: string; size: number; time: number; origin: string; deleted: boolean; seen?: string | null; left?: { path: string[]; whole: boolean }[] | null }>; skipped: { key: string; why: string }[] } };
  "sync.wanted": { in: { mine: { id: string; met: string[]; items: Record<string, { hash: string; size: number; time: number; origin: string; deleted: boolean; seen?: string | null; left?: { path: string[]; whole: boolean }[] | null }>; skipped: { key: string; why: string }[] }; theirs: { id: string; met: string[]; items: Record<string, { hash: string; size: number; time: number; origin: string; deleted: boolean; seen?: string | null; left?: { path: string[]; whole: boolean }[] | null }>; skipped: { key: string; why: string }[] } }; out: string[][] };
  "sync.handover": { in: { mine: { id: string; met: string[]; items: Record<string, { hash: string; size: number; time: number; origin: string; deleted: boolean; seen?: string | null; left?: { path: string[]; whole: boolean }[] | null }>; skipped: { key: string; why: string }[] }; theirs: { id: string; met: string[]; items: Record<string, { hash: string; size: number; time: number; origin: string; deleted: boolean; seen?: string | null; left?: { path: string[]; whole: boolean }[] | null }>; skipped: { key: string; why: string }[] } }; out: { keys: string[]; full: boolean }[] };
  "sync.record": { in: { id: string; items: Record<string, { hash: string; size: number; time: number; origin: string; deleted: boolean; seen?: string | null; left?: { path: string[]; whole: boolean }[] | null }>; pending: string[]; found: Record<string, { hash: string; mtime: number; size: number }>; outOfReach: string[]; skipped: string[]; unreadConfig: boolean; gone: boolean; now: number }; out: { items: Record<string, { hash: string; size: number; time: number; origin: string; deleted: boolean; seen?: string | null; left?: { path: string[]; whole: boolean }[] | null }>; pending: string[] } };
  "move.inside": { in: string; out: boolean };
  "move.refused": { in: { path: string; mode: string }[]; out: string | null };
  "move.arrived": { in: { here: { id: string; messages: string[] }[]; there: { id: string; messages: string[] }[]; renamed: boolean }; out: boolean };
}
