type Json = any;
type Waiting = { type: string; resolve: (message: Json) => void; reject: (error: Error) => void };

const ANSWERS: Record<string, string[]> = { list: ["rows"], open: ["item"], diff: ["diff"], comment: ["done", "item"], act: ["done"], choices: ["choices"] };
const waiting = new Map<number, Waiting>();
let last = 0;

export const tell = (message: Json): void => (window as Json).opencode?.postMessage(message);

/** Sends a message the desktop half answers. Answers carry the message's `id` back; one without it goes to the newest question it fits. */
export function ask(type: string, fields: Json): Promise<Json> {
  const id = ++last;
  return new Promise((resolve, reject) => {
    waiting.set(id, { type, resolve, reject });
    tell({ type, id, ...fields });
  });
}

/** Starts the bridge. `unasked` gets what the desktop half sends by itself: colors, the first rows and their error. */
export function connect(unasked: (message: Json) => void): () => void {
  // The app adds its side of the bridge after the page has loaded, so this asks until it answers.
  const ready = setInterval(() => tell({ type: "ready", id: 0 }), 250);
  const read = (event: Json) => {
    const message = event.detail;
    // The first answer to "ready" ends the greeting; another request answered sooner must not.
    if (message.type === "colors" || (message.id ?? 0) === 0) clearInterval(ready);
    const fits = ([, each]: [number, Waiting]) => message.type === "error" || ANSWERS[each.type]!.includes(message.type);
    const id = message.id ?? [...waiting].filter(fits).at(-1)?.[0];
    const found = message.type === "colors" ? undefined : waiting.get(id);
    if (found === undefined) return void ((message.id ?? 0) === 0 && unasked(message));
    waiting.delete(id);
    if (message.type === "error") found.reject(new Error(message.text));
    else found.resolve(message);
  };
  window.addEventListener("opencode:message", read);
  return () => { clearInterval(ready); window.removeEventListener("opencode:message", read); };
}
