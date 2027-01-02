import { type ReactNode, useEffect, useRef, useState } from "react";

import { ask, tell } from "./bridge.ts";
import { Files } from "./files.tsx";
import { Icon, type IconName } from "./icons.tsx";
import {
  ago, type AgentAction, agentPrompt, type Check, checksOf, conversation, canDraft, canEdit, canReply, canResolve,
  canReviewers, canTriage, canUpdateBranch, canWrite, lasted, type Merge, mergeOf, mayComment, plural, reviewerChange, type Result, since, tally, words,
} from "./logic.ts";
import { Markdown, openUrl } from "./markdown.tsx";
import { Picker } from "./picker.tsx";
import { Avatar, IconButton, Labels, Link, login, Menu, type MenuItem, messageOf, Problem, Screen, Sheet, Skeleton, stateOf, useLeave, Write } from "./parts.tsx";

type Json = any;
type View = "files" | "checks" | "commits" | null;
type Open = "merge" | "auto" | "review" | "close" | "labels" | "assignees" | "reviews" | null;

// What was typed and not sent outlives leaving the page it was typed on.
const drafts = new Map<string, string>();
function useDraft(key: string): [string, (text: string) => void] {
  const [text, setText] = useState(drafts.get(key) ?? "");
  return [text, (next) => { drafts.set(key, next); setText(next); }];
}

const ICONS: Record<Result, IconName> = { failed: "fail", running: "running", passed: "done", skipped: "skipped" };
const Status = ({ result }: { result: Result }) => <span className={`status ${result}`}><Icon name={ICONS[result]} /></span>;

