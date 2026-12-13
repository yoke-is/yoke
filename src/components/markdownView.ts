// Renders parsed Markdown (../markdown) as DOM. Every string goes in as a text
// node; links open in the default browser through the backend, never in this window.
import { call } from "../app";
import { prPill, prText } from "./prPill";
import { prReferences } from "../prReferenceLogic";
import { h, type Child } from "../dom";
import { parseMarkdown, type Inline } from "../markdown";
import { messageImage } from "./messageImage";
import { codeBlock, codeChip, codeText } from "./codeSnippet";

/** Turns a run of plain text into nodes (e.g. bead chips); code and links are left alone. */
export type Decorate = (text: string) => Child[];

/** A button to show after a code block's copy button, or null for none. */
export type CodeAction = (text: string, lang: string | undefined) => HTMLElement | null;

export function markdown(text: string, decorate: Decorate = (t) => [t], codeAction?: CodeAction, project: string | null = null): HTMLElement[] {
  const prose = (xs: Inline[]): string => xs.map(x => x.kind === "text" ? x.text : x.kind === "strong" || x.kind === "em" ? prose(x.children) : "").join(" ");
  const inl = (xs: Inline[]): Child[] => {
    const context = /\b(?:PRs?|pull requests?)\b/i.test(prose(xs));
    return xs.flatMap(x => inline(x, t => prText(t, project, decorate, call, context)));
  };
  return parseMarkdown(text).map((b) => {
    if (b.kind === "image") return messageImage(b.src, b.alt);
    if (b.kind === "p") return h("p", {}, ...inl(b.inline));
    if (b.kind === "code") return codeBlock(b.text, codeAction?.(b.text, b.lang));
    const items = b.items.map((it) => h("li", {}, ...inl(it)));
    return b.kind === "ul" ? h("ul", {}, ...items) : h("ol", { start: String(b.start) }, ...items);
  });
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
  const ref = prReferences(href);
  if (ref.length === 1 && ref[0].kind === "pr" && ref[0].url === href) {
    return prPill({ ...ref[0], text: children.map(c => typeof c === "string" ? c : c instanceof Node ? c.textContent : "").join("") }, null, call);
  }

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
