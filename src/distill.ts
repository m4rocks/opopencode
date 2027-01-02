const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const BAD = /\b(error|fail(ed|ure)?|fatal|panic|exception|assert\w*|expected|received|cannot|undefined reference)\b|✗|✘|×|❯|^\s*at .+:\d+|:\d+:\d+/i;
const MAX = 12_000;

/** A failing check's output cut to the lines around what went wrong, and its end. */
export function distill(raw: string): string {
  const lines = raw.replace(ANSI, "").replaceAll("\r\n", "\n").split("\n");
  if (lines.length <= 60) return lines.join("\n").trim().slice(-MAX);
  const keep = new Set<number>();
  lines.forEach((line, index) => { if (BAD.test(line)) for (let near = index - 2; near <= index + 3; near++) keep.add(near); });
  for (let index = lines.length - 15; index < lines.length; index++) keep.add(index);
  const shown: string[] = [];
  let skipped = 0;
  lines.forEach((line, index) => {
    if (!keep.has(index)) { skipped++; return; }
    if (skipped > 0) shown.push(`… ${skipped} lines left out …`);
    skipped = 0;
    shown.push(line);
  });
  const text = shown.join("\n").trim();
  return text.length <= MAX ? text : `${text.slice(0, MAX / 2)}\n… cut …\n${text.slice(-MAX / 2)}`;
}