export function Detail({ kind, row, repo, onBack }: { kind: "pr" | "issue"; row: Json; repo: string; onBack: () => void }) {
  const number: number = row.number;
  const [item, setItem] = useState<Json>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [failed, setFailed] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<View>(null);
  const [sheet, setSheet] = useState<Open>(null);
  const [reply, setReply] = useDraft(`${kind}${number}`);
  const [composing, setComposing] = useState(false);
  const [editing, setEditing] = useState(false);
  const [choices, setChoices] = useState<Json | null>(null);
  const [choicesError, setChoicesError] = useState("");
  const [loadingChoices, setLoadingChoices] = useState(false);
  const choicesBusy = useRef(false);
  const newest = useRef(0);
  const acting = useRef(false);
  const [leaving, leave] = useLeave(onBack);
  const [viewLeaving, leaveView] = useLeave(() => setView(null));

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
  const loadChoices = async () => {
    if (choicesBusy.current) return;
    choicesBusy.current = true;
    setLoadingChoices(true);
    setChoicesError("");
    try {
      const answer = await ask("choices", { kind });
      setChoices(answer.choices ?? null);
    } catch (reason) {
      setChoicesError(messageOf(reason));
    } finally {
      choicesBusy.current = false;
      setLoadingChoices(false);
    }
  };
  useEffect(() => {
    void load();
    return () => { newest.current = -1; };
  }, []);
  useEffect(() => {
    if (item && canTriage(item.repo) && choices === null && !loadingChoices && choicesError === "") void loadChoices();
  }, [item, choices, loadingChoices, choicesError]);
  // GitHub works out whether a pull request can merge only once somebody asks.
  const unsure = item?.state === "OPEN" && item.mergeable === "UNKNOWN";
  const asked = useRef(0);
  useEffect(() => {
    if (!unsure || loading || asked.current >= 4) return;
    const timer = setTimeout(() => { asked.current++; void load(); }, 2500);
    return () => clearTimeout(timer);
  }, [unsure, loading]);
  // A note says its piece and goes; what went wrong stays.
  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(""), 4000);
    return () => clearTimeout(timer);
  }, [note]);
  useEffect(() => {
    const key = (event: globalThis.KeyboardEvent) => {
      const target = event.target as HTMLElement;
      // Menus and sheets close themselves.
      if (event.defaultPrevented || target.closest?.("dialog, [role=menu]")) return;
      const typing = target.matches?.("input, textarea, select");
      if (event.key === "Escape") { if (typing) target.blur(); else if (view) leaveView(); else leave(); }
      else if (event.key === "r" && !typing && !event.ctrlKey && !event.metaKey && !event.altKey) void load();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  /** Runs one change at a time. What went wrong stays up until the next try; `done` is told only when GitHub took it. */
  const change = async (type: "act" | "comment", fields: Json, done: () => void): Promise<boolean> => {
    if (acting.current) return false;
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
      return true;
    } catch (reason) {
      setFailed(messageOf(reason));
      return false;
    } finally {
      acting.current = false;
      setBusy(false);
    }
  };
  const act = (what: Json, done = () => setSheet(null)) => void change("act", { act: what }, done);
  const actOnly = (what: Json) => change("act", { act: what }, () => {});

  const shown = item ?? row;
  const pr = kind === "pr";
  const open = shown.state === "OPEN";
  const checks = item ? checksOf(item) : [];
  const summary = tally(checks);
  const bad = checks.filter((check) => check.result === "failed").length;
  const merge = item ? mergeOf(item) : null;
  const mine = item !== null && login(item.author) === item.viewer;
  const conflicts = pr && open && item !== null && (item.mergeable === "CONFLICTING" || item.mergeStateStatus === "DIRTY");
  const behind = pr && open && item !== null && item.mergeStateStatus === "BEHIND";
  const state = stateOf(kind, shown);
  const noun = pr ? "pull request" : "issue";
  const send = (action: AgentAction, thread?: Json) => tell({ type: "start", kind, item: { number, title: shown.title, url: shown.url }, prompt: agentPrompt(item ?? shown, action, thread) });
  const copy = () => { tell({ type: "copy", text: shown.url }); setNote("Link copied"); };
  const files: Json[] = item?.files ?? [];
  const adds = files.reduce((sum, file) => sum + (file.additions ?? 0), 0);
  const dels = files.reduce((sum, file) => sum + (file.deletions ?? 0), 0);
  const commits: Json[] = item?.commits ?? [];
  const conflictFix = conflicts && <button type="button" className="fix" aria-label="Send conflicts to agent" onClick={() => send("conflicts")}><Icon name="agent" />Fix with agent</button>;

  // The one thing to do next sits in the foot; what else may be done waits behind the arrow beside it.
  const primary: MenuItem[] = [];
  if (item && open && item.isDraft && canDraft(item)) primary.push({ id: "ready", label: "Mark ready", icon: "check", disabled: busy, run: () => act({ do: "draft", on: false, id: item.id }) });
  if (merge?.now && merge.methods.length > 0) primary.push({ id: "merge", label: "Merge", icon: "merged", run: () => setSheet("merge") });
  if (item && pr && open && !mine && mayComment(item)) primary.push({ id: "review", label: "Review", icon: "review", run: () => setSheet("review") });
  if (merge?.auto && merge.methods.length > 0) primary.push({ id: "auto", label: "Merge when ready", icon: "running", run: () => setSheet("auto") });
  if (item && open && item.autoMergeRequest && canWrite(item.repo)) primary.push({ id: "noauto", label: "Cancel auto-merge", icon: "close", disabled: busy, run: () => act({ do: "auto", method: null, head: item.headRefOid }) });
  if (item && behind && canUpdateBranch(item)) primary.push({ id: "update", label: "Update branch", icon: "refresh", disabled: busy, run: () => act({ do: "updateBranch", head: item.headRefOid }) });
  if (item && item.state === "CLOSED" && item.viewerCanReopen) primary.push({ id: "reopen", label: "Reopen", icon: pr ? "pr" : "issue", disabled: busy, run: () => act({ do: "reopen" }) });

  const more: MenuItem[] = [];
  if (item && canEdit(item)) more.push({ id: "edit", label: "Edit title and description", icon: "edit", run: () => setEditing(true) });
  if (item && canDraft(item) && !item.isDraft) more.push({ id: "draft", label: "Convert to draft", icon: "draft", disabled: busy, run: () => act({ do: "draft", on: true, id: item.id }) });
  if (item && open && item.viewerCanClose) more.push({ id: "close", label: `Close ${noun}`, icon: pr ? "closed" : "done", danger: true, run: () => setSheet("close") });
  more.push({ id: "refresh", label: "Refresh", icon: "refresh", disabled: loading, run: () => void load() });
  more.push({ id: "copy", label: "Copy link", icon: "link", run: copy });
  more.push({ id: "external", label: "Open on GitHub", icon: "external", run: () => openUrl(shown.url) });

  const top = <div className="bar">
    <IconButton icon="back" label="Back" onClick={leave} />
    <div className="where"><b>#{number}</b></div>
    {loading && item && <span className="spinner" role="status" aria-label="Refreshing" />}
    <Menu label="More actions" className="icon-button" items={more} button={<Icon name="more" />} />
  </div>;

  const [main, ...rest] = primary;
  // Merging over a failure stays possible, but isn't pushed forward.
  const loud = main?.id === "ready" || (main?.id === "merge" && merge?.tone !== "failed");
  const typing = composing || reply !== "";
  const foot = item && <footer className="foot">
    {failed && !sheet && <Problem text={failed} />}
    {note && <p className="notice" role="status"><Icon name="check" />{note}</p>}
    <div className={typing ? "compose typing" : "compose"}>
      {mayComment(item) ? <form onSubmit={(event) => { event.preventDefault(); if (reply.trim()) void change("comment", { body: reply }, () => { setReply(""); (document.activeElement as HTMLElement | null)?.blur(); }); }}
        onFocus={() => setComposing(true)} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setComposing(false); }}>
        <Write label="Write a comment" value={reply} onChange={setReply} rows={typing ? 4 : 1} />
        {typing && <button className="send" aria-label="Comment" title="Comment (Ctrl+Enter)" disabled={busy || reply.trim() === ""}>{busy ? <span className="spinner" /> : <Icon name="send" />}</button>}
      </form> : <p className="quiet locked">This conversation is locked.</p>}
      {!composing && main && <div className="split">
        <button type="button" className={loud ? "main" : ""} disabled={main.disabled} aria-haspopup={["merge", "review", "auto"].includes(main.id) ? "dialog" : undefined} onClick={main.run}>{busy && !sheet ? "Working…" : main.label}</button>
        {rest.length > 0 && <Menu label="More ways forward" className={loud ? "main arrow" : "arrow"} items={rest} button={<Icon name="down" />} />}
      </div>}
    </div>
  </footer>;

  const subtitle = view === "files" ? <span className="counts"><b className="add">+{adds}</b> <b className="del">−{dels}</b></span> : <span>#{number}</span>;
  const viewTitle = view === "files" ? "Files changed" : view === "checks" ? "Checks" : "Commits";

  return <>
    <Screen name={`${noun} ${number}`} pushed leaving={leaving} covered={view !== null} top={top} foot={foot}>
      <div className="head">
        <p className="from quiet">{repo}</p>
        <h1>{shown.title}</h1>
        <div className="standing">
          <span className={`state ${state.tone}`}><Icon name={state.icon} />{state.word}</span>
          {item && pr ? <span className="branches"><code title={item.baseRefName}>{item.baseRefName}</code><span aria-label="from">←</span><code title={item.headRefName}>{item.headRefName}</code></span>
            : <span className="quiet">{login(shown.author)}{item ? ` opened ${ago(item.createdAt)}` : ""}</span>}
        </div>
        <button type="button" className="start" onClick={() => tell({ type: "start", kind, item: { number, title: shown.title, url: shown.url } })}><Icon name="agent" />Start session</button>
      </div>
      {error && <Problem text={error} retry={() => void load()} />}
      {item === null ? !error && <Skeleton label={`Loading the ${noun}…`} rows={4} /> : <>
        <Said key="body" who={item.author} at={item.createdAt} body={item.body} base={item.url} empty="No description." fold />
        {pr && <Group title="Changes">
          <Tap icon={<Icon name="files" />} label={plural(files.length, "file") + " changed"} onClick={() => setView("files")}><span className="counts"><span className="add">+{adds}</span> <span className="del">−{dels}</span></span></Tap>
          {commits.length > 0 && <Tap icon={<Icon name="commit" />} label={plural(commits.length, "commit")} onClick={() => setView("commits")}>{ago(commits.at(-1).committedDate)}</Tap>}
        </Group>}
        {pr && <Group title="Status">
          <Tap icon={summary ? <Status result={summary.result} /> : <Status result="skipped" />} label="Checks" detail={summary?.text ?? "None ran on this commit"} onClick={summary ? () => setView("checks") : undefined} />
          {bad > 0 && open && <div className="tap-extra"><button type="button" className="fix" aria-label="Send failing checks to agent" onClick={() => send("checks")}><Icon name="agent" />Fix with agent</button></div>}
          <ReviewRow item={item} onClick={() => setSheet("reviews")} />
          {merge && <>
            <Tap icon={<Status result={merge.tone} />} label={merge.tone === "passed" ? "Ready to merge" : conflicts ? "Conflicts" : item.isDraft ? "Still a draft" : merge.now ? "Can merge, with problems" : "Can't merge yet"} detail={merge.tone === "passed" ? "No conflicts with the base branch" : item.isDraft && !conflicts ? "Mark it ready before it can merge" : merge.text} />
            {conflictFix && <div className="tap-extra">{conflictFix}</div>}
          </>}
        </Group>}
        <Properties item={item} open={setSheet} />
        <div className="talk">
          <Talk item={item} busy={busy} onAct={actOnly} onAgent={pr ? (thread) => send("review", thread) : undefined} />
        </div>
      </>}
    </Screen>

    {view && item && <Screen name={viewTitle} pushed leaving={viewLeaving}
      top={<div className="bar"><IconButton icon="back" label="Back" onClick={leaveView} /><div className="where"><b>{viewTitle}</b>{subtitle}</div></div>}
      foot={(failed || note || (view === "checks" && bad > 0)) && <footer className="foot">
        {failed && <Problem text={failed} />}
        {note && <p className="notice" role="status"><Icon name="check" />{note}</p>}
        {view === "checks" && bad > 0 && <div className="actions">
          {canWrite(item.repo) && checks.some((check) => check.result === "failed" && check.url.includes("/actions/runs/")) && <button type="button" disabled={busy} onClick={() => act({ do: "rerun", head: item.headRefOid })}><Icon name="refresh" />{busy ? "Starting…" : "Run failed again"}</button>}
          {pr && <button type="button" className="main" aria-label="Send failing checks to agent" onClick={() => send("checks")}><Icon name="agent" />Fix with agent</button>}
        </div>}
      </footer>}>
      {view === "files" ? <Files key={item.headRefOid} number={number} url={item.url} canComment={pr && mayComment(item)} head={item.headRefOid} busy={busy} onAct={actOnly} />
        : view === "checks" ? <Checks checks={checks} />
        : <Commits commits={commits} url={item.url} />}
    </Screen>}

    {editing && item && <Sheet title={`Edit ${noun}`} onClose={() => setEditing(false)}>
      <EditForm item={item} busy={busy} failed={failed} onCancel={() => setEditing(false)} onSend={async (fields) => {
        if (await change("act", { act: { do: "edit", ...fields } }, () => {})) setEditing(false);
      }} />
    </Sheet>}
    {item && sheet && <Sheet title={sheet === "merge" ? `Merge #${number} into ${item.baseRefName}` : sheet === "auto" ? `Merge #${number} when ready` : sheet === "review" ? `Review #${number}` : sheet === "close" ? `Close #${number}?` : sheet === "labels" ? "Labels" : sheet === "assignees" ? "Assignees" : "Reviews"} onClose={() => setSheet(null)}>
      {(sheet === "merge" || sheet === "auto") && merge && <MergeForm key={sheet} item={item} auto={sheet === "auto"} merge={merge} busy={busy} onCancel={() => setSheet(null)} onSend={act} />}
      {sheet === "review" && <ReviewForm id={`${number}`} head={item.headRefOid} busy={busy} onCancel={() => setSheet(null)} onSend={act} />}
      {sheet === "close" && <div className="form">
        <p>You can reopen it later.</p>
        <button type="button" disabled={busy} className="main wide" onClick={() => act({ do: "close" })}>{pr ? "Close pull request" : "Close as completed"}</button>
        {!pr && <button type="button" disabled={busy} className="wide" onClick={() => act({ do: "close", notPlanned: true })}>Close as not planned</button>}
        {/* Cancel has the focus, so a second Enter can't do what was only being asked about. */}
        <button type="button" className="wide plain" data-focus onClick={() => setSheet(null)}>Cancel</button>
      </div>}
      {(sheet === "labels" || sheet === "assignees" || sheet === "reviews") && <Pick what={sheet} item={item} choices={choices} failedChoices={choicesError} onRetry={() => void loadChoices()} busy={busy} onAct={actOnly} onClose={() => setSheet(null)} onReview={mine || !open || !mayComment(item) ? undefined : () => setSheet("review")} />}
      {failed && <Problem text={failed} />}
    </Sheet>}
  </>;
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return <section className="group" aria-label={title}><h2>{title}</h2>{children}</section>;
}

