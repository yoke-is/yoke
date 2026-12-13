// The priority chiclet: a small square-cornered "P0" in its priority's colour, on board cards
// and in bead pills.

import { h } from "../dom";
import { PRIORITIES, priorityCode } from "../boardLogic";

export function chiclet(p: number | null): HTMLElement {
  const color = PRIORITIES.find((x) => x.p === p)?.color;
  return h("span", { class: `prio${color === null ? " outline" : ""}`, style: color ? `--pc: ${color}` : "" }, priorityCode(p) ?? "P–");
}
