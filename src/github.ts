import { blood, flow, type Of } from "./core.ts";
import { type Ran, run } from "./run.ts";

type Json = any;
export type Kind = "pr" | "issue";
export type State = "open" | "closed" | "merged" | "all";
export type Method = "merge" | "squash" | "rebase";
export type Side = "LEFT" | "RIGHT";
export type Act =
  | { do: "merge"; method: Method; head: string }
  /** No method turns it off. */
  | { do: "auto"; method: Method | null; head: string }
  | { do: "close"; notPlanned?: boolean }
  | { do: "reopen" }
  | { do: "review"; verdict: "approve" | "changes"; body: string; head: string }
  | { do: "rerun"; head: string }
  | { do: "edit"; title?: string; body?: string }
  | { do: "labels"; names: string[] }
  | { do: "assignees"; logins: string[] }
  | { do: "reviewers"; add: string[]; remove: string[] }
  | { do: "draft"; on: boolean; id: string }
  | { do: "updateBranch"; head: string }
  | { do: "reply"; thread: string; body: string }
  | { do: "resolve"; thread: string; on: boolean }
  | { do: "line"; path: string; line: number; side?: Side; startLine?: number; startSide?: Side; body: string; head: string }
  | { do: "create"; title: string; body: string; head?: string; base?: string; draft?: boolean; labels?: string[]; assignees?: string[] };
type Runner = (args: string[], options: { cwd: string; input?: string; timeout: number; env: NodeJS.ProcessEnv }) => Promise<Ran>;

/** The GitHub calls of one folder. `runner` is `gh` itself but in tests. */
export function github(cwd: string, runner: Runner = (args, options) => run("gh", args, options)) {
  const env = { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1", GH_NO_UPDATE_NOTIFIER: "1" };
  const hands = { gh: (args: string[], input: string | null, writes: boolean) => runner(args, { cwd, env, input: input ?? undefined, timeout: writes ? 120_000 : 30_000 }) };
  const ask = (name: Of<"github">, ...args: Json[]) => flow(`github.${name}`, args, hands);
  return {
    list: (kind: Kind, search = "", state: State = "open", limit = 40): Promise<Json[]> => ask("list", kind, search, state, limit),
    item: (kind: Kind, number: number): Promise<Json> => ask("item", kind, number),
    /** The labels, people and branches this repository offers, and what the viewer may do with them. */
    choices: (kind: Kind): Promise<Json> => ask("choices", kind),
    /** The changes as one patch, cut between files when it is too long to show. */
    diff: (number: number): Promise<{ text: string; cut: boolean }> => ask("diff", number),
    comment: (kind: Kind, number: number, body: string): Promise<void> => ask("comment", kind, number, body).then(() => {}),
    /** Changes an issue or pull request. What it says back is for the user; empty when there is nothing to add. */
    act: (kind: Kind, number: number, act: Act): Promise<string> => ask("act", kind, number, act),
  };
}

/** The repository gh picked for this folder, read from an item's own address. */
export const repoOf = (url: string): { host: string; owner: string; name: string } => blood("github.repo", [url]);

export const list = (cwd: string, kind: Kind, search: string, state?: State, limit?: number) => github(cwd).list(kind, search, state, limit);
export const item = (cwd: string, kind: Kind, number: number) => github(cwd).item(kind, number);
export const choices = (cwd: string, kind: Kind) => github(cwd).choices(kind);
export const diff = (cwd: string, number: number) => github(cwd).diff(number);
export const comment = (cwd: string, kind: Kind, number: number, body: string) => github(cwd).comment(kind, number, body);
export const act = (cwd: string, kind: Kind, number: number, what: Act) => github(cwd).act(kind, number, what);