/** A row that opens something; without `onClick` it only tells. */
function Tap({ icon, label, detail, children, onClick, name }: { icon: ReactNode; label: string; detail?: ReactNode; children?: ReactNode; onClick?: () => void; name?: string }) {
  const inner = <>{icon}<span className="tap-text"><span>{label}</span>{detail && <small>{detail}</small>}</span>{children && <span className="tap-end">{children}</span>}{onClick && <Icon name="chevron" className="go" />}</>;
  return onClick ? <button type="button" className="tap" aria-label={name} onClick={onClick}>{inner}</button> : <div className="tap">{inner}</div>;
}

/** Each reviewer's last word, whoever was asked again left out. */
function verdicts(item: Json): [string, string][] {
  const last = new Map<string, string>();
  for (const review of item.reviews ?? []) if (review.state !== "COMMENTED" || !last.has(login(review.author))) last.set(login(review.author), review.state);
  for (const who of item.requested ?? []) last.delete(who);
  return [...last];
}

function ReviewRow({ item, onClick }: { item: Json; onClick: () => void }) {
  const done = verdicts(item);
  const asked: string[] = item.requested ?? [];
  const result: Result = item.reviewDecision === "CHANGES_REQUESTED" ? "failed" : item.reviewDecision === "APPROVED" ? "passed" : item.reviewDecision === "REVIEW_REQUIRED" || asked.length > 0 ? "running" : "skipped";
  const approved = done.filter(([, state]) => state === "APPROVED").length;
  const detail = item.reviewDecision === "CHANGES_REQUESTED" ? "Changes requested" : item.reviewDecision === "APPROVED" ? `Approved by ${plural(approved, "reviewer")}` : item.reviewDecision === "REVIEW_REQUIRED" ? "Review required" : asked.length > 0 ? `Waiting for ${asked.join(", ")}` : done.length > 0 ? plural(done.length, "review") : "No reviews yet";
  return <Tap icon={<Status result={result} />} label="Reviews" detail={detail} onClick={onClick} />;
}

