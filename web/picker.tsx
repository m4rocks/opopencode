import { useRef, useState } from "react";

import { Icon } from "./icons.tsx";
import { Avatar } from "./parts.tsx";

type Json = any;
export interface PickOption { value: string; label?: string; color?: string }

/** A searchable list of the repository's real choices: any number are ticked, then saved together. */
export function Picker({ label, options, selected, onCommit, onCancel, busy }: {
  label: string;
  options: PickOption[];
  selected: string[];
  onCommit: (values: string[]) => Promise<boolean>;
  onCancel: () => void;
  busy?: boolean;
}) {
  const [draft, setDraft] = useState<string[]>(() => [...selected]);
  const [search, setSearch] = useState("");
  const [saving, setSaving] = useState(false);
  const working = useRef(false);
  const known = new Set(options.map((option) => option.value));
  const rows: PickOption[] = [...selected.filter((value) => !known.has(value)).map((value) => ({ value, label: value })), ...options];
  const query = search.trim().toLowerCase();
  const shown = query === "" ? rows : rows.filter((option) => (option.label ?? option.value).toLowerCase().includes(query));
  const same = draft.length === selected.length && draft.every((value) => selected.includes(value));
  const toggle = (value: string) => setDraft((now) => (now.includes(value) ? now.filter((each) => each !== value) : [...now, value]));
  const save = async () => {
    if (same || working.current) return;
    working.current = true;
    setSaving(true);
    try {
      if (await onCommit(draft)) onCancel();
    } finally {
      working.current = false;
      setSaving(false);
    }
  };
  return <div className="picker" role="group" aria-label={`Choose ${label.toLowerCase()}`}>
    <input aria-label={`Search ${label.toLowerCase()}`} placeholder={`Search ${label.toLowerCase()}`} value={search} onChange={(event) => setSearch(event.target.value)} />
    <div className="pick-list">
      {shown.length === 0 ? <p className="quiet">Nothing matches</p> : shown.map((option) => {
        const on = draft.includes(option.value);
        return <button key={option.value} type="button" aria-pressed={on} disabled={busy || saving} onClick={() => toggle(option.value)}>
          {option.color === undefined ? <Avatar small name={option.value} /> : <span className="label-dot" style={{ background: `#${/^[0-9a-f]{6}$/i.test(option.color) ? option.color : "888888"}` } as Json} aria-hidden="true" />}
          <span>{option.label ?? option.value}</span>
          {on && <Icon name="check" className="tick" />}
        </button>;
      })}
    </div>
    <div className="actions">
      <button className="main" type="button" disabled={same || busy || saving} onClick={() => void save()}>{saving || busy ? "Saving…" : "Save"}</button>
      <button type="button" onClick={onCancel} disabled={saving}>Cancel</button>
    </div>
  </div>;
}
