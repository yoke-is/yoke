// The priority chiclet: a small square-cornered "P0" in its priority's colour, on board cards
// and in bead pills.

import { h } from "../dom";
import { PRIORITIES, priorityCode, priorityLabel } from "../boardLogic";

/** "P0" … "P4" in its priority's colour (P4 outlined); "P–" when a bead has none. */
export function chiclet(p: number | null): HTMLElement {
  const color = PRIORITIES.find((x) => x.p === p)?.color;
  return h("span", { class: `prio${color === null ? " outline" : ""}`, style: color ? `--pc: ${color}` : "" }, priorityCode(p) ?? "P–");
}

/** The priority icon at the start of an Inbox row, named for a screen reader; "P–" when none. */
export function priorityIcon(p: number | null): HTMLElement {
  const pill = chiclet(p);
  const name = priorityLabel(p);
  pill.classList.add("inbox-prio");
  pill.setAttribute("role", "img");
  pill.setAttribute("aria-label", name ? `Priority ${name}` : "No priority");
  pill.title = name ?? "No priority: sorted after P2";
  return pill;
}
