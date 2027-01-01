import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";

import { ask, tell } from "./bridge.ts";
import { Files } from "./files.tsx";
import { ago, type Check, checksOf, conversation, lasted, mergeOf, plural, type Result, words } from "./logic.ts";
import { Markdown } from "./markdown.tsx";
import { Choice, Labels, Link, Loading, login, messageOf, Problem } from "./parts.tsx";

type Json = any;
type Dock = "merge" | "auto" | "approve" | "changes" | "close" | null;

// What was typed and not sent outlives leaving the page it was typed on.
const drafts = new Map<string, string>();
function useDraft(key: string): [string, (text: string) => void] {
  const [text, setText] = useState(drafts.get(key) ?? "");
  return [text, (next) => { drafts.set(key, next); setText(next); }];
}

export function Detail({ kind, row, onBack }: { kind: "pr" | "issue"; row: Json; onBack: () => void }) {
  const number: number = row.number;
  const [item, setItem] = useState<Json>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [failed, setFailed] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<"talk" | "files" | "checks">("talk");
  const [dock, setDock] = useState<Dock>(null);
  const [reply, setReply] = useDraft(`${kind}${number}`);
  const title = useRef<HTMLHeadingElement>(null);
  const newest = useRef(0);
  const acting = useRef(false);

  const load = async () => {
    const turn = ++newest.current;
    setLoading(true);
    try {
      const answer = await ask("open", { kind, number });
      if (turn !== newest.current) return;
      setItem(answer.item);
      setError("");
    } catch (reason) {
      if (turn === newest.current) setError(messageOf(reason));
    }
    if (turn === newest.current) setLoading(false);
  };
  useEffect(() => {
    void load();
    title.current?.focus();
    return () => { newest.current = -1; };
  }, []);
  // GitHub works out whether a pull request can merge only once somebody asks.
  const unsure = item?.state === "OPEN" && item.mergeable === "UNKNOWN";
  const asked = useRef(0);
  useEffect(() => {
    if (!unsure || loading || asked.current >= 4) return;
    const timer = setTimeout(() => { asked.current++; void load(); }, 2500);
    return () => clearTimeout(timer);
  }, [unsure, loading]);
  useEffect(() => {
    const key = (event: globalThis.KeyboardEvent) => {
      const typing = (event.target as Element).matches?.("input, textarea");
      if (event.key === "Escape") { if (dock) setDock(null); else if (typing) (event.target as HTMLElement).blur(); else onBack(); }
      else if (event.key === "r" && !typing && !event.ctrlKey && !event.metaKey && !event.altKey) void load();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [dock]);

  /** Runs one change at a time. What went wrong stays up until the next try; `done` is told only when GitHub took it. */
  const change = async (type: "act" | "comment", fields: Json, done: () => void) => {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    setFailed("");
    setNote("");
    try {
      const answer = await ask(type, { kind, number, ...fields });
      setNote(answer.text ?? "");
      done();
      asked.current = 0;
      await load();
    } catch (reason) {
      setFailed(messageOf(reason));
    }
    acting.current = false;
    setBusy(false);
  };
  const act = (what: Json, done = () => setDock(null)) => void change("act", { act: what }, done);

  const shown = item ?? row;
  const pr = kind === "pr";
  const open = shown.state === "OPEN";
  const checks = item ? checksOf(item) : [];
  const bad = checks.filter((check) => check.result === "failed").length;
  const merge = item ? mergeOf(item) : null;
  const mine = item !== null && login(item.author) === item.viewer;
  const state = open && shown.isDraft ? "Draft" : String(shown.state ?? "").replace(/^(.)(.*)$/, (_, a, b) => a + b.toLowerCase());
  return (
    <main>
      <div className="bar">
        <button onClick={onBack}>Back</button>
        <span className="grow" />
        <button onClick={() => void load()} disabled={loading}>{loading && item ? "Refreshing…" : "Refresh"}</button>
        <button onClick={() => tell({ type: "start", kind, item: { number, title: shown.title, url: shown.url } })}>Start session</button>
      </div>
      <h1 ref={title} tabIndex={-1}>{shown.title}</h1>
      <div className="meta">
        <span className={`state ${state.toLowerCase()}`}>{state}</span>
        <Link url={shown.url}>#{number} on GitHub</Link>
        <span>by {login(shown.author)}</span>
        {item && pr && <span className="branches">{item.headRefName} → {item.baseRefName}</span>}
        <Labels labels={shown.labels} />
      </div>
      {error && <Problem text={error} retry={() => void load()} />}
      {item === null ? !error && <Loading>Loading {pr ? "the pull request" : "the issue"}…</Loading> : <>
        {(merge || (open && item.viewerCanClose) || (item.state === "CLOSED" && item.viewerCanReopen)) && <div className="dock">
          <div className="bar">
            {merge && <span className="standing"><Dot result={merge.tone} />{merge.text}</span>}
            {merge?.now && merge.methods.length > 0 && <button className="main" aria-expanded={dock === "merge"} onClick={() => setDock(dock === "merge" ? null : "merge")}>Merge</button>}
            {merge?.auto && merge.methods.length > 0 && <button aria-expanded={dock === "auto"} onClick={() => setDock(dock === "auto" ? null : "auto")}>Merge when ready</button>}
            {open && item.autoMergeRequest && <button disabled={busy} onClick={() => act({ do: "auto", method: null, head: item.headRefOid })}>Cancel auto-merge</button>}
            {pr && open && !mine && <>
              <button aria-expanded={dock === "approve"} onClick={() => setDock(dock === "approve" ? null : "approve")}>Approve</button>
              <button aria-expanded={dock === "changes"} onClick={() => setDock(dock === "changes" ? null : "changes")}>Request changes</button>
            </>}
            {open && item.viewerCanClose && <button aria-expanded={dock === "close"} onClick={() => setDock(dock === "close" ? null : "close")}>Close</button>}
            {item.state === "CLOSED" && item.viewerCanReopen && <button disabled={busy} onClick={() => act({ do: "reopen" })}>Reopen</button>}
          </div>
          {(dock === "merge" || dock === "auto") && merge && <MergeForm key={dock} item={item} auto={dock === "auto"} methods={merge.methods} warning={merge.tone === "failed" ? merge.text : ""} busy={busy} onCancel={() => setDock(null)} onSend={act} />}
          {(dock === "approve" || dock === "changes") && <ReviewForm key={dock} verdict={dock} id={`${number}`} head={item.headRefOid} busy={busy} onCancel={() => setDock(null)} onSend={act} />}
          {dock === "close" && <Form onCancel={() => setDock(null)} text={`Close #${number}? You can reopen it later.`}>
            <button disabled={busy} className="main" onClick={() => act({ do: "close" })}>{pr ? "Close pull request" : "Close as completed"}</button>
            {!pr && <button disabled={busy} onClick={() => act({ do: "close", notPlanned: true })}>Close as not planned</button>}
          </Form>}
        </div>}
        {failed && <Problem text={failed} />}
        {note && <p className="quiet" role="status">{note}</p>}
        {pr && <Tabs value={tab} onChange={setTab} items={[["talk", "Conversation", ""], ["files", "Files", String(item.files?.length ?? "")], ["checks", "Checks", bad > 0 ? `${bad} failed` : String(checks.length || "")]]} />}
        <div {...(pr ? { role: "tabpanel", "aria-labelledby": `tab-${tab}` } : {})}>
          {tab === "files" ? <Files key={item.headRefOid} number={number} url={item.url} />
            : tab === "checks" ? <Checks checks={checks} canRerun={["ADMIN", "MAINTAIN", "WRITE"].includes(item.repo?.viewerPermission)} busy={busy} onRerun={() => act({ do: "rerun", head: item.headRefOid })} />
            : <>
              <Talk item={item} />
              <form className="write" onSubmit={(event) => { event.preventDefault(); void change("comment", { body: reply }, () => setReply("")); }}>
                <Write label="Write a comment" value={reply} onChange={setReply} />
                <button disabled={busy || reply.trim() === ""}>{busy ? "Sending…" : "Comment"}</button>
              </form>
            </>}
        </div>
      </>}
    </main>
  );
}

const MARKS: Record<Result, string> = { failed: "✕", running: "•", passed: "✓", skipped: "–" };
const Dot = ({ result }: { result: Result }) => <span className={`dot ${result}`} aria-hidden="true">{MARKS[result]}</span>;

/** A text box that sends with Ctrl+Enter. */
function Write({ label, value, onChange, focus }: { label: string; value: string; onChange: (text: string) => void; focus?: boolean }) {
  const send = (event: KeyboardEvent<HTMLTextAreaElement>) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); if (value.trim()) event.currentTarget.form?.requestSubmit(); } };
  return <textarea aria-label={label} placeholder={label} value={value} autoFocus={focus} onChange={(event) => onChange(event.target.value)} onKeyDown={send} />;
}

