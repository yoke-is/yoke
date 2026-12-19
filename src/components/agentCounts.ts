// The counts on a person's and a Mac's row of the agents panel, read from the agent rows as they
// are drawn, so a count and the squares it counts always agree.

import { h } from "../dom";
import { countMarks, countParts, countsLabel, markOf, type MarkCounts } from "../agentCountsLogic";

/** How many of `rows` (agent rows) are drawn in each mark colour, and how many are stopped. */
export function rowCounts(rows: Iterable<Element>): MarkCounts {
  const marks = [...rows].map((r) => ({ color: markOf(r.className), stopped: r.hasAttribute("data-stopped") }));
  // A stopped agent is drawn gray; only a gray one is counted as stopped, so the word always fits the gray count.
  return countMarks(marks.map((m) => m.color), marks.filter((m) => m.stopped && m.color === "gray").length);
}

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

/** Another Mac's agent rows, under its row in the panel. */
export const remoteAgentRows = (el: Element | null): Element[] => (el ? [...el.querySelectorAll("li.agent.remote-cook")] : []);
