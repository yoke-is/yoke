// Renders parsed Markdown (../markdown) as DOM. Every string goes in as a text
// node; links open in the default browser through the backend, never in this window.
import { call } from "../app";
import { h, type Child } from "../dom";
import { parseMarkdown, type Inline } from "../markdown";

/** Turns a run of plain text into nodes (e.g. bead chips); code and links are left alone. */
export type Decorate = (text: string) => Child[];

export function markdown(text: string, decorate: Decorate = (t) => [t]): HTMLElement[] {
  const inl = (xs: Inline[]): Child[] => xs.flatMap((x) => inline(x, decorate));
  return parseMarkdown(text).map((b) => {
    if (b.kind === "p") return h("p", {}, ...inl(b.inline));
    if (b.kind === "code") return h("pre", {}, h("code", {}, b.text));
    const items = b.items.map((it) => h("li", {}, ...inl(it)));
    return b.kind === "ul" ? h("ul", {}, ...items) : h("ol", { start: String(b.start) }, ...items);
  });
}

function inline(x: Inline, decorate: Decorate): Child[] {
  switch (x.kind) {
    case "text":
      return decorate(x.text);
    case "code":
      return [h("code", {}, x.text)];
    case "strong":
    case "em":
      return [h(x.kind, {}, ...x.children.flatMap((c) => inline(c, decorate)))];
    case "link": {
      // No href: the webview then has no URL to open in this window (context menu, drag).
      const a = h("a", { role: "link", tabindex: "0", "data-href": x.href, title: x.href }, ...x.children.flatMap((c) => inline(c, (t) => [t])));
      const open = () => void call("open_url", { url: x.href }).catch((err) => console.error("open link", err));
      a.addEventListener("click", (e) => {
        e.preventDefault();
        open();
      });
      a.addEventListener("keydown", (e) => {
        if (e.key === "Enter") open();
      });
      return [a];
    }
  }
}