function Properties({ item, open }: { item: Json; open: (what: Open) => void }) {
  const triage = canTriage(item.repo);
  const labels: Json[] = item.labels ?? [];
  const assignees: Json[] = item.assignees ?? [];
  if (!triage && labels.length === 0 && assignees.length === 0) return null;
  return <Group title="Details">
    {(labels.length > 0 || triage) && <Tap icon={<Icon name="tag" />} label="Labels" name={triage ? "Edit labels" : undefined} detail={labels.length > 0 ? <span className="chips"><Labels labels={labels} /></span> : "None"} onClick={triage ? () => open("labels") : undefined} />}
    {(assignees.length > 0 || triage) && <Tap icon={<Icon name="person" />} label="Assignees" name={triage ? "Edit assignees" : undefined} detail={assignees.length > 0 ? <span className="people">{assignees.map((user) => <span key={user.login} className="who"><Avatar small name={login(user)} />{login(user)}</span>)}</span> : "Nobody"} onClick={triage ? () => open("assignees") : undefined} />}
  </Group>;
}

const VERDICT: Record<string, [Result, string]> = { APPROVED: ["passed", "Approved"], CHANGES_REQUESTED: ["failed", "Requested changes"], COMMENTED: ["skipped", "Commented"], DISMISSED: ["skipped", "Dismissed"], PENDING: ["running", "Not sent yet"] };

