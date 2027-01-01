import DOMPurify from "dompurify";
import { Marked } from "marked";
import { type KeyboardEvent, type MouseEvent, memo, useMemo } from "react";

import { tell } from "./bridge.ts";

const marked = new Marked({ gfm: true, breaks: true, renderer: { checkbox: ({ checked }) => (checked ? "☑ " : "☐ ") } });
const TAGS = ["a", "b", "blockquote", "br", "code", "dd", "del", "details", "div", "dl", "dt", "em", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img", "ins", "kbd", "li", "mark", "ol", "p", "pre", "q", "s", "samp", "small", "span", "strike", "strong", "sub", "summary", "sup", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul", "var"];

/** A web address, whole and absolute, or nothing for any other kind. */
function webUrl(address: string | null, base: string): string | null {
  try {
    const url = new URL(address ?? "", base);
    return address && /^https?:$/.test(url.protocol) ? url.href : null;
  } catch { return null; }
}

/** Anyone can write on GitHub, so what comes out holds no address a browser would load or follow: a link keeps its
 * address as data that `follow` reads, and an image becomes a link to itself. */
export function toHtml(text: string, base: string): string {
  // This body belongs to a document that loads nothing, so the images in it are never fetched.
  const body = DOMPurify.sanitize(marked.parse(text, { async: false }), { ALLOWED_TAGS: TAGS, ALLOWED_ATTR: ["href", "src", "alt", "align", "start", "open", "colspan", "rowspan"], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false, RETURN_DOM: true }) as HTMLElement;
  for (const image of body.querySelectorAll("img")) {
    const link = image.ownerDocument.createElement(image.closest("a") ? "span" : "a");
    link.textContent = `[${image.alt.trim() || "image"}]`;
    link.setAttribute("href", image.getAttribute("src") ?? "");
    image.replaceWith(link);
  }
  for (const element of body.querySelectorAll("[href], [src]")) {
    const url = element.localName === "a" ? webUrl(element.getAttribute("href"), base) : null;
    element.removeAttribute("href");
    element.removeAttribute("src");
    if (url === null) continue;
    element.setAttribute("data-url", url);
    element.setAttribute("title", url);
    element.setAttribute("role", "link");
    element.setAttribute("tabindex", "0");
  }
  for (const quote of body.querySelectorAll("blockquote")) {
    const first = quote.querySelector("p")?.firstChild;
    const alert = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/.exec(first?.nodeType === 3 ? first.textContent! : "");
    if (!alert) continue;
    first!.textContent = first!.textContent!.slice(alert[0].length);
    const name = quote.ownerDocument.createElement("strong");
    name.textContent = alert[1]![0] + alert[1]!.slice(1).toLowerCase();
    first!.before(name);
  }
  for (const table of body.querySelectorAll("table")) {
    const box = table.ownerDocument.createElement("div");
    box.className = "scroll";
    table.replaceWith(box);
    box.append(table);
  }
  return body.innerHTML;
}

export function openUrl(url: string): void {
  tell({ type: "link", url });
}
function follow(event: MouseEvent | KeyboardEvent): void {
  if ("key" in event && event.key !== "Enter") return;
  const url = (event.target as Element).closest?.("[data-url]")?.getAttribute("data-url");
  if (!url) return;
  event.preventDefault();
  openUrl(url);
}

export const Markdown = memo(function Markdown({ text, base }: { text: string; base: string }) {
  const html = useMemo(() => toHtml(text, base), [text, base]);
  return <div className="md" onClick={follow} onKeyDown={follow} dangerouslySetInnerHTML={{ __html: html }} />;
});
