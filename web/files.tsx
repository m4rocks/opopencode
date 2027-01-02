import { Fragment, useEffect, useMemo, useState } from "react";

import { ask } from "./bridge.ts";
import { Icon } from "./icons.tsx";
import { commentSpan, type FileDiff, parseDiff, plural } from "./logic.ts";
import { Blank, Link, messageOf, Problem, Skeleton, Write } from "./parts.tsx";

type Json = any;
const SIGNS = { add: "+", del: "−", same: " ", hunk: "", note: "" };
const PAGE = 400;

function File({ file, first, canComment, head, busy, onAct }: {
  file: FileDiff;
  first: boolean;
  canComment: boolean;
  head: string;
  busy: boolean;
  onAct: (act: Json) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(first);
  const [shown, setShown] = useState(PAGE);
  const [comment, setComment] = useState<{ anchor: number; end: number; text: string } | null>(null);
  const rest = file.lines.length - shown;
  const span = comment === null ? null : commentSpan(file.lines, comment.anchor, comment.end);
  const spanError = span !== null && "error" in span ? span.error : "";
  const good = span !== null && !("error" in span) ? span : null;
  const showAfter = comment === null ? -1 : Math.max(comment.anchor, comment.end);
  const picked = (index: number) => comment !== null && index >= Math.min(comment.anchor, comment.end) && index <= showAfter;
  // Shift-clicking another line widens the comment to the lines between.
  const pickLine = (index: number, shift: boolean) => {
    setComment((now) => (shift && now !== null ? { ...now, end: index } : { anchor: index, end: index, text: now?.text ?? "" }));
  };
  const cut = file.path.lastIndexOf("/") + 1;
  return (
    <section className="file">
      <button type="button" className="file-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="chevron" />
        <span className="file-name"><b>{file.path.slice(cut)}</b><small>{file.from ? `was ${file.from}` : file.path.slice(0, cut)}</small></span>
        {file.state !== "changed" && <span className="tag">{file.state[0]!.toUpperCase() + file.state.slice(1)}</span>}
        <span className="counts"><span className="add">+{file.adds}</span> <span className="del">−{file.dels}</span></span>
      </button>
      {open && <div className="lines">
        {file.lines.length === 0 && <div className="note">{file.note || (file.state === "renamed" ? "Only its name changed" : "No lines to show")}</div>}
        {file.lines.slice(0, shown).map((line, index) => {
          const here = index === showAfter && comment !== null;
          if (line.kind === "hunk" || line.kind === "note") {
            return <div key={index} className="note">{line.kind === "hunk" ? `Line ${line.number}${line.text ? ` · ${line.text}` : ""}` : line.text}</div>;
          }
          const can = canComment && line.number !== null;
          return <Fragment key={index}>
            {/* The whole line takes a press; the number is its button, for the keyboard. Selecting text is not a press. */}
            <div className={`line ${line.kind}${picked(index) ? " picked" : ""}${can ? " can" : ""}`} onClick={can ? (event) => { if (!window.getSelection()?.toString()) pickLine(index, event.shiftKey); } : undefined}>
              {can
                ? <button type="button" className="number" aria-label={`Comment on line ${line.number}`} title="Comment on this line (Shift-click another for a range)">{line.number}</button>
                : <span className="number">{line.number}</span>}
              <span className="sign">{SIGNS[line.kind]}</span>
              <span className="code">{line.text}</span>
            </div>
            {here && comment && <div className="line-comment">
              {spanError
                ? <div className="problem" role="alert"><Icon name="warning" /><span>{spanError}</span><button type="button" onClick={() => setComment(null)}>Cancel</button></div>
                : <form className="form" onSubmit={async (event) => {
                  event.preventDefault();
                  if (good === null) return;
                  const ok = await onAct({ do: "line", path: file.path, line: good.line, side: good.side, ...(good.startLine !== undefined ? { startLine: good.startLine, startSide: good.startSide } : {}), body: comment.text, head });
                  if (ok) setComment(null);
                }}>
                  <Write focus rows={3} label={good?.startLine !== undefined ? `Comment on lines ${good.startLine}–${good.line}` : `Comment on line ${good?.line ?? line.number}`} value={comment.text} onChange={(text) => setComment((now) => (now ? { ...now, text } : now))} />
                  <div className="actions">
                    <button className="main" disabled={busy || comment.text.trim() === ""}>{busy ? "Sending…" : "Comment"}</button>
                    <button type="button" onClick={() => setComment(null)}>Cancel</button>
                  </div>
                  {good?.startLine === undefined && <small className="quiet">Shift-click another line to comment on a range.</small>}
                </form>}
            </div>}
          </Fragment>;
        })}
        {rest > 0 && <button type="button" className="more" onClick={() => setShown(shown + PAGE * 5)}>Show {plural(Math.min(rest, PAGE * 5), "more line")}</button>}
      </div>}
    </section>
  );
}

/** Mounted once per commit, so a push shows the new changes. */
export function Files({ number, url, canComment, head, busy, onAct }: {
  number: number;
  url: string;
  canComment: boolean;
  head: string;
  busy: boolean;
  onAct: (act: Json) => Promise<boolean>;
}) {
  const [diff, setDiff] = useState<{ text: string; cut: boolean } | null>(null);
  const [error, setError] = useState("");
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let live = true;
    ask("diff", { number }).then((answer) => live && setDiff(answer.diff), (reason) => live && setError(messageOf(reason)));
    return () => { live = false; };
  }, [number, tries]);
  const files = useMemo(() => {
    let lines = 0;
    return parseDiff(diff?.text ?? "").map((file) => ({ file, first: file.lines.length <= 300 && (lines += file.lines.length) <= 1500 }));
  }, [diff]);
  if (error) return <Problem text={error} retry={() => { setError(""); setTries(tries + 1); }} />;
  if (diff === null) return <Skeleton label="Loading the changes…" rows={4} />;
  if (files.length === 0) return <Blank icon="files" title="No files changed" />;
  return <div className="files">
    {files.map(({ file, first }, index) => <File key={index} file={file} first={first} canComment={canComment} head={head} busy={busy} onAct={onAct} />)}
    {diff.cut && <p className="quiet">There is more than fits here. <Link url={`${url}/files`}>See all the changes on GitHub</Link></p>}
  </div>;
}
