import { type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Icon, type IconName } from "./icons.tsx";
import { initials } from "./logic.ts";
import { openUrl } from "./markdown.tsx";

type Json = any;

export const login = (who: Json): string => (who?.login ? String(who.login).replace(/^app\//, "") : "ghost");

/** Initials, as the policy lets no picture load. */
export const Avatar = ({ name, small }: { name: string; small?: boolean }) => <span className={small ? "avatar small" : "avatar"} aria-hidden="true">{initials(name)}</span>;

export function Labels({ labels }: { labels: Json[] | undefined }) {
  return <>{(labels ?? []).map((label) => <span key={label.name} className="label" style={{ "--label": `#${/^[0-9a-f]{6}$/i.test(label.color) ? label.color : "888888"}` } as Json}>{label.name}</span>)}</>;
}

/** How an item stands, as GitHub draws it: by its shape as well as its color. */
export function stateOf(kind: "pr" | "issue", item: Json): { word: string; icon: IconName; tone: string } {
  const state = String(item.state || "OPEN");
  if (state === "MERGED") return { word: "Merged", icon: "merged", tone: "merged" };
  if (state === "CLOSED") return kind === "pr" ? { word: "Closed", icon: "closed", tone: "closed" } : { word: "Closed", icon: "done", tone: "merged" };
  if (item.isDraft) return { word: "Draft", icon: "draft", tone: "draft" };
  return { word: "Open", icon: kind === "pr" ? "pr" : "issue", tone: "open" };
}

export function IconButton({ icon, label, onClick, disabled, spin, ...rest }: { icon: IconName; label: string; onClick: () => void; disabled?: boolean; spin?: boolean } & Json) {
  return <button type="button" className={spin ? "icon-button spin" : "icon-button"} aria-label={label} title={label} onClick={onClick} disabled={disabled} {...rest}><Icon name={icon} /></button>;
}

export function Problem({ text, retry }: { text: string; retry?: () => void }) {
  return <div className="problem" role="alert"><Icon name="warning" /><span>{text}</span>{retry && <button type="button" onClick={retry}>Try again</button>}</div>;
}

export function Blank({ icon, title, children }: { icon: IconName; title: string; children?: ReactNode }) {
  return <div className="blank"><Icon name={icon} /><h2>{title}</h2>{children}</div>;
}

/** Grey bars where rows will be, so nothing jumps when they come. */
export function Skeleton({ label, rows = 6 }: { label: string; rows?: number }) {
  return <div className="skeleton" role="status" aria-label={label}>{Array.from({ length: rows }, (_, index) => <div key={index}><i /><span><b /><b /><b /></span></div>)}</div>;
}

export function Link({ url, children, className }: { url: string; children: ReactNode; className?: string }) {
  return /^https?:/.test(url) ? <button type="button" className={className ?? "link"} title={url} onClick={() => openUrl(url)}>{children}</button> : <span className={className}>{children}</span>;
}

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A text box that sends with Ctrl+Enter. */
export function Write({ label, value, onChange, focus, rows }: { label: string; value: string; onChange: (text: string) => void; focus?: boolean; rows?: number }) {
  const send = (event: KeyboardEvent<HTMLTextAreaElement>) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); if (value.trim()) event.currentTarget.form?.requestSubmit(); } };
  return <textarea aria-label={label} placeholder={label} value={value} rows={rows} autoFocus={focus} onChange={(event) => onChange(event.target.value)} onKeyDown={send} />;
}

// --- Screens -----------------------------------------------------------------------------------------------------------

const still = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** Keeps a pushed screen up while it slides away; `leave` does both. */
export function useLeave(done: () => void): [boolean, () => void] {
  const [leaving, setLeaving] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const leave = () => {
    if (leaving) return;
    if (still()) return done();
    setLeaving(true);
    timer.current = setTimeout(() => { setLeaving(false); done(); }, 200);
  };
  return [leaving, leave];
}

/** One page of the stack: a bar that stays, a body that scrolls, and perhaps a bar under it. A pushed screen takes the
 * focus and hands it back to what opened it. */
export function Screen({ top, foot, children, pushed, leaving, covered, name }: {
  top: ReactNode; foot?: ReactNode; children: ReactNode; pushed?: boolean; leaving?: boolean; covered?: boolean; name: string;
}) {
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!pushed) return;
    box.current?.focus({ preventScroll: true });
    // The screen underneath is still shut to the keyboard while this one is being taken down.
    return () => void setTimeout(() => { if (opener?.isConnected) opener.focus({ preventScroll: true }); });
  }, []);
  return <section ref={box} className={`screen${pushed ? " pushed" : ""}${leaving ? " leaving" : ""}`} inert={covered} tabIndex={-1} aria-label={name}>
    <header className="top">{top}</header>
    <div className="scroll">{children}</div>
    {foot}
  </section>;
}

