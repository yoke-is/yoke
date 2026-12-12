// An agent kind's mark: its monogram in a ring, in the text colour (dimmed when idle).
// Not the products' logos: their makers' brand terms don't allow them without permission.
import type { Kind } from "../agentLogic";
import { h } from "../dom";

export function kindIcon(k: Kind): HTMLElement {
  return h("span", { class: "kind", title: k.label, role: "img", "aria-label": k.label }, h("span", { class: "mono", "aria-hidden": "true" }, k.mono));
}
