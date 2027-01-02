import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

import { ask, connect } from "./bridge.ts";
import { Detail } from "./detail.tsx";
import { Icon } from "./icons.tsx";
import { canCreateIssue, canCreatePr, checksOf, type Filters, plural, searchOf, since, type Sort, tally } from "./logic.ts";
import { Avatar, Blank, IconButton, Labels, login, Menu, type MenuItem, messageOf, Problem, Screen, Skeleton, stateOf, useLeave, Write } from "./parts.tsx";
import css from "./style.css";

type Json = any;
type Kind = "pr" | "issue";
type State = "open" | "closed" | "merged" | "all";
interface Wanted extends Filters { kind: Kind; state: State; limit: number }

const SORTS: [Sort, string][] = [["newest", "Newest"], ["updated", "Recently updated"], ["comments", "Most commented"]];
const FIRST: Wanted = { kind: "pr", state: "open", search: "", author: "", label: "", sort: "newest", limit: 40 };

/** The app's colors as variables. The page works out light or dark from the background, for the ones it isn't told. */
function paint(colors: Record<string, string>, font?: string): void {
  const root = document.documentElement;
  if (font) root.style.setProperty("--sans", JSON.stringify(font));
  for (const [name, value] of Object.entries(colors)) if (/^#[0-9a-f]{6,8}$/i.test(value)) root.style.setProperty(`--${name}`, value);
  const [r, g, b] = [1, 3, 5].map((at) => parseInt((colors.base ?? "#000000").slice(at, at + 2), 16));
  root.dataset.theme = r! * 0.3 + g! * 0.59 + b! * 0.11 < 128 ? "dark" : "light";
}

function App() {
  const [wanted, setWanted] = useState<Wanted>(FIRST);
  const [typed, setTyped] = useState("");
  const [searching, setSearching] = useState(false);
  const [rows, setRows] = useState<Json[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [open, setOpen] = useState<Json>(null);
  const [choices, setChoices] = useState<Json | null>(null);
  const [creating, setCreating] = useState(false);
  const newest = useRef(0);
  const choicesTurn = useRef(0);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => connect((message) => {
    if (message.type === "colors") return paint(message.colors, message.font);
    // The first rows come unasked; once something else was asked for they are of no use.
    if (newest.current > 0) return;
    if (message.type === "rows") { setRows(message.rows); setError(""); setLoading(false); }
    else if (message.type === "error") { setError(message.text); setLoading(false); }
  }), []);

  const loadChoices = (kind: Kind) => {
    const turn = ++choicesTurn.current;
    ask("choices", { kind }).then((answer) => { if (turn === choicesTurn.current) setChoices(answer.choices); }, () => {});
  };
  useEffect(() => { setChoices(null); setCreating(false); loadChoices(wanted.kind); }, [wanted.kind]);

  const load = async (next: Wanted) => {
    const turn = ++newest.current;
    if (next.kind !== wanted.kind || next.state !== wanted.state || searchOf(next) !== searchOf(wanted)) setRows(null);
    setWanted(next);
    setLoading(true);
    setError("");
    try {
      const answer = await ask("list", { kind: next.kind, state: next.state, limit: next.limit, search: searchOf(next) });
      if (turn === newest.current) setRows(answer.rows);
    } catch (reason) {
      if (turn === newest.current) setError(messageOf(reason));
    }
    if (turn === newest.current) setLoading(false);
  };
  const filter = (change: Partial<Wanted>) => void load({ ...wanted, ...change, limit: 40 });
  const refresh = () => { void load(wanted); if (!choices) loadChoices(wanted.kind); };
  const showSearch = () => { setSearching(true); setTimeout(() => search.current?.focus()); };
  const hideSearch = () => { setSearching(false); setTyped(""); if (wanted.search) filter({ search: "" }); };

  useEffect(() => {
    if (open || creating) return;
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || (event.target as Element).matches?.("input, textarea, select, [role^=menuitem]") || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "/") { event.preventDefault(); showSearch(); }
      else if (event.key === "r") refresh();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [open, creating, wanted, choices]);

  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowDown" || event.key === "j" ? 1 : event.key === "ArrowUp" || event.key === "k" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const all = [...event.currentTarget.querySelectorAll<HTMLElement>(".row")];
    all[all.indexOf(document.activeElement as HTMLElement) + step]?.focus();
  };

  const pr = wanted.kind === "pr";
  const noun = pr ? "pull requests" : "issues";
  const repo = choices?.repo;
  const address = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+)\//.exec(rows?.[0]?.url ?? "");
  const owner: string = repo?.owner ?? address?.[1] ?? "";
  const name: string = repo?.name ?? address?.[2] ?? "";
  const allowedCreate = choices !== null && (pr ? canCreatePr(repo) : canCreateIssue(repo));
  const states: [State, string][] = [["open", "Open"], ["closed", "Closed"], ...(pr ? [["merged", "Merged"] as [State, string]] : []), ["all", "All"]];
  // An app's account is searched for as `app/name`, which is how the list names it.
  const people: string[] = [...new Set<string>([...(rows ?? []).map((row) => row.author?.login ?? ""), ...(choices?.people ?? []).map((user: Json) => user.login)])].filter(Boolean).sort((a, b) => a.localeCompare(b));
  const filtered = Boolean(wanted.search || wanted.author || wanted.label);
  const clear = () => { setTyped(""); setSearching(false); filter({ search: "", author: "", label: "" }); };
  const authorItems: MenuItem[] = [
    { id: "", label: "Anyone", checked: wanted.author === "", run: () => filter({ author: "" }) },
    { id: "@me", label: "Me", checked: wanted.author === "@me", run: () => filter({ author: "@me" }) },
    ...people.map((each) => ({ id: each, label: login({ login: each }), lead: <Avatar small name={login({ login: each })} />, checked: wanted.author === each, run: () => filter({ author: each }) })),
  ];
  const labelItems: MenuItem[] = [
    { id: "", label: "Any label", checked: wanted.label === "", run: () => filter({ label: "" }) },
    ...(choices?.labels ?? []).map((label: Json) => ({ id: label.name, label: label.name, lead: <span className="label-dot" style={{ background: `#${label.color}` }} />, checked: wanted.label === label.name, run: () => filter({ label: label.name }) })),
  ];
  const pill = (label: string, shown: string, active: boolean, items: MenuItem[]) =>
    <Menu label={label} className={active ? "pill active" : "pill"} items={items} button={<><span>{shown}</span><Icon name="down" /></>} />;

  const top = <>
    <div className="bar">
      {searching ? <form className="search" role="search" onSubmit={(event) => { event.preventDefault(); filter({ search: typed.trim() }); }}>
        <Icon name="search" />
        <input ref={search} aria-label={`Search ${noun}`} value={typed} placeholder={`Search ${noun}`} onChange={(event) => { setTyped(event.target.value); if (event.target.value === "" && wanted.search) filter({ search: "" }); }}
          onKeyDown={(event) => { if (event.key === "ArrowDown") { event.preventDefault(); list.current?.querySelector<HTMLElement>(".row")?.focus(); } else if (event.key === "Escape") hideSearch(); }} />
        <IconButton icon="close" label="Close search" onClick={hideSearch} />
      </form> : <>
        <h1 className="repo">{name ? <><span className="quiet">{owner} / </span>{name}</> : "GitHub"}</h1>
        <IconButton icon="search" label="Search" onClick={showSearch} />
        {allowedCreate && <IconButton icon="plus" label={pr ? "New pull request" : "New issue"} onClick={() => { setNote(""); setCreating(true); }} />}
        <IconButton icon="refresh" label="Refresh" spin={loading} disabled={loading} onClick={refresh} />
      </>}
    </div>
    <div className="tabs" role="tablist" aria-label="What to list" onKeyDown={(event) => { if (event.key === "ArrowRight" || event.key === "ArrowLeft") { const other = pr ? "issue" : "pr"; (event.currentTarget.children[pr ? 1 : 0] as HTMLElement).focus(); filter({ kind: other, state: other === "issue" && wanted.state === "merged" ? "closed" : wanted.state }); } }}>
      {([["pr", "Pull requests"], ["issue", "Issues"]] as const).map(([id, text]) => <button key={id} type="button" role="tab" aria-selected={wanted.kind === id} tabIndex={wanted.kind === id ? 0 : -1} onClick={() => filter({ kind: id, state: id === "issue" && wanted.state === "merged" ? "closed" : wanted.state })}>{text}</button>)}
    </div>
    <div className="pills">
      {pill("State", states.find(([id]) => id === wanted.state)![1], true, states.map(([id, label]) => ({ id, label, checked: wanted.state === id, run: () => filter({ state: id }) })))}
      {pill("Author", wanted.author === "@me" ? "Mine" : wanted.author ? login({ login: wanted.author }) : "Author", wanted.author !== "", authorItems)}
      {pill("Label", wanted.label || "Label", wanted.label !== "", labelItems)}
      {pill("Sort", wanted.sort === "newest" ? "Sort" : SORTS.find(([id]) => id === wanted.sort)![1], wanted.sort !== "newest", SORTS.map(([id, label]) => ({ id, label, checked: wanted.sort === id, run: () => filter({ sort: id }) })))}
    </div>
  </>;

  return (
    <>
      <Screen name="List" covered={open !== null || creating} top={top}>
        {note && <p className="notice" role="status"><Icon name="check" />{note}</p>}
        {error && (rows === null ? <Blank icon="warning" title={`Couldn't load ${noun}`}><p role="alert">{error}</p><button type="button" className="main" onClick={refresh}>Try again</button></Blank> : <Problem text={error} retry={refresh} />)}
        {rows === null ? !error && <Skeleton label={`Loading ${noun}…`} />
          : rows.length === 0 ? <Blank icon={pr ? "pr" : "issue"} title={filtered ? `No ${noun} match` : wanted.state === "all" ? `No ${noun} yet` : `No ${wanted.state} ${noun}`}>
            {filtered ? <button type="button" onClick={clear}>Clear filters</button> : <>
              <p>{wanted.state === "open" ? "You're all caught up." : "Nothing here."}</p>
              {allowedCreate && <button type="button" onClick={() => setCreating(true)}>{pr ? "New pull request" : "New issue"}</button>}
            </>}
          </Blank>
          : <div className="results" ref={list} onKeyDown={move}>
            {rows.map((row) => <Row key={row.number} kind={wanted.kind} row={row} repo={name ? `${owner}/${name}` : ""} onOpen={() => setOpen(row)} />)}
            {rows.length >= wanted.limit && wanted.limit < 200 && <button type="button" className="more" disabled={loading} onClick={() => void load({ ...wanted, limit: wanted.limit + 80 })}>{loading ? "Loading…" : "Show more"}</button>}
          </div>}
      </Screen>
      {open && <Detail key={open.number} kind={wanted.kind} row={open} repo={name ? `${owner}/${name}` : ""} onBack={() => { setOpen(null); void load(wanted); }} />}
      {creating && choices && <Create key={wanted.kind} kind={wanted.kind} choices={choices} onClose={() => setCreating(false)} onCreated={(text) => { setNote(text); setCreating(false); void load(wanted); }} />}
    </>
  );
}

