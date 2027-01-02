// Moves a session to a linked computer, with the files it changed.
//
// The files travel as git objects: a snapshot commit of the working tree and a bundle of what the other copy lacks. So
// binaries, deletions, exec bits, links, line endings and unpushed commits are git's own business, on both sides.
//
// At most one copy is ever open. The copy over there arrives archived, the original is archived here, and only then is
// the other one opened. The original is deleted last, once the other computer has shown that it holds every message.
// The files stay where they were.
import { createHash, randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, rmdir, stat, utimes, writeFile } from "node:fs/promises";
import { devNull, homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

import { KINDS } from "./acp.ts";
import { ask, type Computer, type Computers, ownName, plugin, type Store } from "./computers.ts";
import { core } from "./core.ts";
import type { Choice } from "./permissions.ts";
import { run } from "./run.ts";
import { queue, said } from "./shared.ts";
import { assert, object, text, type Tool } from "./tools.ts";

type Json = any;
/** What the agent reads at its next turn without anybody having written it, such as the result of a `!` command. */
interface News { text: string; description?: string; metadata?: Json }
/** One session as OpenCode exports it, and the news that waits in it. */
interface Copy { info: Json; messages: Json[]; news?: News[] }
interface Work { head: string; branch: string | null; snapshot: string; bundle: string }
/** Everything that travels. It is only ever sent to a linked computer, and never logged. */
interface Parcel { id: string; sessions: Copy[]; directory: string; prefix: string; work: Work | null; notes: string[]; choice?: Choice | null }
/** The ids of a session and its messages. */
interface Held { id: string; messages: string[] }
interface Trees { files: string; index: string }
export interface Place { directory: string; name: string; remote: string | null }
export interface Moved { computer: string; directory: string; sessionID: string; note: string }

/** A session sent from here. `finishing` from the moment the other copy may be open. */
interface Sent { id: string; computer: string; stage: "sending" | "finishing" | "done"; moved?: Moved; /** What was sent, to tell whether the original is still just that. */ mark?: string }
/** A session received here, and what has to be taken back when its move falls through. */
interface Received { sessionID?: string; directory?: string; work?: { root: string; folder: string; worktree: boolean; branch: string | null; head: string; snapshot: string; applied?: boolean; after: Trees | null; /** Another session that arrived works with these files too. */ shared?: boolean }; news?: (News & { sessionID: string; /** How many like it waited there before it was sent the first time. */ before?: number })[]; open?: boolean; /** What was imported, by session, to tell whether a copy is still just that. */ marks?: Record<string, string>; /** When it was archived, which tells it from another session by its id. */ archived?: number }

export interface Deps {
  computers: Pick<Computers, "named">;
  store: Store;
  /** OpenCode's own API on this computer. */
  own(method: string, path: string, body?: Json): Promise<Json>;
  /** A session's permission switches, which go along. `choose` throws where the project lock can't be had. */
  choice?: (sessionID: string) => Promise<Choice>;
  choose?: (sessionID: string, choice: Choice) => Promise<unknown>;
  /** Told of a session that arrived, for the windows to open. */
  opened?: (sessionID: string) => void;
  /** Where new worktrees go. */
  worktrees?: string;
  /** How long to wait for a model that isn't there yet: Antigravity's appear once its CLI has answered. */
  patience?: number;
}

/** OpenCode's server takes any size, so these only keep a slow link and memory sane. */
const MOST = 100 * 1024 * 1024;
const SLOW = 10 * 60_000;
const SENT = "moves.sent";
const RECEIVED = "moves.received";

export class Moves {
  private readonly deps: Deps;
  constructor(deps: Deps) { this.deps = deps; }

  /** Moves a session from this computer to a linked one. */
  async send(sessionID: string, computerName: string, directory?: string, prompt?: string): Promise<Moved> {
    if (moving.has(sessionID)) throw new Error("That session is already being moved");
    moving.add(sessionID);
    try {
      const moved = await this.move(sessionID, await this.deps.computers.named(computerName), directory);
      // Left in the archive when it can't be shown, or can't be deleted: too much is better than too little.
      await this.clear(sessionID, moved).catch(() => {});
      if (!prompt) return moved;
      const problem = await ask(await this.deps.computers.named(moved.computer), "POST", `/api/session/${moved.sessionID}/prompt`, { text: prompt }).then(() => "", (error) => `The follow-up message didn't get there: ${said(error)}`);
      return { ...moved, note: [moved.note, problem].filter(Boolean).join(" ") };
    } finally { moving.delete(sessionID); }
  }

  private async move(sessionID: string, computer: Computer, directory?: string): Promise<Moved> {
    const earlier = await this.settle(sessionID, computer);
    if (earlier !== null) return earlier;
    const sessions = await this.ready(sessionID);
    const source = await sourceOf(sessions[0]!.info.location.directory);
    const { target, known } = await this.place(computer, source, directory);
    const id = randomUUID();
    const packed = source.git === null ? null : await pack(source.git, known, id);
    const choice = (await this.deps.choice?.(sessionID)) ?? null;
    const mark = markOf(sessions, choice);
    const parcel: Parcel = {
      choice,
      id, sessions, directory: target, prefix: source.git?.prefix ?? "", work: packed?.work ?? null,
      notes: packed?.notes ?? ["Only the conversation moved: this folder isn't a git project with a commit, so its files stayed."],
    };
    if (JSON.stringify(sessions).length > MOST) throw new Error(`This conversation is over ${MOST / 1024 / 1024} MB, too big to move`);

    const sent: Sent = { id, computer: computer.name, stage: "sending", mark };
    await this.sent(sessionID, sent);
    /** Takes the copy over there back. One that can't be reached now is taken back by the next try; it is archived until then. */
    const cancel = async (error: unknown): Promise<never> => {
      const left = await far(computer, "move.discard", { id }, 60_000).catch(() => null);
      if (left !== null) await this.sent(sessionID, null).catch(() => {});
      throw left?.kept ? new Error(`${said(error)}. The copy on ${computer.name} changed meanwhile, so it was kept`) : error;
    };
    const { locked, ...arrived }: Omit<Moved, "computer"> & { locked?: boolean } = await far(computer, "move.receive", parcel, SLOW).catch(cancel);
    if (choice?.lock && !locked) await cancel(new Error(`OPopencode on ${computer.name} is too old to keep “Only write in this project” on. Update it there`));
    const moved: Moved = { computer: computer.name, ...arrived };
    await this.sent(sessionID, { ...sent, stage: "finishing", moved });
    await this.archive(sessionID, true).catch(async (error) => {
      // Only the answer may have been lost. When that can't be put right now, the next try does it.
      try { if ((await this.find(sessionID))?.time?.archived !== undefined) await this.archive(sessionID, false); } catch { throw error; }
      return cancel(error);
    });
    // Looked at again once it is closed here: what was said during the move is not in the other copy.
    if ((await this.markNow(sessionID).catch(() => null)) !== mark) {
      await this.archive(sessionID, false);
      return cancel(new Error("The session went on while it was being moved, so it stayed here. Try again once it is done"));
    }
    return (await this.open(sessionID, computer, { ...sent, stage: "finishing", moved })) ?? cancel(new Error(`${computer.name} no longer has the copy, so the session stayed here. Try again`));
  }

  private async markNow(sessionID: string) { return markOf(await this.ready(sessionID, true), (await this.deps.choice?.(sessionID)) ?? null); }

  /** Deletes the original of a session that moved, if all that goes with it is over there. */
  private async clear(sessionID: string, moved: Moved) {
    const sent = ((await this.deps.store.get(SENT)) ?? {})[sessionID] as Sent | undefined;
    if (sent?.stage !== "done" || sent.mark === undefined) return;
    const here = await this.family(sessionID);
    const there: Held[] = await far(await this.deps.computers.named(moved.computer), "move.holds", { sessionID: moved.sessionID }, 60_000);
    // Under a new id there, everything in it has a new one too.
    const named = (id: string) => (moved.sessionID === sessionID ? id : renewed(sent.id, id));
    const mine = here.map(({ info, messages }) => ({ id: named(info.id), messages: messages.map((each) => named(each.id)) }));
    if (!core("move.arrived", { here: mine, there })) return;
    // OpenCode deletes side threads along, and those don't move.
    for (const { info } of here) if ((await this.deps.own("GET", `/api/experimental/session/${info.id}/side`)).data.length > 0) return;
    // It is still just what was sent, and nobody took it out of the archive.
    if ((await this.markNow(sessionID)) !== sent.mark || (await this.find(sessionID))?.time?.archived === undefined) return;
    // OpenCode takes messages for an archived session too, and can't delete one only if it is unchanged. So nothing at
    // all comes between this look and the deletion.
    if (!same(await this.family(sessionID), here)) return;
    await this.deps.own("DELETE", `/api/session/${sessionID}`);
  }

  /** What is stored here of an open session and its subagents, for the computer it came from. */
  async holds({ sessionID }: { sessionID: string }): Promise<Held[]> {
    if ((await this.find(sessionID))?.time === undefined) return [];
    return (await this.family(sessionID)).map(({ info, messages }) => ({ id: info.id, messages: messages.map((each) => each.id) }));
  }

  /** Opens the copy over there. Null, with the session open here again, when it isn't there. */
  private async open(sessionID: string, computer: Computer, sent: Sent): Promise<Moved | null> {
    for (let tries = 1; ; tries++) {
      try {
        if ((await far(computer, "move.finish", { id: sent.id }, 30_000)).open === true) { await this.sent(sessionID, { ...sent, stage: "done" }); return sent.moved!; }
        await this.archive(sessionID, false);
        await this.sent(sessionID, null);
        return null;
      } catch (error) {
        // Opening it here again could leave two open copies, since the other one may have opened without telling.
        if (tries === 3) throw new Error(`Everything arrived on ${computer.name}, but it stopped answering before it opened the session. Move it again to finish. Until then it is in the archive here. (${said(error)})`);
        await new Promise((done) => setTimeout(done, 1000 * tries));
      }
    }
  }

  /** Brings an earlier move of this session that broke off to an end. Answers when that completes the move asked for. */
  private async settle(sessionID: string, computer: Computer): Promise<Moved | null> {
    const last = ((await this.deps.store.get(SENT)) ?? {})[sessionID] as Sent | undefined;
    if (last === undefined || last.stage === "done") return null;
    const before = await this.deps.computers.named(last.computer).catch(() => null);
    if (before !== null) {
      const session = await this.find(sessionID);
      // One that went on since is not what arrived there.
      if (last.stage === "finishing" && session?.time?.archived !== undefined && before.name === computer.name && (await this.markNow(sessionID).catch(() => null)) === last.mark) {
        const moved = await this.open(sessionID, before, last);
        if (moved !== null) return moved;
      }
      // Forgotten while the copy is still there, a second one would join it.
      const left = await far(before, "move.discard", { id: last.id }, 60_000).catch((error) => { if (last.stage === "finishing" || before.name === computer.name) throw error; return { open: false }; });
      if (left.open) { await this.sent(sessionID, { ...last, stage: "done" }); throw new Error(`That session was already moved to ${before.name}`); }
      if (last.stage === "finishing" && session?.time?.archived !== undefined) await this.archive(sessionID, false);
    }
    await this.sent(sessionID, null);
    return null;
  }

  /** The session and its subagents', once nothing is at work in them. */
  private async ready(sessionID: string, archived = false): Promise<Copy[]> {
    const session = await this.find(sessionID);
    const last = ((await this.deps.store.get(SENT)) ?? {})[sessionID] as Sent | undefined;
    if (session === null) throw new Error(last?.stage === "done" ? `That session was already moved to ${last.computer}` : "There is no such session on this computer");
    if (session.parentID) throw new Error("That is a subagent's session. Move the session that started it; its subagents go along");
    if (session.time?.archived !== undefined && !archived) {
      throw new Error(last?.stage === "done" ? `That session was already moved to ${last.computer}` : "That session is archived. Restore it first");
    }
    if (session.revert) throw new Error("That session has an undo that isn't finished. Redo it or send a message first");
    const sessions = await this.family(sessionID);
    await this.idle(sessions.map((each) => each.info.id));
    await this.quiet(sessions);
    for (const each of sessions) {
      const waiting: Json[] = (await this.deps.own("GET", `/api/session/${each.info.id}/inbox`)).data;
      if (waiting.some((item) => item.type !== "synthetic")) throw new Error("That session has a message waiting. Move it once that is answered");
      each.news = waiting.map(({ payload: { text, description, metadata } }) => ({ text, description, metadata }));
    }
    return sessions;
  }

  /** Throws while a command runs for these sessions. It can't move, deleting the session ends it, and an export leaves it out. */
  private async quiet(sessions: Copy[]) {
    const ids = new Set(sessions.map((each) => each.info.id));
    const folders = new Set(sessions.map((each) => each.info.location.directory as string));
    const shells: Json[] = (await Promise.all([...folders].map(async (folder) => (await this.deps.own("GET", `/api/shell?location[directory]=${encodeURIComponent(folder)}`)).data))).flat();
    const jobs: Json[] = (await this.deps.own("GET", `/api/experimental/job?sessionID=${sessions[0]!.info.id}&descendants=true&status=running`)).data;
    const running = shells.find((each) => ids.has(each.metadata?.sessionID)) ?? jobs[0];
    if (running !== undefined) throw new Error(`Something still runs in the background of that session: ${String(running.command ?? running.title ?? running.kind).slice(0, 200)}. Stop it or wait for it, then move the session`);
  }

  private async idle(ids: string[]) {
    const active = (await this.deps.own("GET", "/api/session/active")).data;
    if (ids.some((id) => id in active)) throw new Busy("That session is busy. Move it once its turn ends, so nothing it is still writing is left behind");
  }

  /** Resolves when a session and its subagents have nothing left to do. */
  async ended(sessionID: string, patience = 60 * 60_000): Promise<void> {
    for (const until = Date.now() + patience; ; await new Promise((done) => setTimeout(done, 500))) {
      try { return await this.idle(await this.ids(sessionID)); } catch (error) { if (!(error instanceof Busy) || Date.now() > until) throw error; }
    }
  }

  /** A session's id and its subagents', parents first, as OpenCode wants them imported. */
  private async ids(sessionID: string): Promise<string[]> {
    const ids = [sessionID];
    for (const id of ids) ids.push(...(await this.deps.own("GET", `/api/session?limit=10000&parentID=${id}`)).data.map((each: Json) => each.id));
    return ids;
  }
  private async family(sessionID: string): Promise<Copy[]> {
    const all: Copy[] = [];
    for (const id of await this.ids(sessionID)) all.push((await this.deps.own("GET", `/api/experimental/session/${id}/export`)).data);
    return all;
  }

  private async find(sessionID: string): Promise<Json | null> {
    if (!/^ses_\w+$/.test(sessionID)) throw new Error("That isn't a session id");
    return this.deps.own("GET", `/api/session/${sessionID}`).then((found) => found.data, (error) => { if (/answered 404/.test(said(error))) return null; throw error; });
  }
  private archive(sessionID: string, archived: boolean) { return this.deps.own("PATCH", `/api/session/${sessionID}`, { archived }); }

  /** This project's folder on the other computer, and the newest of its commits known there. */
  private async place(computer: Computer, source: Source, directory?: string): Promise<{ target: string; known: string }> {
    const target = directory ?? choose(await far(computer, "move.places", {}), source, computer.name).directory;
    const look = await far(computer, "move.look", { directory: target, commits: source.git?.commits ?? [] }, 120_000);
    if (source.git === null) return { target, known: "" };
    if (!look.git) throw new Error(`${target} on ${computer.name} isn't a git project, so the files can't go there`);
    if (look.known === null) throw new Error(`${target} on ${computer.name} is another project: it has no commit in common with this one`);
    return { target, known: look.known };
  }

  /** Where a session would go, or why it can't. Nothing moves yet. */
  async check(sessionID: string, computerName: string, directory?: string): Promise<{ computer: string; directory: string }> {
    const session = await this.find(sessionID);
    if (session === null) throw new Error("There is no such session on this computer");
    if (session.parentID) throw new Error("A subagent's session can't be moved by itself");
    const computer = await this.deps.computers.named(computerName);
    return { computer: computer.name, directory: (await this.place(computer, await sourceOf(session.location.directory), directory)).target };
  }

  /** The projects known here, for another computer to find its own among. Remotes carry no sign-in. */
  async places(): Promise<Place[]> {
    const projects: Json[] = await this.deps.own("GET", "/api/project");
    const found = await Promise.all(projects.map(async ({ canonical }): Promise<Place[]> =>
      (await isFolder(canonical)) ? [{ directory: canonical, name: basename(canonical), remote: await remoteOf(canonical) }] : []));
    return found.flat();
  }

  /** Whether a folder here is a git project, and the first of these commits it has. */
  async look({ directory, commits }: { directory: string; commits: string[] }): Promise<{ git: boolean; known: string | null }> {
    if (typeof directory !== "string" || !(await isFolder(directory))) throw new Error(`There is no folder ${directory} on ${await ownName()}`);
    const root = await rootOf(directory);
    if (root === null) return { git: false, known: null };
    const asked = commits.filter(isHash);
    if (asked.length === 0) return { git: true, known: null };
    const has = async () => (await git(root, ["cat-file", "--batch-check=%(objecttype)"], { input: asked.join("\n") })).split("\n").map((line) => line === "commit");
    // A commit that was pushed is fetched from where the project lives instead of sent along.
    if (!(await has())[0]) await git(root, ["fetch", "--quiet", "--no-prune", "--no-recurse-submodules"], { timeout: 60_000 }).catch(() => {});
    const present = await has();
    for (const [index, commit] of asked.entries()) {
      if (!present[index]) continue;
      // One that no branch leads to, such as a leftover, doesn't count for a bundle.
      if (await git(root, ["for-each-ref", "--count=1", "--contains", commit]) !== "" || (await tried(root, ["merge-base", "--is-ancestor", commit, "HEAD"])).code === 0) return { git: true, known: commit };
    }
    return { git: true, known: null };
  }

  /** Takes in a session from another computer, archived until `finish`. Whatever goes wrong, this computer is as it was. */
  receive(parcel: Parcel): Promise<Omit<Moved, "computer"> & { locked: boolean }> {
    return alone(async () => {
      const { id, sessions, directory, prefix, work } = parcel;
      if (!/^[\w-]{36}$/.test(id) || !Array.isArray(sessions) || sessions.length === 0 || !sessions.every((each) => /^ses_\w+$/.test(each?.info?.id) && Array.isArray(each.messages))) throw new Error("That isn't a moved session");
      if (prefix !== "" && !isSafe(prefix.replace(/\/$/, ""))) throw new Error(`Refused the folder ${prefix}`);
      if (!(await isFolder(directory))) throw new Error(`There is no folder ${directory} on ${await ownName()}`);
      const all = await this.received();
      if (all[id] !== undefined) throw new Error("That move is over");
      const entry: Received = {};
      const notes = [...(parcel.notes ?? [])];
      const keep = () => this.keep(id, entry);
      try {
        await keep();
        let folder = directory;
        if (work !== null) {
          folder = await this.unpack(id, work, directory, entry, keep, notes);
          const inside = join(folder, prefix);
          if (await isFolder(inside)) folder = inside;
        }
        entry.directory = folder;
        const incoming = await this.admit(sessions, folder, id, entry, keep, notes);
        entry.news = incoming.flatMap(({ info, news }) => (Array.isArray(news) ? news : []).flatMap(({ text, description, metadata }) => (typeof text === "string" ? [{ sessionID: info.id, text, description, metadata }] : [])));
        await keep();
        const { auto, lock } = parcel.choice ?? {};
        // A session held to its project must not arrive free, so where it can't be held it isn't taken in.
        await this.deps.choose?.(entry.sessionID!, { auto: typeof auto === "boolean" ? auto : null, lock: lock === true })
          .catch((error) => { throw new Error(`“Only write in this project” is on, and ${said(error)}. Turn it off to move the session`); });
        notes.push(...(await this.missing(sessions[0]!.info, folder)));
        return { directory: folder, sessionID: entry.sessionID!, note: notes.join(" "), locked: lock === true && this.deps.choose !== undefined };
      } catch (error) {
        // What couldn't be taken back stays noted, for the next try to do it.
        const rest = await this.undo(id, entry, true).then(async (gone) => { await this.keep(id, null); return gone ? "" : ". The copy there changed meanwhile, so it was kept"; }).catch((problem) => `. Taking back what had arrived failed too: ${said(problem)}`);
        throw rest === "" ? error : new Error(`${said(error)}${rest}`);
      }
    });
  }

  private async unpack(id: string, work: Work, directory: string, entry: Received, keep: () => Promise<void>, notes: string[]): Promise<string> {
    const { head, snapshot, branch } = work;
    if (!isHash(head) || !isHash(snapshot)) throw new Error("That isn't a moved session");
    if (branch !== null && (branch.startsWith("-") || (await tried(directory, ["check-ref-format", "--branch", branch])).code !== 0)) throw new Error(`Refused the branch ${branch}`);
    const root = await rootOf(directory);
    if (root === null) throw new Error(`${directory} isn't a git project`);
    await temporary(async (temp) => {
      const file = join(temp, "work.bundle");
      await writeFile(file, Buffer.from(work.bundle, "base64"));
      await git(root, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", file, `+${refOf(id)}:${refOf(id)}`], { timeout: SLOW });
    });
    entry.work = { root, folder: root, worktree: false, branch: null, head, snapshot, after: null };
    await keep();
    if ((await git(root, ["rev-parse", refOf(id)])) !== snapshot || !(await git(root, ["rev-parse", `${snapshot}^@`])).startsWith(head)) throw new Error("The files didn't arrive whole");
    const index = `${snapshot}^2`;
    const changes = [...(await changesOf(root, head, snapshot)), ...(await changesOf(root, head, index))];
    const refused = core("move.refused", changes.map(({ path, mode }) => ({ path, mode })));
    if (refused !== null) throw new Error(`Refused the path ${refused}`);

    // The project's own folder is used only when that can't touch anything: same commit and branch, nothing changed
    // in it, and nothing (ignored files included) where a new file goes. Anything else gets a folder of its own.
    const wanted: Trees = { files: await treeOf(root, snapshot), index: await treeOf(root, index) };
    const clean = await treeOf(root, head);
    const here = (await git(root, ["rev-parse", "HEAD"])) === head && (await branchOf(root)) === branch && (await unfinished(root)) === null ? await treesOf(root).catch(() => null) : null;
    if (here !== null && same(here, wanted)) {
      // If these files came with another session whose move falls through yet, they stay for this one.
      for (const [other, each] of Object.entries(await this.received())) if (other !== id && each.work?.folder === root) await this.keep(other, { ...each, work: { ...each.work, shared: true } });
      return root;
    }
    if (here?.files === clean && here.index === clean && (await isFree(root, changes.filter((each) => each.status === "A").map((each) => each.path)))) {
      entry.work.applied = true;
      await apply(root, head, snapshot);
    } else {
      const name = branch ?? "moved";
      const folder = join(this.deps.worktrees ?? join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "worktree"), basename(root), `${name.replace(/[^\w.-]+/g, "-").slice(0, 40)}-${id.slice(0, 6)}`);
      await mkdir(dirname(folder), { recursive: true });
      entry.work = { ...entry.work, folder, worktree: true };
      await keep();
      const at = branch === null ? null : (await tried(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).stdout.trim();
      const taken = branch !== null && (await git(root, ["worktree", "list", "--porcelain"])).split("\n").includes(`branch refs/heads/${branch}`);
      if (branch === null) await git(root, ["worktree", "add", "--quiet", "--detach", folder, head], { timeout: SLOW });
      else if (at === head && !taken) await git(root, ["worktree", "add", "--quiet", folder, branch], { timeout: SLOW });
      else {
        // A branch that is in use or elsewhere by now keeps its place.
        const own = at === "" ? branch : `${branch}-${id.slice(0, 6)}`;
        entry.work.branch = own;
        await keep();
        await git(root, ["worktree", "add", "--quiet", "--no-track", "-b", own, folder, head], { timeout: SLOW });
        if (own !== branch) notes.push(`It is on the new branch ${own}, since ${branch} there is ${taken ? "in use" : "at another commit"}.`);
      }
      await apply(folder, head, snapshot);
      notes.push("It got a worktree of its own, since the project's folder there has other work in it or is on another branch or commit. Ignored files such as .env and installed packages aren't in it.");
    }
    entry.work.after = await treesOf(entry.work.folder);
    await keep();
    return entry.work.folder;
  }

  /** Imports the sessions. One that was moved away from here earlier and comes back replaces the copy it left. */
  private async admit(sessions: Copy[], directory: string, id: string, entry: Received, keep: () => Promise<void>, notes: string[]): Promise<Copy[]> {
    const rootID: string = sessions[0]!.info.id;
    const ids = new Set(sessions.map((each) => each.info.id));
    const there = (await Promise.all([...ids].map(async (id) => ((await this.find(id)) === null ? [] : [id])))).flat();
    let incoming = sessions;
    if (there.length > 0) {
      const old = await this.find(rootID);
      if (old !== null && old.time?.archived === undefined) throw new Error("That session is already open there. Archive it first");
      if (old !== null && (await this.isLeftover(rootID, sessions, there))) await this.deps.own("DELETE", `/api/session/${rootID}`);
      else {
        incoming = renamed(sessions, id);
        notes.push("It is a new session there, since the archive has an older copy that isn't the same.");
      }
    }
    entry.sessionID = incoming[0]!.info.id;
    entry.marks = Object.fromEntries(incoming.map((each) => [each.info.id, digestOf(each)]));
    entry.archived = Date.now();
    await keep();
    for (const [index, { info, messages }] of incoming.entries()) {
      // OpenCode wants a location in both places. The one in the session itself is the other computer's.
      const { revert: _, ...rest } = { ...info, location: { directory } };
      await this.deps.own("POST", "/api/experimental/session/import", { info: index === 0 ? { ...rest, time: { ...rest.time, archived: entry.archived } } : rest, messages, location: { directory } });
    }
    if (entry.work?.worktree) await this.deps.own("POST", "/api/worktree/refresh", { projectID: (await this.find(entry.sessionID!)).projectID }).catch(() => {});
    return incoming;
  }

  /** Whether all that deleting the copy here would lose is in what came back. OpenCode deletes subagents and side threads with it. */
  private async isLeftover(rootID: string, sessions: Copy[], there: string[]): Promise<boolean> {
    if ((((await this.deps.store.get(SENT)) ?? {})[rootID] as Sent | undefined)?.stage !== "done") return false;
    const old = await this.family(rootID);
    if (there.some((id) => !old.some((each) => each.info.id === id))) return false;
    for (const { info, messages } of old) {
      if ((await this.deps.own("GET", `/api/experimental/session/${info.id}/side`)).data.length > 0) return false;
      if ((await this.deps.own("GET", `/api/session/${info.id}/inbox`)).data.length > 0) return false;
      const back = sessions.find((each) => each.info.id === info.id);
      if (back === undefined || !same(messages, back.messages.slice(0, messages.length))) return false;
    }
    return true;
  }

  /** What the session used that this computer hasn't got. It opens all the same; the user picks another. */
  private async missing(info: Json, directory: string): Promise<string[]> {
    const here = `?location[directory]=${encodeURIComponent(directory)}`;
    const notes: string[] = [];
    const { providerID, id } = info.model ?? {};
    const has = async () => (await this.deps.own("GET", `/api/model${here}`)).data.some((each: Json) => each.providerID === providerID && each.id === id);
    try {
      if (id !== undefined) {
        let found = await has();
        for (const until = Date.now() + (providerID in KINDS ? this.deps.patience ?? 15_000 : 0); !found && Date.now() < until; found = await has()) await new Promise((done) => setTimeout(done, 1000));
        if (!found) notes.push(`Its model ${providerID}/${id} isn't set up there, so pick another.`);
      }
      if (info.agent !== undefined && !(await this.deps.own("GET", `/api/agent${here}`)).data.some((each: Json) => each.id === info.agent)) notes.push(`Its agent ${info.agent} isn't there, so pick another.`);
    } catch { /* Only a remark. */ }
    return notes;
  }

  /** The original is archived: opens the copy here. Asking twice is fine. */
  finish({ id }: { id: string }): Promise<{ open: boolean }> {
    return alone(async () => {
      const entry = (await this.received())[id];
      if (entry?.sessionID === undefined) return { open: false };
      if ((await this.find(entry.sessionID)) === null) return { open: false };
      if (entry.open) return { open: true };
      await this.archive(entry.sessionID, false);
      while (entry.news?.length) {
        const { sessionID, before, ...news } = entry.news[0]!;
        // Two may say the same, such as "tests passed" twice, so they are counted.
        const waiting = ((await this.deps.own("GET", `/api/session/${sessionID}/inbox`)).data as Json[]).filter((each) => each.type === "synthetic" && same({ text: each.payload?.text, description: each.payload?.description, metadata: each.payload?.metadata }, news)).length;
        // Only the answer may have been lost the last time.
        if (before === undefined || waiting <= before) {
          entry.news[0]!.before = waiting;
          await this.keep(id, entry);
          await this.deps.own("POST", `/api/session/${sessionID}/synthetic`, { ...news, resume: false });
        }
        // One by one, so that a second try adds none twice.
        entry.news = entry.news.slice(1);
        await this.keep(id, entry);
      }
      await this.keep(id, { sessionID: entry.sessionID, open: true });
      this.deps.opened?.(entry.sessionID);
      // It lives here now, so it no longer counts as moved away.
      await this.sent(entry.sessionID, null);
      if (entry.work) await git(entry.work.root, ["update-ref", "-d", refOf(id)]).catch(() => {});
      return { open: true };
    });
  }

  /** The move fell through: takes the copy here away again, unless it was opened. */
  discard({ id }: { id: string }): Promise<{ open: boolean; kept?: boolean }> {
    return alone(async () => {
      const entry = (await this.received())[id];
      if (entry?.open) return { open: true };
      const session = entry?.sessionID === undefined ? null : await this.find(entry.sessionID);
      // The user took it out of the archive by hand.
      if (session !== null && session.time?.archived === undefined) { await this.keep(id, { sessionID: session.id, open: true }); return { open: true }; }
      // An id that isn't known yet is kept too, so a parcel that is late is refused.
      const kept = entry !== undefined && !(await this.undo(id, entry, false));
      await this.keep(id, {});
      return { open: false, ...(kept ? { kept } : {}) };
    });
  }

  /** Whether the session that `receive` put here is still just that. */
  private async untouched({ sessionID, marks, archived }: Received): Promise<boolean> {
    for (const id of await this.ids(sessionID!)) for (const path of [`/api/session/${id}/inbox`, `/api/experimental/session/${id}/side`]) if ((await this.deps.own("GET", path)).data.length > 0) return false;
    // Last, as what is asked before it takes time in which a message can come.
    return (await this.family(sessionID!)).every((each) => marks?.[each.info.id] === digestOf(each) && (each.info.id !== sessionID || each.info.time?.archived === archived));
  }

  /**
   * Files that changed since they were put there are left alone. `fresh`: still inside `receive`, so half of them may be
   * there. False when the session stays, with its files, as it isn't just what was put there.
   */
  private async undo(id: string, entry: Received, fresh: boolean): Promise<boolean> {
    const work = entry.work;
    const found = entry.sessionID === undefined ? null : await this.find(entry.sessionID);
    if (found !== null) {
      const ours = entry.archived !== undefined && found.time?.archived === entry.archived;
      if (ours && (await this.untouched(entry))) await this.deps.own("DELETE", `/api/session/${entry.sessionID}`);
      // Another session that took the id while this one arrived has nothing to do with the files, unless it works there.
      else if (!fresh || ours || (work?.worktree && !relative(work.folder, found.location.directory).startsWith(".."))) return false;
    }
    if (work === undefined) return true;
    const ours = work.shared !== true && (work.after === null ? fresh : same(await treesOf(work.folder).catch(() => null), work.after))
      // Git's trees leave ignored files out, and none came along: what is there was made there, such as a .env.
      && !(work.worktree && (await isFolder(work.folder)) && (await git(work.folder, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory"]).catch(() => "unknown")) !== "");
    if (ours && work.worktree) {
      // Windows refuses while OpenCode is still letting go of the folder.
      for (let tries = 0; tries < 10 && (await isFolder(work.folder)); tries++) {
        if (tries > 0) await new Promise((done) => setTimeout(done, 300));
        await git(work.root, ["worktree", "remove", "--force", work.folder]).catch(() => {});
        await rm(work.folder, { recursive: true, force: true }).catch(() => {});
      }
      await git(work.root, ["worktree", "prune"]);
      // Only the branch made for it, and only while nobody committed to it.
      if (work.branch !== null) await tried(work.root, ["update-ref", "-d", `refs/heads/${work.branch}`, work.head]);
    } else if (ours && work.applied) await takeBack(work.folder, work.head, work.snapshot);
    await git(work.root, ["update-ref", "-d", refOf(id)]).catch(() => {});
    return true;
  }

  private async received(): Promise<Record<string, Received>> { return (await this.deps.store.get(RECEIVED)) ?? {}; }
  private async keep(id: string, entry: Received | null) { await this.note(RECEIVED, id, entry); }
  private async sent(sessionID: string, sent: Sent | null) { await this.note(SENT, sessionID, sent); }
  private note(key: string, id: string, value: Json) {
    return noted(async () => {
      const { [id]: _, ...rest } = (await this.deps.store.get(key)) ?? {};
      await this.deps.store.set(key, Object.fromEntries([...Object.entries(rest).slice(-500), ...(value === null ? [] : [[id, value]])]));
    });
  }
}

/** The calls the window and other computers make, by the plugin's method names. */
export const moveMethods = (moves: Moves): Record<string, (input: Json) => Promise<Json>> => ({
  "move.send": ({ session, computer, directory, prompt }) => moves.send(session, computer, directory, prompt),
  "move.places": () => moves.places(),
  "move.look": (input) => moves.look(input),
  "move.receive": (input) => moves.receive(input),
  "move.finish": (input) => moves.finish(input),
  "move.discard": (input) => moves.discard(input),
  "move.holds": (input) => moves.holds(input),
});

export function moveTools(ctx: Json, moves: Moves): Tool[] {
  return [{
    name: "computers_move", group: "computers",
    description: "Move this session, or another one on this computer, to a linked computer with its conversation and uncommitted changes. Only when the user asks for it. This session moves when your turn ends, so end your turn right after.",
    input: object({ computer: text("The linked computer's name, from the list of computers"), directory: text("The project's folder there, when it can't be found by itself"), session: text("The session's id. Default: this one"), prompt: text("What to go on with there") }, ["computer"]),
    async execute(input: Json, call: Json) {
      const session: string = input.session ?? call.sessionID;
      const to = await moves.check(session, input.computer, input.directory);
      await assert(ctx, call, "opopencode_computer", [to.computer], { move: session, directory: to.directory, ...(input.prompt ? { message: input.prompt } : {}) });
      if (session !== call.sessionID) {
        const moved = await moves.send(session, to.computer, input.directory, input.prompt);
        return { content: `Moved to ${moved.computer}, in ${moved.directory} (session ${moved.sessionID}). ${moved.note}`.trim() };
      }
      if (leaving.has(session)) throw new Error("This session already moves when your turn ends. End it now");
      leaving.add(session);
      void (async () => {
        try { await moves.ended(session); await moves.send(session, to.computer, input.directory, input.prompt); } catch (error) {
          await ctx.session.synthetic({ sessionID: session, text: `[This session could not be moved to ${to.computer}: ${said(error)}. Tell the user.]`, description: `Not moved to ${to.computer}` }).catch(() => {});
        } finally { leaving.delete(session); }
      })();
      return { content: `This session moves to ${to.directory} on ${to.computer} when your turn ends. End it now: reply in one line and make no more tool calls.` };
    },
  }];
}

/** OpenCode's own API on this computer. Plugins get no export, import or list of projects, so they ask the server they run in. */
export function ownServer(): Deps["own"] {
  let found: Promise<Computer> | undefined;
  return async (method, path, body) => {
    found ??= findServer().catch((error) => { found = undefined; throw error; });
    return ask(await found, method, path, body, SLOW);
  };
}

async function findServer(): Promise<Computer> {
  const maybe: Computer[] = [];
  const reach = (url: string) => url.replace("//0.0.0.0", "//127.0.0.1").replace("//[::]", "//[::1]");
  // The background service writes down where it listens, for OpenCode's own clients.
  const folder = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode");
  for (const file of await readdir(folder).catch(() => [])) {
    if (!/^service.*\.json$/.test(file)) continue;
    const { pid, url, password } = await readFile(join(folder, file), "utf8").then(JSON.parse).catch(() => ({}));
    if (pid === process.pid) maybe.push({ name: "OpenCode", url: reach(url), token: password });
  }
  // `opencode serve` was told.
  const option = (name: string) => { const at = process.argv.findIndex((each) => each === name || each.startsWith(`${name}=`)); return at === -1 ? undefined : process.argv[at]!.includes("=") ? process.argv[at]!.slice(name.length + 1) : process.argv[at + 1]; };
  const password = process.env.OPENCODE_PASSWORD ?? process.env.OPENCODE_SERVER_PASSWORD;
  const host = option("--hostname") ?? "127.0.0.1";
  if (password && option("--port")) maybe.push({ name: "OpenCode", url: reach(`http://${host.includes(":") ? `[${host}]` : host}:${option("--port")}`), token: password });
  for (const each of maybe) if ((await ask(each, "GET", "/api/info", undefined, 5_000).catch(() => null))?.pid === process.pid) return each;
  throw new Error("OPopencode can't reach OpenCode's server on this computer. Run it as `opencode service` or with a port and a password");
}

const moving: Set<string> = ((globalThis as Json).__opopencode_moving ??= { sessions: new Set() }).sessions;
/** Sessions that move when their turn ends. */
const leaving: Set<string> = ((globalThis as Json).__opopencode_leaving ??= new Set());

/** One arrival at a time, in any folder: two could pick the same project. */
const alone = queue("moving", "receiving");
const noted = queue("moving", "notes");

class Busy extends Error {}
const far = (computer: Computer, method: string, input: Json, timeout?: number): Promise<Json> =>
  plugin(computer, method, input, timeout).catch((error) => { throw said(error).includes("rpc.method_not_found") ? new Error(`OPopencode on ${computer.name} is too old to take sessions. Update it there`) : error; });

/** Equal as data, whatever order the keys came in. */
const plain = (value: Json): Json => (Array.isArray(value) ? value.map(plain) : value !== null && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().flatMap((key) => (value[key] === undefined ? [] : [[key, plain(value[key])]]))) : value);
const same = (one: Json, other: Json) => JSON.stringify(plain(one)) === JSON.stringify(plain(other));

const digestOf = ({ info, messages }: Copy) => createHash("sha256").update(JSON.stringify(plain([info.title, info.agent, info.model, messages]))).digest("hex");

/** What of a session may not change between sending and deleting it. */
const markOf = (sessions: Copy[], choice: Choice | null) => createHash("sha256").update(JSON.stringify(plain([sessions.map(({ info, messages, news }) => [info.id, info.title, info.agent, info.model, messages, news]), choice && { auto: choice.auto, lock: choice.lock }]))).digest("hex");

/** The id something gets when `move` brings it under a new one. Both computers work it out alike. It starts with its time, which stays. */
const renewed = (move: string, id: string) => `${id.slice(0, 16)}${createHash("sha256").update(`${move} ${id}`).digest("hex")}`.slice(0, 30);
/** The same sessions under ids of their own, everywhere they name each other. */
function renamed(sessions: Copy[], move: string): Copy[] {
  const ids = new Map<string, string>(sessions.flatMap(({ info, messages }) => [info.id, ...messages.map((each) => each.id)]).map((id: string) => [id, renewed(move, id)]));
  return JSON.parse(JSON.stringify(sessions).replace(/\b(ses|msg)_\w+/g, (id) => ids.get(id) ?? id));
}

/** A remote's address as one name, however it is reached: git@host:a/b.git and https://me:key@host/a/b are the same. */
export function remoteName(url: string): string | null {
  const scp = /^(?:[^@/\\:]+@)?([^/\\:]{2,}):(?!\/\/)(.+)$/.exec(url.trim());
  const parsed = scp ? null : URL.canParse(url.trim()) ? new URL(url.trim()) : null;
  const [host, path] = scp ? [scp[1]!, scp[2]!] : parsed !== null && parsed.host !== "" ? [parsed.hostname, parsed.pathname] : ["", ""];
  const name = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  return host === "" || name === "" ? null : `${host}/${name}`.toLowerCase();
}

/** The one place that is this project. */
export function choose(places: Place[], source: { name: string; remote: string | null }, computer: string): Place {
  const named = (all: Place[]) => all.filter((each) => each.name.toLowerCase() === source.name.toLowerCase());
  const exact = source.remote === null ? [] : places.filter((each) => each.remote === source.remote);
  // A folder of the same name with another remote is another project.
  const found = exact.length === 0 ? named(places).filter((each) => source.remote === null || each.remote === null) : exact.length === 1 ? exact : named(exact).length === 1 ? named(exact) : exact;
  if (found.length === 1) return found[0]!;
  const list = (found.length > 0 ? found : places).map((each) => each.directory).join(", ");
  throw new Error(found.length > 1 ? `${computer} has ${source.name} in several folders. Say which: ${list}` : `${computer} doesn't have the project ${source.name}. Get it there and open it in OpenCode once, or name a folder. It knows: ${list || "none yet"}`);
}

// ---- git

interface Source { name: string; remote: string | null; git: { root: string; prefix: string; head: string; branch: string | null; commits: string[] } | null }

const isHash = (text: unknown): text is string => typeof text === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(text);
const refOf = (id: string) => `refs/opopencode/${id}`;
const isFolder = (path: string) => stat(path).then((found) => found.isDirectory(), () => false);

// No hooks: a moved session must not run anything by arriving. No questions: nobody is there to answer.
// `/dev/null` is an ordinary folder name on Windows, and Git LFS would put its own hooks there, inside the project.
const QUIET = ["-c", `core.hooksPath=${devNull}`, "-c", "core.fsmonitor=false", "-c", "core.safecrlf=false", "-c", "core.longpaths=true", "-c", "core.protectNTFS=true", "-c", "core.protectHFS=true", "-c", "gc.auto=0", "-c", "maintenance.auto=false"];
const environment = () => {
  const { GIT_DIR: _, GIT_WORK_TREE: __, GIT_INDEX_FILE: ___, ...rest } = process.env;
  return { ...rest, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_AUTHOR_NAME: "OPopencode", GIT_AUTHOR_EMAIL: "move@localhost", GIT_COMMITTER_NAME: "OPopencode", GIT_COMMITTER_EMAIL: "move@localhost" };
};

interface Options { input?: string; env?: NodeJS.ProcessEnv; timeout?: number }
const tried = (cwd: string, args: string[], options: Options = {}) =>
  run("git", [...QUIET, ...args], { cwd, timeout: 120_000, ...options, env: { ...environment(), ...options.env } });
async function git(cwd: string, args: string[], options: Options = {}): Promise<string> {
  const ran = await tried(cwd, args, options);
  if (ran.code !== 0) throw new Error(ran.timedOut ? `git ${args[0]} took too long` : `git ${args[0]}: ${(ran.stderr || ran.stdout).trim().slice(0, 1000) || ran.code}`);
  // `run` keeps the first 4 MB. A list cut short would leave files behind without a word.
  if (ran.stdout.length >= 4 * 1024 * 1024) throw new Error("There are too many changed files to move. Commit and push them first");
  return ran.stdout.trimEnd();
}

async function temporary<T>(work: (folder: string) => Promise<T>): Promise<T> {
  const folder = await mkdtemp(join(tmpdir(), "opopencode-move-"));
  try { return await work(folder); } finally { await rm(folder, { recursive: true, force: true }).catch(() => {}); }
}

async function rootOf(directory: string): Promise<string | null> {
  return git(directory, ["rev-parse", "--show-toplevel"]).then(resolve, (error) => { if (/not a git repository|must be run in a work tree/.test(said(error))) return null; throw error; });
}
async function remoteOf(directory: string): Promise<string | null> {
  const urls = (await git(directory, ["config", "--get-regexp", "^remote\\..*\\.url$"]).catch(() => "")).split("\n").map((line) => line.split(" "));
  const url = (urls.find(([key]) => key === "remote.origin.url") ?? urls[0])?.slice(1).join(" ");
  return url ? remoteName(url) : null;
}
const branchOf = async (root: string) => (await tried(root, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim() || null;
const treeOf = (root: string, commit: string) => git(root, ["rev-parse", `${commit}^{tree}`]);

/** What git is in the middle of, which a snapshot can't carry. */
async function unfinished(root: string): Promise<string | null> {
  for (const [file, name] of [["MERGE_HEAD", "merge"], ["rebase-merge", "rebase"], ["rebase-apply", "rebase"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"]] as const) {
    const path = resolve(root, await git(root, ["rev-parse", "--git-path", file]));
    if (await stat(path).then(() => true, () => false)) return name;
  }
  return null;
}

async function sourceOf(directory: string): Promise<Source> {
  const root = (await isFolder(directory)) ? await rootOf(directory) : null;
  if (root === null) return { name: basename(directory), remote: null, git: null };
  // A worktree's folder has a name of its own; the project is called after the main one.
  const common = resolve(root, await git(root, ["rev-parse", "--git-common-dir"]));
  const name = basename(common) === ".git" ? basename(dirname(common)) : basename(common).replace(/\.git$/, "");
  const shared = { name, remote: await remoteOf(root) };
  if ((await tried(root, ["rev-parse", "--verify", "--quiet", "HEAD"])).code !== 0) return { ...shared, git: null };
  const commits = (await git(root, ["rev-list", "--max-count=2000", "HEAD"])).split("\n");
  return { ...shared, git: { root, prefix: await git(directory, ["rev-parse", "--show-prefix"]), head: commits[0]!, branch: await branchOf(root), commits } };
}

/** The files and the index of a working tree as git trees. Neither is touched: git works on a copy of the index. */
async function treesOf(root: string): Promise<Trees> {
  return temporary(async (temp) => {
    const own = resolve(root, await git(root, ["rev-parse", "--git-path", "index"]));
    const env = { GIT_INDEX_FILE: join(temp, "index") };
    const time = await stat(own).catch(() => null);
    if (time !== null) {
      await copyFile(own, env.GIT_INDEX_FILE);
      // By the index's time git knows which files may have changed since without looking it.
      await utimes(env.GIT_INDEX_FILE, new Date(time.mtimeMs), new Date(time.mtimeMs));
    }
    const index = await git(root, ["write-tree"], { env });
    const sizes = await Promise.all([...new Set((await git(root, ["ls-files", "-z", "--others", "--modified", "--exclude-standard"])).split("\0"))].filter(Boolean)
      .map(async (path) => ({ path, size: await lstat(join(root, path)).then((found) => (found.isFile() ? found.size : 0), () => 0) })));
    const total = sizes.reduce((sum, each) => sum + each.size, 0);
    if (total > MOST) throw new Error(`The changed files are ${Math.round(total / 1024 / 1024)} MB together, and ${MOST / 1024 / 1024} MB is the most that can move. The biggest is ${sizes.sort((a, b) => b.size - a.size)[0]!.path}`);
    await git(root, ["add", "--all"], { env, timeout: SLOW });
    return { files: await git(root, ["write-tree"], { env }), index };
  });
}

/** What separates two commits: each path once, a rename as one gone and one new. */
async function changesOf(root: string, from: string, to: string): Promise<{ path: string; status: string; mode: string }[]> {
  const parts = (await git(root, ["diff-tree", "-r", "-z", "--no-renames", "--raw", "--no-commit-id", from, to])).split("\0");
  const changes = [];
  for (let at = 0; at + 1 < parts.length; at += 2) { const [, mode, , , status] = parts[at]!.split(" "); changes.push({ path: parts[at + 1]!, status: status!, mode: mode! }); }
  return changes;
}

/** The uncommitted work as a commit on top of HEAD, with the index as its second parent, and what of it the other side lacks. */
async function pack(source: NonNullable<Source["git"]>, known: string, id: string): Promise<{ work: Work; notes: string[] }> {
  const { root, head, branch } = source;
  const busy = await unfinished(root);
  if (busy !== null) throw new Error(`The project is in the middle of a ${busy}. Finish it first`);
  const trees = await treesOf(root);
  const index = await git(root, ["commit-tree", trees.index, "-p", head, "-m", "index"]);
  const snapshot = await git(root, ["commit-tree", trees.files, "-p", head, "-p", index, "-m", "Moved session"]);
  const changes = await changesOf(root, head, snapshot);
  const notes: string[] = [];
  const nested = changes.filter((each) => each.mode === "160000").map((each) => each.path);
  if (nested.length > 0) notes.push(`What is inside ${nested.join(", ")} stayed: it is a git project of its own.`);
  if (changes.length > 0) {
    // git keeps only a pointer to these; the content is elsewhere and would be missing there.
    const filters = (await git(root, ["check-attr", "-z", "--stdin", "filter"], { input: changes.filter((each) => each.status !== "D").map((each) => `${each.path}\0`).join("") })).split("\0");
    const large = filters.filter((_, at) => at % 3 === 0 && filters[at + 2] === "lfs");
    if (large.length > 0) throw new Error(`These changed files are in Git LFS, which can't move. Commit and push them first: ${large.join(", ")}`);
  }
  return temporary(async (temp) => {
    const file = join(temp, "work.bundle");
    // A bundle carries names, so the snapshot needs one for a moment.
    await git(root, ["update-ref", refOf(id), snapshot]);
    try { await git(root, ["bundle", "create", "--quiet", file, refOf(id), `^${known}`], { timeout: SLOW }); } finally { await git(root, ["update-ref", "-d", refOf(id)]); }
    const { size } = await stat(file);
    if (size > MOST) throw new Error(`The changes and unpushed commits are ${Math.round(size / 1024 / 1024)} MB, and ${MOST / 1024 / 1024} MB is the most that can move. Push the commits first`);
    return { work: { head, branch, snapshot, bundle: (await readFile(file)).toString("base64") }, notes };
  });
}

/** A path inside the project, and nothing git or Windows reads as something else. */
export const isSafe = (path: string): boolean => core("move.inside", path);

/** Whether new files can go here without replacing one, or going through a link to somewhere else. */
async function isFree(root: string, paths: string[]): Promise<boolean> {
  const seen = new Map<string, Promise<"none" | "folder" | "other">>();
  const look = (path: string) => { const known = seen.get(path) ?? lstat(join(root, path)).then((found) => (found.isDirectory() ? "folder" as const : "other" as const), () => "none" as const); seen.set(path, known); return known; };
  for (const path of paths) {
    const parts = path.split("/");
    for (let depth = 1; depth < parts.length; depth++) if ((await look(parts.slice(0, depth).join("/"))) === "other") return false;
    if ((await look(path)) !== "none") return false;
  }
  return true;
}

/** From a clean `head`, puts the snapshot's files and index in place, with the same changes staged as before. */
async function apply(folder: string, head: string, snapshot: string) {
  // Files that were copied or touched without a change would count as changed, and git would refuse.
  await tried(folder, ["update-index", "-q", "--refresh"]);
  await git(folder, ["read-tree", "-m", "-u", head, snapshot], { timeout: SLOW });
  await git(folder, ["read-tree", "-m", `${snapshot}^2`]);
  await tried(folder, ["update-index", "-q", "--refresh"]);
}

/** Undoes `apply`, touching only the paths it wrote. */
async function takeBack(folder: string, head: string, snapshot: string) {
  const changes = await changesOf(folder, head, snapshot);
  for (const { path, mode } of changes.filter((each) => each.status === "A")) {
    // A git project inside this one arrives as an empty folder.
    await (mode === "160000" ? rmdir(join(folder, path)).catch(() => {}) : rm(join(folder, path), { force: true }));
    for (let parent = dirname(path); parent !== "."; parent = dirname(parent)) if (!(await rmdir(join(folder, parent)).then(() => true, () => false))) break;
  }
  await git(folder, ["read-tree", "-m", head]);
  await git(folder, ["checkout-index", "--force", "-z", "--stdin"], { input: changes.filter((each) => each.status !== "A").map((each) => `${each.path}\0`).join("") });
  await tried(folder, ["update-index", "-q", "--refresh"]);
}
