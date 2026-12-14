import { h, type Child } from "../dom";
import type { Inline, TableBlock } from "../markdown";

/** Shared table structure; each surface keeps its existing safe inline renderer. */
export function markdownTable(block: TableBlock, inline: (xs: Inline[]) => Child[]): HTMLElement {
  const cell = (tag: "th" | "td", xs: Inline[], i: number) => h(tag, {
    ...(tag === "th" ? { scope: "col" } : {}),
    style: `text-align: ${block.align[i] ?? "left"}`,
  }, ...inline(xs));
  return h("div", { class: "markdown-table", tabindex: "0", role: "region", "aria-label": "Table" },
    h("table", {},
      h("thead", {}, h("tr", {}, ...block.header.map((xs, i) => cell("th", xs, i)))),
      h("tbody", {}, ...block.rows.map(row => h("tr", {}, ...row.map((xs, i) => cell("td", xs, i))))),
    ),
  );
}
