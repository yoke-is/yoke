// The priority chiclet: a small square-cornered "P0" in its priority's colour, on board cards
// and in bead pills.

import { h } from "../dom";
import { PRIORITIES, priorityCode } from "../boardLogic";

/** "P0" … "P4" in its priority's colour (P4 outlined); "P–" when a bead has none. */
export function chiclet(p: number | null, size?: string | null): HTMLElement {
  const color = PRIORITIES.find((x) => x.p === p)?.color;
  return h("span", { class: `prio${color === null ? " outline" : ""}`, style: color ? `--pc: ${color}` : "" }, [priorityCode(p) ?? "P–", size].filter(Boolean).join(" · "));
}