const CHECKS = { failed: "fail", running: "running", passed: "done", skipped: "skipped" } as const;

function Row({ kind, row, repo, onOpen }: { kind: Kind; row: Json; repo: string; onOpen: () => void }) {
  const state = stateOf(kind, row);
  const checks = tally(checksOf(row));
  return <button type="button" className="row" data-number={row.number} onClick={onOpen}>
    <Icon name={state.icon} className={`mark ${state.tone}`} />
    <span className="sr">{state.word}</span>
    <span className="from"><span className="clip">{repo} #{row.number}</span><time dateTime={row.updatedAt}>{since(row.updatedAt)}</time></span>
    <span className="title">{row.title}</span>
    <span className="meta">
      <span className="who"><Avatar small name={login(row.author)} />{login(row.author)}</span>
      {checks && <span className={`status ${checks.result}`} title={`Checks: ${checks.text}`}><Icon name={CHECKS[checks.result]} /><span className="sr">Checks: {checks.text}</span></span>}
      {row.reviewDecision === "APPROVED" && <span className="status passed"><Icon name="check" />Approved</span>}
      {row.reviewDecision === "CHANGES_REQUESTED" && <span className="status failed"><Icon name="changes" />Changes</span>}
      {row.commentCount > 0 && <span className="status" title={plural(row.commentCount, "comment")}><Icon name="comment" />{row.commentCount}<span className="sr"> comments</span></span>}
    </span>
    {row.labels?.length > 0 && <span className="chips"><Labels labels={row.labels} /></span>}
  </button>;
}