/** What a sheet about labels, assignees or reviews holds. */
function Pick({ what, item, choices, failedChoices, onRetry, busy, onAct, onClose, onReview }: {
  what: "labels" | "assignees" | "reviews";
  item: Json;
  choices: Json | null;
  failedChoices: string;
  onRetry: () => void;
  busy: boolean;
  onAct: (act: Json) => Promise<boolean>;
  onClose: () => void;
  onReview?: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const people: { value: string; label: string }[] = (choices?.people ?? []).map((user: Json) => ({ value: user.login, label: user.login }));
  const wait = failedChoices ? <Problem text={failedChoices} retry={onRetry} /> : <Skeleton label="Loading choices…" rows={3} />;
  if (what === "labels") return choices ? <Picker label="Labels" options={(choices.labels ?? []).map((label: Json) => ({ value: label.name, label: label.name, color: label.color }))} selected={(item.labels ?? []).map((label: Json) => label.name)} busy={busy} onCancel={onClose} onCommit={(names) => onAct({ do: "labels", names })} /> : wait;
  if (what === "assignees") return choices ? <Picker label="Assignees" options={people} selected={(item.assignees ?? []).map((user: Json) => user.login)} busy={busy} onCancel={onClose} onCommit={(logins) => onAct({ do: "assignees", logins })} /> : wait;

  const requested: string[] = item.requested ?? [];
  const author = item.author?.login ? String(item.author.login).replace(/^app\//, "") : "";
  const chosen = requested.filter((who) => people.some((person) => person.value === who));
  if (asking) return choices ? <Picker label="Reviewers" options={people.filter((person) => person.value !== author)} selected={chosen} busy={busy} onCancel={() => setAsking(false)} onCommit={(next) => {
    const change = reviewerChange(chosen, next);
    if (change.add.length === 0 && change.remove.length === 0) return Promise.resolve(true);
    return onAct({ do: "reviewers", ...change });
  }} /> : wait;
  const done = verdicts(item);
  return <div className="form">
    {done.length + requested.length === 0 && <p className="quiet">Nobody has reviewed this yet.</p>}
    <ul className="reviewers">
      {done.map(([who, state]) => <li key={who}><Avatar name={who} /><span>{who}</span><span className={`status ${VERDICT[state]?.[0] ?? "skipped"}`}>{VERDICT[state]?.[1] ?? words(state)}</span></li>)}
      {requested.map((who) => <li key={who}><Avatar name={who} /><span>{who}</span><span className="status running">Requested</span></li>)}
    </ul>
    {onReview && <button type="button" className="main wide" onClick={onReview}><Icon name="review" />Add your review</button>}
    {canReviewers(item) && <button type="button" className="wide" aria-label="Edit reviewers" onClick={() => setAsking(true)}><Icon name="person" />Request reviewers</button>}
  </div>;
}

function EditForm({ item, busy, failed, onCancel, onSend }: {
  item: Json;
  busy: boolean;
  failed: string;
  onCancel: () => void;
  onSend: (fields: { title: string; body: string }) => Promise<void>;
}) {
  const [title, setTitle] = useState(String(item.title ?? ""));
  const [body, setBody] = useState(String(item.body ?? ""));
  const changed = title.trim() !== String(item.title ?? "").trim() || body !== String(item.body ?? "");
  return <form className="form" onSubmit={(event) => { event.preventDefault(); if (changed && title.trim() !== "") void onSend({ title, body }); }}>
    <label className="field"><span>Title</span><input aria-label="Title" data-focus value={title} onChange={(event) => setTitle(event.target.value)} /></label>
    <div className="field"><span>Body</span><Write label="Body" value={body} onChange={setBody} rows={8} /></div>
    {failed && <Problem text={failed} />}
    <div className="actions">
      <button className="main" disabled={busy || !changed || title.trim() === ""}>{busy ? "Saving…" : "Save"}</button>
      <button type="button" onClick={onCancel}>Cancel</button>
    </div>
  </form>;
}

const METHODS: Record<string, string> = { squash: "All commits become one on the base branch", merge: "Keeps every commit, joined by a merge commit", rebase: "Replays each commit on the base branch" };

function MergeForm({ item, auto, merge, busy, onSend, onCancel }: { item: Json; auto: boolean; merge: Merge; busy: boolean; onSend: (act: Json) => void; onCancel: () => void }) {
  const [method, setMethod] = useState(merge.methods[0]!.id);
  // The commit the question was asked about: a refresh behind it must not swap in one nobody looked at.
  const [head] = useState<string>(item.headRefOid);
  const label = merge.methods.find((each) => each.id === method)?.label ?? "";
  return <div className="form">
    <p>{auto ? "GitHub merges this as soon as it allows it." : merge.tone === "failed" ? <span className="status failed"><Icon name="warning" />Merge even though: {merge.text.toLowerCase()}? This can't be undone.</span> : "This can't be undone."}</p>
    <div className="radios" role="radiogroup" aria-label="How to merge">
      {merge.methods.map((each) => <label key={each.id}><input type="radio" name="method" checked={method === each.id} onChange={() => setMethod(each.id)} /><span><b>{each.label}</b><small>{METHODS[each.id]}</small></span></label>)}
    </div>
    <button type="button" className="main wide" disabled={busy} onClick={() => onSend({ do: auto ? "auto" : "merge", method, head })}>{busy ? "Working…" : auto ? "Merge when ready" : method === "merge" ? "Confirm merge" : `Confirm ${label.toLowerCase()} and merge`}</button>
    <button type="button" className="wide plain" data-focus onClick={onCancel}>Cancel</button>
  </div>;
}

function ReviewForm({ id, head: now, busy, onSend, onCancel }: { id: string; head: string; busy: boolean; onSend: (act: Json, done: () => void) => void; onCancel: () => void }) {
  const [body, setBody] = useDraft(`review${id}`);
  const [head] = useState(now);
  const [verdict, setVerdict] = useState<"approve" | "changes">("approve");
  const approve = verdict === "approve";
  return <form className="form" onSubmit={(event) => { event.preventDefault(); onSend({ do: "review", verdict, body, head }, () => { setBody(""); onCancel(); }); }}>
    <div className="radios" role="radiogroup" aria-label="Verdict">
      <label><input type="radio" name="verdict" checked={approve} onChange={() => setVerdict("approve")} /><span><b>Approve</b><small>Ready to be merged</small></span></label>
      <label><input type="radio" name="verdict" checked={!approve} onChange={() => setVerdict("changes")} /><span><b>Request changes</b><small>Say what has to change first</small></span></label>
    </div>
    <Write label={approve ? "Say something with it (optional)" : "What should change?"} value={body} onChange={setBody} rows={4} />
    <button className="main wide" disabled={busy || (!approve && body.trim() === "")}>{busy ? "Sending…" : approve ? `Approve #${id}` : "Request changes"}</button>
  </form>;
}

const SAID: Record<string, string> = { APPROVED: "approved these changes", CHANGES_REQUESTED: "requested changes", DISMISSED: "left a review, since dismissed", PENDING: "has a review that isn't sent yet" };

function Talk({ item, busy, onAct, onAgent }: { item: Json; busy: boolean; onAct: (act: Json) => Promise<boolean>; onAgent?: (thread: Json) => void }) {
  const more = item.threadCount - (item.threads?.length ?? 0);
  const thread = (each: Json) => <Thread key={each.id} thread={each} base={item.url} busy={busy} onAct={onAct} onAgent={onAgent} />;
  return <>
    {conversation(item).map((entry) => {
      if (entry.type === "thread") return thread(entry.thread);
      if (entry.type === "comment") {
        const comment = entry.comment;
        return comment.isMinimized
          ? <details key={entry.id} className="hidden-comment"><summary>Hidden comment by {login(comment.author)}{comment.minimizedReason ? ` (${words(comment.minimizedReason)})` : ""}</summary><Markdown text={comment.body} base={item.url} /></details>
          : <Said key={entry.id} who={comment.author} at={entry.at} body={comment.body} base={item.url} />;
      }
      const { review } = entry;
      const [result] = VERDICT[review.state] ?? ["skipped"];
      return <div key={entry.id} className="review">
        <p className="event"><span className={`status ${result}`}><Icon name={review.state === "APPROVED" ? "done" : review.state === "CHANGES_REQUESTED" ? "fail" : "review"} /></span><span><b>{login(review.author)}</b> {SAID[review.state] ?? "reviewed"} <time className="quiet" title={entry.at}>{entry.at && since(entry.at)}</time></span></p>
        {review.body?.trim() && <div className="card"><Markdown text={review.body} base={item.url} /></div>}
        {entry.threads.map(thread)}
      </div>;
    })}
    {more > 0 && <p className="quiet">{plural(more, "more review thread")} on <Link url={item.url}>GitHub</Link></p>}
  </>;
}

/** One person's words. A long description starts folded, as the rows under it matter too. */
function Said({ who, at, body, base, empty, fold }: { who: Json; at: string; body: string; base: string; empty?: string; fold?: boolean }) {
  const [long, setLong] = useState(false);
  const [all, setAll] = useState(false);
  const words = useRef<HTMLDivElement>(null);
  // By what shows, not by how much was written: folded-away sections take no room until opened.
  useEffect(() => {
    if (!fold || !words.current) return;
    const watch = new ResizeObserver(([entry]) => setLong(entry!.contentRect.height > 240));
    watch.observe(words.current);
    return () => watch.disconnect();
  }, [fold]);
  return <article className="said">
    <div className="by"><Avatar name={login(who)} /><b>{login(who)}</b><time className="quiet" title={at}>{ago(at)}</time></div>
    <div className={long && !all ? "folded" : undefined}><div ref={words}>{body?.trim() ? <Markdown text={body} base={base} /> : empty && <p className="quiet">{empty}</p>}</div></div>
    {long && <button type="button" className="read-more" aria-expanded={all} onClick={() => setAll(!all)}><Icon name="down" />{all ? "Show less" : "Read more"}</button>}
  </article>;
}

function Thread({ thread, base, busy, onAct, onAgent }: {
  thread: Json;
  base: string;
  busy: boolean;
  onAct: (act: Json) => Promise<boolean>;
  onAgent?: (thread: Json) => void;
}) {
  const { nodes, totalCount } = thread.comments;
  const [replying, setReplying] = useState(false);
  const [reply, setReply] = useState("");
  const line = thread.line ?? thread.originalLine;
  const send = async () => {
    if (reply.trim() === "") return;
    if (await onAct({ do: "reply", thread: thread.id, body: reply })) { setReply(""); setReplying(false); }
  };
  return <details className="thread" open={!thread.isResolved}>
    <summary><Icon name="chevron" /><span className="path">{thread.path}{line ? `:${line}` : ""}</span>{(thread.isResolved || thread.isOutdated) && <span className="tag">{thread.isResolved ? "Resolved" : "Outdated"}</span>}</summary>
    {nodes.map((comment: Json) => <div key={comment.id} className="reply"><div className="by"><Avatar small name={login(comment.author)} /><b>{login(comment.author)}</b><time className="quiet">{ago(comment.createdAt)}</time></div><Markdown text={comment.body} base={base} /></div>)}
    {totalCount > nodes.length && <p className="quiet reply">{totalCount - nodes.length === 1 ? "1 more reply" : `${totalCount - nodes.length} more replies`} on <Link url={base}>GitHub</Link></p>}
    {(canReply(thread) || canResolve(thread) || onAgent) && !replying && <div className="thread-actions">
      {canReply(thread) && <button type="button" onClick={() => setReplying(true)}>Reply</button>}
      {canResolve(thread) && <button type="button" disabled={busy} onClick={() => void onAct({ do: "resolve", thread: thread.id, on: !thread.isResolved })}>{thread.isResolved ? "Unresolve" : "Resolve"}</button>}
      {onAgent && <button type="button" className="to-agent" aria-label="Send review comment to agent" onClick={() => onAgent(thread)}><Icon name="agent" />Send to agent</button>}
    </div>}
    {replying && canReply(thread) && <form className="thread-reply" onSubmit={(event) => { event.preventDefault(); void send(); }}>
      <Write focus label="Reply" value={reply} onChange={setReply} rows={3} />
      <div className="actions">
        <button className="main" disabled={busy || reply.trim() === ""}>{busy ? "Sending…" : "Reply"}</button>
        <button type="button" onClick={() => { setReplying(false); setReply(""); }}>Cancel</button>
      </div>
    </form>}
  </details>;
}

const GROUPS: [Result, string][] = [["failed", "Failed"], ["running", "Running"], ["passed", "Passed"], ["skipped", "Skipped"]];

function Checks({ checks }: { checks: Check[] }) {
  return <>{GROUPS.map(([result, title]) => {
    const group = checks.filter((check) => check.result === result);
    return group.length > 0 && <Group key={result} title={`${title} · ${group.length}`}>
      {group.map((check, index) => {
        const inner = <><Status result={result} /><span className="tap-text"><span>{check.name}</span><small>{[check.group, check.seconds !== null && result === "passed" ? lasted(check.seconds) : check.word].filter(Boolean).join(" · ")}</small></span></>;
        return /^https?:/.test(check.url) ? <Link key={index} url={check.url} className="tap">{inner}<Icon name="external" className="go" /></Link> : <div key={index} className="tap">{inner}</div>;
      })}
    </Group>;
  })}</>;
}

function Commits({ commits, url }: { commits: Json[]; url: string }) {
  return <div className="group">{[...commits].reverse().map((commit) => {
    const who = commit.authors?.[0]?.login || commit.authors?.[0]?.name || "ghost";
    return <Link key={commit.oid} url={`${url}/commits/${commit.oid}`} className="tap">
      <Avatar name={who} />
      <span className="tap-text"><span>{commit.messageHeadline}</span><small>{who} · {ago(commit.committedDate)}</small></span>
      <code className="tap-end">{String(commit.oid).slice(0, 7)}</code>
    </Link>;
  })}</div>;
}
