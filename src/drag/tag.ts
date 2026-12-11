// The line on a message sent from a drag that says what was selected.

import { h } from "../dom";
import { describe, parseContextBlock, selectionTag } from "./selection";

export function selectionTagLine(block: string): HTMLElement {
  const items = parseContextBlock(block);
  return h(
    "div",
    { class: "sel-tag", title: items.map(describe).join("\n") },
    h("span", { class: "sel-mark", "aria-hidden": "true" }),
    h("span", {}, `Selected: ${selectionTag(items)}`),
  );
}