// --- Menus and sheets ---------------------------------------------------------------------------------------------------

export interface MenuItem { id: string; label: string; icon?: IconName; lead?: ReactNode; checked?: boolean; danger?: boolean; disabled?: boolean; run: () => void }

/** A button that opens a list of choices under it (or above, near the foot). Long lists can be typed into. */
export function Menu({ label, className, button, items, title }: { label: string; className: string; button: ReactNode; items: MenuItem[]; title?: string }) {
  const [at, setAt] = useState<DOMRect | null>(null);
  const [typed, setTyped] = useState("");
  const opener = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const close = (refocus = true) => { setAt(null); setTyped(""); if (refocus) opener.current?.focus(); };
  const shown = typed ? items.filter((item) => item.label.toLowerCase().includes(typed.toLowerCase())) : items;
  useLayoutEffect(() => {
    const menu = list.current;
    if (!at || !menu) return;
    const width = menu.offsetWidth;
    menu.style.left = `${Math.max(8, Math.min(at.left, window.innerWidth - width - 8))}px`;
    const below = window.innerHeight - at.bottom - 12;
    const up = below < Math.min(menu.scrollHeight, 200) && at.top > below;
    menu.style.top = up ? "" : `${at.bottom + 4}px`;
    menu.style.bottom = up ? `${window.innerHeight - at.top + 4}px` : "";
    menu.style.maxHeight = `${Math.min(360, up ? at.top - 12 : below)}px`;
    (menu.querySelector<HTMLElement>("input") ?? menu.querySelector<HTMLElement>("[aria-checked=true]") ?? menu.querySelector<HTMLElement>("[role^=menuitem]"))?.focus();
  }, [at]);
  useEffect(() => {
    if (!at) return;
    const away = (event: Event) => { if (!list.current?.contains(event.target as Node) && !opener.current?.contains(event.target as Node)) close(false); };
    const resized = () => close(false);
    document.addEventListener("pointerdown", away, true);
    window.addEventListener("resize", resized);
    return () => { document.removeEventListener("pointerdown", away, true); window.removeEventListener("resize", resized); };
  }, [at]);
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (event.key === "Escape" || event.key === "Tab") { event.preventDefault(); close(); return; }
    if (step === 0) return;
    event.preventDefault();
    const all = [...event.currentTarget.querySelectorAll<HTMLElement>("input, [role^=menuitem]:not(:disabled)")];
    all[(all.indexOf(document.activeElement as HTMLElement) + step + all.length) % all.length]?.focus();
  };
  return <>
    <button ref={opener} type="button" className={className} aria-label={label} title={title} aria-haspopup="menu" aria-expanded={at !== null} onClick={(event) => (at ? close() : setAt(event.currentTarget.getBoundingClientRect()))}>{button}</button>
    {at && createPortal(<div ref={list} className="menu" role="menu" aria-label={label} onKeyDown={keys}>
      {items.length > 8 && <input aria-label={`Filter ${label.toLowerCase()}`} placeholder="Filter" value={typed} onChange={(event) => setTyped(event.target.value)} />}
      {shown.map((item) => <button key={item.id} type="button" role={item.checked === undefined ? "menuitem" : "menuitemradio"} aria-checked={item.checked} className={item.danger ? "danger" : undefined} disabled={item.disabled} onClick={() => { close(); item.run(); }}>
        {item.icon ? <Icon name={item.icon} /> : item.lead}
        <span>{item.label}</span>
        {item.checked && <Icon name="check" className="tick" />}
      </button>)}
      {shown.length === 0 && <p className="quiet">Nothing matches</p>}
    </div>, document.body)}
  </>;
}

/** A panel that slides up over the page. The dialog keeps the focus inside, and gives it back when it goes. */
export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pressed = useRef(false);
  useLayoutEffect(() => {
    const box = dialog.current!;
    const opener = document.activeElement as HTMLElement | null;
    box.showModal();
    // A form that wants the focus somewhere says so; else it stays off the close button.
    // Never a radio first: Enter on one sends its form, so a second Enter would approve a pull request.
    (["[data-focus]", "textarea", "input:not([type=radio])", ".sheet-body button"].map((each) => box.querySelector<HTMLElement>(each)).find(Boolean) ?? box).focus();
    return () => { box.close(); if (opener?.isConnected) opener.focus({ preventScroll: true }); };
  }, []);
  return createPortal(<dialog ref={dialog} className="sheet" aria-label={title} onCancel={(event) => { event.preventDefault(); onClose(); }} onPointerDown={(event) => { pressed.current = event.target === dialog.current; }} onClick={(event) => { if (pressed.current && event.target === dialog.current) onClose(); }}>
    <div className="sheet-box">
      <header><h2>{title}</h2><IconButton icon="close" label="Close" onClick={onClose} /></header>
      <div className="sheet-body">{children}</div>
    </div>
  </dialog>, document.body);
}
