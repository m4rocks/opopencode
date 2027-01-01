import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

import { ask, connect } from "./bridge.ts";
import { Detail } from "./detail.tsx";
import { ago, words } from "./logic.ts";
import { Choice, Labels, Loading, login, messageOf, Problem } from "./parts.tsx";
import css from "./style.css";

type Json = any;
interface Wanted { kind: "pr" | "issue"; state: "open" | "closed" | "merged" | "all"; search: string; limit: number }

/** The app's colors as variables. The page works out light or dark from the background, for the ones it isn't told. */
function paint(colors: Record<string, string>): void {
  const root = document.documentElement;
  for (const [name, value] of Object.entries(colors)) if (/^#[0-9a-f]{6,8}$/i.test(value)) root.style.setProperty(`--${name}`, value);
  const [r, g, b] = [1, 3, 5].map((at) => parseInt((colors.base ?? "#000000").slice(at, at + 2), 16));
  root.dataset.theme = r! * 0.3 + g! * 0.59 + b! * 0.11 < 128 ? "dark" : "light";
}

function App() {
  const [wanted, setWanted] = useState<Wanted>({ kind: "pr", state: "open", search: "", limit: 40 });
  const [typed, setTyped] = useState("");
  const [rows, setRows] = useState<Json[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<Json>(null);
  const newest = useRef(0);
  const back = useRef<{ number: number; top: number } | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => connect((message) => {
    if (message.type === "colors") return paint(message.colors);
    // The first rows come unasked; once something else was asked for they are of no use.
    if (newest.current > 0) return;
    if (message.type === "rows") { setRows(message.rows); setError(""); setLoading(false); }
    else if (message.type === "error") { setError(message.text); setLoading(false); }
  }), []);

  const load = async (next: Wanted) => {
    const turn = ++newest.current;
    if (next.kind !== wanted.kind || next.state !== wanted.state || next.search !== wanted.search) setRows(null);
    setWanted(next);
    setLoading(true);
    setError("");
    try {
      const answer = await ask("list", next);
      if (turn === newest.current) setRows(answer.rows);
    } catch (reason) {
      if (turn === newest.current) setError(messageOf(reason));
    }
    if (turn === newest.current) setLoading(false);
  };

  useEffect(() => {
    if (open) return;
    const key = (event: globalThis.KeyboardEvent) => {
      if ((event.target as Element).matches?.("input, textarea") || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "/") { event.preventDefault(); search.current?.focus(); }
      else if (event.key === "r") void load(wanted);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [open, wanted]);
  useLayoutEffect(() => {
    if (open) window.scrollTo(0, 0);
    else if (back.current) {
      window.scrollTo(0, back.current.top);
      list.current?.querySelector<HTMLElement>(`[data-number="${back.current.number}"]`)?.focus({ preventScroll: true });
    }
  }, [open]);
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowDown" || event.key === "j" ? 1 : event.key === "ArrowUp" || event.key === "k" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const all = [...event.currentTarget.querySelectorAll<HTMLElement>(".row")];
    all[all.indexOf(document.activeElement as HTMLElement) + step]?.focus();
  };

  if (open) return <Detail kind={wanted.kind} row={open} onBack={() => { setOpen(null); void load(wanted); }} />;
  const noun = wanted.kind === "pr" ? "pull requests" : "issues";
  const states: [Wanted["state"], string][] = [["open", "Open"], ["closed", "Closed"], ...(wanted.kind === "pr" ? [["merged", "Merged"] as [Wanted["state"], string]] : []), ["all", "All"]];
  return (
    <main>
      <div className="bar">
        <Choice label="What to list" value={wanted.kind} items={[["pr", "Pull requests"], ["issue", "Issues"]]} onChange={(kind) => void load({ ...wanted, kind, state: kind === "issue" && wanted.state === "merged" ? "closed" : wanted.state, limit: 40 })} />
        <span className="grow" />
        <button disabled={loading} onClick={() => void load(wanted)}>{loading && rows ? "Refreshing…" : "Refresh"}</button>
      </div>
      <div className="bar filters">
        <Choice label="State" value={wanted.state} items={states} onChange={(state) => void load({ ...wanted, state, limit: 40 })} />
        <form className="grow" role="search" onSubmit={(event) => { event.preventDefault(); void load({ ...wanted, search: typed.trim(), limit: 40 }); }}>
          <input ref={search} aria-label={`Search ${noun}`} value={typed} placeholder="Search" onChange={(event) => { setTyped(event.target.value); if (event.target.value === "" && wanted.search) void load({ ...wanted, search: "", limit: 40 }); }}
            onKeyDown={(event) => { if (event.key === "ArrowDown") list.current?.querySelector<HTMLElement>(".row")?.focus(); }} />
        </form>
      </div>
      {error && <Problem text={error} retry={() => void load(wanted)} />}
      {rows === null ? !error && <Loading>Loading {noun}…</Loading>
        : rows.length === 0 ? <p className="quiet empty">{wanted.search ? `No ${noun} match “${wanted.search}”.` : `No ${wanted.state === "all" ? "" : `${wanted.state} `}${noun}.`}</p>
        : <div ref={list} onKeyDown={move}>{rows.map((row) => (
          <button key={row.number} className="row" data-number={row.number} onClick={() => { back.current = { number: row.number, top: window.scrollY }; setOpen(row); }}>
            <span className="title">{row.title}</span>
            <span className="meta">
              <span>#{row.number} by {login(row.author)}, {ago(row.updatedAt)}</span>
              {row.state && row.state.toLowerCase() !== wanted.state && <span className={`state ${words(row.state)}`}>{words(row.state)}</span>}
              {row.isDraft && <span className="state draft">draft</span>}
              {row.reviewDecision === "APPROVED" && <span className="add">approved</span>}
              {row.reviewDecision === "CHANGES_REQUESTED" && <span className="del">changes requested</span>}
              <Labels labels={row.labels} />
            </span>
          </button>))}
          {rows.length >= wanted.limit && wanted.limit < 200 && <button className="more" disabled={loading} onClick={() => void load({ ...wanted, limit: wanted.limit + 80 })}>{loading ? "Loading…" : "Show more"}</button>}
        </div>}
    </main>
  );
}

const style = document.createElement("style");
style.textContent = css;
document.head.append(style);
createRoot(document.getElementById("root")!).render(<App />);
