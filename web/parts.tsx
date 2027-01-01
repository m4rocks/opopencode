import type { ReactNode } from "react";

import { openUrl } from "./markdown.tsx";

type Json = any;

export const login = (who: Json): string => (who?.login ? String(who.login).replace(/^app\//, "") : "ghost");

export function Labels({ labels }: { labels: Json[] | undefined }) {
  return <>{(labels ?? []).map((label) => <span key={label.name} className="label" style={{ "--label": `#${/^[0-9a-f]{6}$/i.test(label.color) ? label.color : "888888"}` } as Json}>{label.name}</span>)}</>;
}

export function Choice<T extends string>({ label, value, items, onChange }: { label: string; value: T; items: [T, string][]; onChange: (value: T) => void }) {
  return <div className="choice" role="group" aria-label={label}>{items.map(([id, text]) => <button key={id} aria-pressed={id === value} onClick={() => onChange(id)}>{text}</button>)}</div>;
}

export function Problem({ text, retry }: { text: string; retry?: () => void }) {
  return <div className="problem" role="alert"><span>{text}</span>{retry && <button onClick={retry}>Try again</button>}</div>;
}

export function Loading({ children }: { children: ReactNode }) {
  return <p className="quiet loading" role="status">{children}</p>;
}

export function Link({ url, children }: { url: string; children: ReactNode }) {
  return /^https?:/.test(url) ? <button className="link" title={url} onClick={() => openUrl(url)}>{children}</button> : <span>{children}</span>;
}

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
