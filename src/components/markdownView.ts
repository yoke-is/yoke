// Renders parsed Markdown (../markdown) as DOM. Every string goes in as a text
// node; links open in the default browser through the backend, never in this window.
import { call } from "../app";
import { h, type Child } from "../dom";
import { parseInline, parseMarkdown, type Inline } from "../markdown";
import { codeBlock, codeChip, codeText } from "./codeSnippet";

/** Turns a run of plain text into nodes (e.g. bead chips); code and links are left alone. */
export type Decorate = (text: string) => Child[];

/** A button to show after a code block's copy button, or null for none. */
export type CodeAction = (text: string, lang: string | undefined) => HTMLElement | null;

export function markdown(text: string, decorate: Decorate = (t) => [t], codeAction?: CodeAction): HTMLElement[] {
  const inl = (xs: Inline[]): Child[] => xs.flatMap((x) => inline(x, decorate));
  return parseMarkdown(text).map((b) => {
    if (b.kind === "p") return h("p", {}, ...inl(b.inline));
    if (b.kind === "code") return codeBlock(b.text, codeAction?.(b.text, b.lang));
    const items = b.items.map((it) => h("li", {}, ...inl(it)));
    return b.kind === "ul" ? h("ul", {}, ...items) : h("ol", { start: String(b.start) }, ...items);
  });
}

/** Safe inline formatting for a status line, without wrapping it in another paragraph. */
export function markdownInline(text: string): HTMLSpanElement {
  return h("span", {}, ...parseInline(text).flatMap((x) => inline(x, (t) => [t])));
}

function inline(x: Inline, decorate: Decorate, inLink = false): Child[] {
  switch (x.kind) {
    case "text":
      return decorate(x.text);
    case "code":
      // A button inside a link would also open it.
      return [inLink ? codeText(x.text) : codeChip(x.text)];
    case "strong":
    case "em":
      return [h(x.kind, {}, ...x.children.flatMap((c) => inline(c, decorate, inLink)))];
    case "link":
      return [link(x.href, x.children.flatMap((c) => inline(c, (t) => [t], true)))];
  }
}

/** A link that opens `href` (already checked http(s)) in the default browser, never in this window. */
export function link(href: string, children: Child[]): HTMLElement {
  // No href: the webview then has no URL to open in this window (context menu, drag).
  const a = h("a", { role: "link", tabindex: "0", "data-href": href, title: href }, ...children);
  const open = () => void call("open_url", { url: href }).catch((err) => console.error("open link", err));
  a.addEventListener("click", (e) => {
    e.preventDefault();
    open();
  });
  a.addEventListener("keydown", (e) => {
    if (e.key === "Enter") open();
  });
  return a;
}