function Form({ text, children, onCancel }: { text: string; children: ReactNode; onCancel: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  // Cancel has the focus, so a second Enter can't do what was only being asked about.
  useEffect(() => { if (!box.current?.contains(document.activeElement)) box.current?.querySelector<HTMLElement>(".cancel")?.focus(); }, []);
  return <div ref={box} className="ask" role="group" aria-label={text}><p>{text}</p><div className="bar">{children}<button type="button" className="cancel" onClick={onCancel}>Cancel</button></div></div>;
}

function MergeForm({ item, auto, methods, warning, busy, onSend, onCancel }: { item: Json; auto: boolean; methods: { id: string; label: string }[]; warning: string; busy: boolean; onSend: (act: Json) => void; onCancel: () => void }) {
  const [method, setMethod] = useState(methods[0]!.id);
  // The commit the question was asked about: a refresh behind it must not swap in one nobody looked at.
  const [head] = useState<string>(item.headRefOid);
  const target = `#${item.number} into ${item.baseRefName}`;
  return <Form onCancel={onCancel} text={auto ? `Merge ${target} as soon as GitHub allows it?` : `Merge ${target}${warning ? ` even though: ${warning.toLowerCase()}` : ""}? This can't be undone.`}>
    <Choice label="How to merge" value={method} items={methods.map(({ id, label }) => [id, label])} onChange={setMethod} />
    <button className="main" disabled={busy} onClick={() => onSend({ do: auto ? "auto" : "merge", method, head })}>{busy ? "Working…" : auto ? "Merge when ready" : "Confirm merge"}</button>
  </Form>;
}

function ReviewForm({ verdict, id, head: now, busy, onSend, onCancel }: { verdict: "approve" | "changes"; id: string; head: string; busy: boolean; onSend: (act: Json, done: () => void) => void; onCancel: () => void }) {
  const [body, setBody] = useDraft(`review${id}`);
  const [head] = useState(now);
  const approve = verdict === "approve";
  return <form onSubmit={(event) => { event.preventDefault(); onSend({ do: "review", verdict, body, head }, () => { setBody(""); onCancel(); }); }}>
    <div className="ask">
      <Write focus label={approve ? "Say something with it (optional)" : "What should change?"} value={body} onChange={setBody} />
      <div className="bar"><button className="main" disabled={busy || (!approve && body.trim() === "")}>{busy ? "Sending…" : approve ? `Approve #${id}` : "Request changes"}</button><button type="button" onClick={onCancel}>Cancel</button></div>
    </div>
  </form>;
}

function Tabs<T extends string>({ value, items, onChange }: { value: T; items: [T, string, string][]; onChange: (value: T) => void }) {
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    const index = (items.findIndex(([id]) => id === value) + step + items.length) % items.length;
    onChange(items[index]![0]);
    (event.currentTarget.children[index] as HTMLElement).focus();
  };
  return <div className="tabs" role="tablist" onKeyDown={move}>{items.map(([id, label, count]) =>
    <button key={id} id={`tab-${id}`} role="tab" aria-selected={id === value} tabIndex={id === value ? 0 : -1} onClick={() => onChange(id)}>{label}{count && <span className="quiet"> {count}</span>}</button>)}</div>;
}

