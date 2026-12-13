// A bead's mark in its status colour, the same on board cards and in pills: an epic's layered
// icon, a task's dot.

import { Layers } from "lucide";
import { h } from "../dom";
import type { BeadMark, Column } from "../boardLogic";
import { icon } from "./icons";

/** The mark for `mark`; a task's dot stays gray until its bead is known. */
export function markIcon(mark: BeadMark | undefined, column?: Column): HTMLElement | SVGElement {
  if (mark?.epic) {
    const el = icon(Layers, 12);
    el.classList.add("epic-mark");
    el.style.color = mark.color;
    return el;
  }
  return h("i", { class: `dot col-${column ?? "unknown"}`, "aria-hidden": "true", ...(mark ? { style: `background: ${mark.color}` } : {}) });
}
