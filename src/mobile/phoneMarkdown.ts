// A message's Markdown on the phone, from the parser the Mac uses. Only text nodes: markup in a
// message shows as text. A link shows its address and doesn't open, since a tap would replace the app's page.

import { h, type Child } from "../dom";
import { parseMarkdown, type Block, type Inline } from "../markdown";

export function phoneMarkdown(text: string): HTMLElement {
  return h("div", { class: "md" }, ...parseMarkdown(text).map(block));
}

function block(b: Block): HTMLElement {
  switch (b.kind) {
    case "p":
      return h("p", {}, ...inline(b.inline));
    case "heading":
      return h("p", {}, h("strong", {}, ...inline(b.inline)));
    case "ul":
      return h("ul", {}, ...b.items.map((i) => h("li", {}, ...inline(i))));
    case "ol":
      return h("ol", { start: String(b.start) }, ...b.items.map((i) => h("li", {}, ...inline(i))));
    case "code":
      return h("pre", {}, h("code", {}, b.text));
    case "quote":
      return h("blockquote", {}, ...b.blocks.map(block));
    case "image":
      return h("p", { class: "md-image" }, b.src.startsWith("data:image/") ? h("img", { src: b.src, alt: b.alt || "Photo", loading: "lazy" }) : b.alt ? `Picture: ${b.alt}` : "Picture. See it on your Mac.");
    case "table":
      return h(
        "div",
        { class: "md-table" },
        h(
          "table",
          {},
          h("thead", {}, h("tr", {}, ...b.header.map((c) => h("th", {}, ...inline(c))))),
          h("tbody", {}, ...b.rows.map((r) => h("tr", {}, ...r.map((c) => h("td", {}, ...inline(c)))))),
        ),
      );
  }
}

function inline(xs: Inline[]): Child[] {
  return xs.flatMap((x): Child[] => {
    switch (x.kind) {
      case "text":
        return [x.text];
      case "strong":
      case "em":
      case "del":
        return [h(x.kind, {}, ...inline(x.children))];
      case "code":
        return [h("code", {}, x.text)];
      case "doc":
        return inline(x.children);
      case "link": {
        const label = h("span", { class: "md-link" }, ...inline(x.children));
        const same = x.href.replace(/^https?:\/\//, "").replace(/\/$/, "") === label.textContent!.replace(/^https?:\/\//, "").replace(/\/$/, "");
        return same ? [label] : [label, h("span", { class: "md-href" }, ` (${x.href})`)];
      }
    }
  });
}