const SAID: Record<string, string> = { APPROVED: "approved", CHANGES_REQUESTED: "requested changes", DISMISSED: "left a review, since dismissed", PENDING: "has a review that isn't sent yet" };

function Talk({ item }: { item: Json }) {
  const more = item.threadCount - (item.threads?.length ?? 0);
  return <>
    <Said who={item.author} at={item.createdAt} body={item.body} base={item.url} empty="No description." />
    {conversation(item).map((entry) => entry.type === "comment"
      ? entry.comment.isMinimized
        ? <details key={entry.id} className="said"><summary className="quiet">Hidden comment by {login(entry.comment.author)}{entry.comment.minimizedReason ? ` (${words(entry.comment.minimizedReason)})` : ""}</summary><Markdown text={entry.comment.body} base={item.url} /></details>
        : <Said key={entry.id} who={entry.comment.author} at={entry.at} body={entry.comment.body} base={item.url} />
      : entry.type === "review"
        ? <Said key={entry.id} who={entry.review.author} at={entry.at} did={SAID[entry.review.state] ?? "reviewed"} tone={entry.review.state} body={entry.review.body} base={item.url}>
          {entry.threads.map((thread) => <Thread key={thread.id} thread={thread} base={item.url} />)}
        </Said>
        : <Thread key={entry.id} thread={entry.thread} base={item.url} />)}
    {more > 0 && <p className="quiet">{plural(more, "more review thread")} on <Link url={item.url}>GitHub</Link></p>}
  </>;
}

