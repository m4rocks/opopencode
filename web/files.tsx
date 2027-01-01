import { useEffect, useMemo, useState } from "react";

import { ask } from "./bridge.ts";
import { type FileDiff, parseDiff, plural } from "./logic.ts";
import { Link, Loading, messageOf, Problem } from "./parts.tsx";

const SIGNS = { add: "+", del: "-", same: " ", hunk: "", note: "" };
const PAGE = 400;

function File({ file, first }: { file: FileDiff; first: boolean }) {
  const [open, setOpen] = useState(first);
  const [shown, setShown] = useState(PAGE);
  const rest = file.lines.length - shown;
  return (
    <section className="file">
      <button className="file-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="chevron" aria-hidden="true">›</span>
        <span className="path">{file.from && <span className="quiet">{file.from} → </span>}{file.path}{file.state !== "changed" && <span className="quiet"> {file.state}</span>}</span>
        <span className="counts"><span className="add">+{file.adds}</span> <span className="del">-{file.dels}</span></span>
      </button>
      {open && <div className="lines">
        {file.lines.length === 0 && <div className="quiet note">{file.note || (file.state === "renamed" ? "Only its name changed" : "No lines to show")}</div>}
        {file.lines.slice(0, shown).map((line, index) => line.kind === "hunk" || line.kind === "note"
          ? <div key={index} className="line note quiet">{line.kind === "hunk" ? `Line ${line.number}${line.text ? `: ${line.text}` : ""}` : line.text}</div>
          : <div key={index} className={`line ${line.kind}`}><span className="number">{line.number}</span><span className="sign">{SIGNS[line.kind]}</span><span className="code">{line.text}</span></div>)}
        {rest > 0 && <button className="more" onClick={() => setShown(shown + PAGE * 5)}>Show {plural(Math.min(rest, PAGE * 5), "more line")}</button>}
      </div>}
    </section>
  );
}

/** Mounted once per commit, so a push shows the new changes. */
export function Files({ number, url }: { number: number; url: string }) {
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
  if (diff === null) return <Loading>Loading the changes…</Loading>;
  if (files.length === 0) return <p className="quiet">No files changed.</p>;
  return <>
    {files.map(({ file, first }, index) => <File key={index} file={file} first={first} />)}
    {diff.cut && <p className="quiet">There is more than fits here. <Link url={`${url}/files`}>See all the changes on GitHub</Link></p>}
  </>;
}