function Create({ kind, choices, onClose, onCreated }: { kind: Kind; choices: Json; onClose: () => void; onCreated: (text: string) => void }) {
  const branches: string[] = choices?.branches ?? [];
  const fallback = String(choices?.repo?.defaultBranch || branches[0] || "");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [head, setHead] = useState(branches.find((name) => name !== fallback) ?? branches[0] ?? "");
  const [base, setBase] = useState(fallback);
  const [draft, setDraft] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState("");
  const writing = useRef(false);
  const [leaving, leave] = useLeave(onClose);
  const ready = title.trim() !== "" && !busy && (kind === "issue" || (head !== "" && base !== "" && head !== base));
  const heading = kind === "pr" ? "New pull request" : "New issue";
  const submit = async () => {
    if (!ready || writing.current) return;
    writing.current = true;
    setBusy(true);
    setFailed("");
    try {
      const answer = await ask("act", { kind, number: 0, act: kind === "issue" ? { do: "create", title, body } : { do: "create", title, body, head, base, draft } });
      onCreated(answer.text ?? "");
    } catch (reason) {
      setFailed(messageOf(reason));
    } finally {
      writing.current = false;
      setBusy(false);
    }
  };
  useEffect(() => {
    const key = (event: globalThis.KeyboardEvent) => {
      const target = event.target as HTMLElement;
      // The first Escape only leaves the field, so one press can't throw away what was written.
      if (event.key === "Escape") { if (target.matches?.("input, textarea, select")) target.blur(); else if (!busy) leave(); }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  return <Screen name={heading} pushed leaving={leaving}
    top={<div className="bar"><IconButton icon="back" label="Back" onClick={leave} disabled={busy} /><h1>{heading}</h1></div>}
    foot={<footer className="foot"><button className="main wide" form="create" disabled={!ready}>{busy ? "Creating…" : kind === "pr" ? "Create pull request" : "Create issue"}</button></footer>}>
    <form id="create" className="create" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      {kind === "pr" && <div className="pair">
        <label className="field"><span>From branch</span><select value={head} onChange={(event) => setHead(event.target.value)}>
          {branches.map((name) => <option key={name} value={name}>{name}</option>)}
        </select></label>
        <label className="field"><span>Into branch</span><select value={base} onChange={(event) => setBase(event.target.value)}>
          {branches.map((name) => <option key={name} value={name}>{name}</option>)}
        </select></label>
      </div>}
      {kind === "pr" && branches.length > 0 && head === base && <p className="quiet">Choose two different branches.</p>}
      <label className="field"><span>Title</span><input aria-label="Title" value={title} autoFocus onChange={(event) => setTitle(event.target.value)} /></label>
      <div className="field"><span>Description</span><Write label="Description" value={body} onChange={setBody} rows={8} /></div>
      {kind === "pr" && <label className="check-box"><input type="checkbox" checked={draft} onChange={(event) => setDraft(event.target.checked)} /> Create as draft</label>}
      {failed && <Problem text={failed} />}
    </form>
  </Screen>;
}

const style = document.createElement("style");
style.textContent = css;
document.head.append(style);
createRoot(document.getElementById("root")!).render(<App />);