function Said({ who, at, did, tone, body, base, empty, children }: { who: Json; at: string; did?: string; tone?: string; body: string; base: string; empty?: string; children?: ReactNode }) {
  return <article className="said">
    <div className="who"><b>{login(who)}</b>{did && <span className={tone === "APPROVED" ? "add" : tone === "CHANGES_REQUESTED" ? "del" : ""}> {did}</span>} <span className="quiet" title={at}>{ago(at)}</span></div>
    {body?.trim() ? <Markdown text={body} base={base} /> : empty && <p className="quiet">{empty}</p>}
    {children}
  </article>;
}

function Thread({ thread, base }: { thread: Json; base: string }) {
  const { nodes, totalCount } = thread.comments;
  const line = thread.line ?? thread.originalLine;
  return <details className="thread" open={!thread.isResolved}>
    <summary><span className="path">{thread.path}{line ? `:${line}` : ""}</span>{(thread.isResolved || thread.isOutdated) && <span className="quiet"> {thread.isResolved ? "resolved" : "outdated"}</span>}</summary>
    {nodes.map((comment: Json) => <div key={comment.id}><div className="who"><b>{login(comment.author)}</b> <span className="quiet">{ago(comment.createdAt)}</span></div><Markdown text={comment.body} base={base} /></div>)}
    {totalCount > nodes.length && <p className="quiet">{plural(totalCount - nodes.length, "more reply").replace("replys", "replies")} on <Link url={base}>GitHub</Link></p>}
  </details>;
}

const GROUPS: [Result, string][] = [["failed", "Failed"], ["running", "Running"], ["passed", "Passed"], ["skipped", "Skipped"]];

function Checks({ checks, canRerun, busy, onRerun }: { checks: Check[]; canRerun: boolean; busy: boolean; onRerun: () => void }) {
  if (checks.length === 0) return <p className="quiet">No checks ran on this commit.</p>;
  return <>{GROUPS.map(([result, title]) => {
    const group = checks.filter((check) => check.result === result);
    return group.length > 0 && <section key={result} className="checks">
      <div className="bar"><h2>{title} <span className="quiet">{group.length}</span></h2>{result === "failed" && canRerun && group.some((check) => check.url.includes("/actions/runs/")) && <button disabled={busy} onClick={onRerun}>{busy ? "Starting…" : "Run failed again"}</button>}</div>
      {group.map((check, index) => <div key={index} className="check"><Dot result={result} /><Link url={check.url}>{check.group && <span className="quiet">{check.group} / </span>}{check.name}</Link><span className="quiet">{check.seconds !== null && result === "passed" ? lasted(check.seconds) : check.word}</span></div>)}
    </section>;
  })}</>;
}
