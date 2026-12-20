// The counts on a person's and a Mac's row of the agents panel.

import { h } from "../dom";
import { countParts, countsLabel, type MarkCounts } from "../agentCountsLogic";

/** The counts as a run of coloured squares, each with its number; null for no agents. */
export function countsBadge(c: MarkCounts): HTMLElement | null {
  const parts = countParts(c);
  if (!parts.length) return null;
  const label = countsLabel(c);
  return h(
    "span",
    { class: "agent-counts", role: "img", "aria-label": label, title: label },
    ...parts.map((p) => h("span", { class: `agent-count count-${p.color}`, "aria-hidden": "true" }, String(p.n))),
  );
}
