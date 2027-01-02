// An epic's children grouped by status, as compact card bars or detail-panel ID pills.

import { h } from "../dom";
import { columnTitle, NEEDS_YOU_COLOR, STATUS_COLOR, type StripGroup } from "../boardLogic";

/** Compact bars on cards; named status columns with shared ID pills in the detail panel.
 * `counted` false leaves the columns' counts out, where tasks may be missing.
 * Card bars are spans because the epic card itself is already a button. */
export function epicBoard(strip: StripGroup[], open: (id: string) => void, pill?: (id: string, open: () => void) => HTMLElement, counted = true): HTMLElement {
  const titled = !!pill;
  return h(
    "div",
    { class: `epic-board${titled ? " titled" : ""}`, ...(titled ? { role: "group", "aria-label": "Tasks by status" } : { "aria-hidden": "true" }) },
    ...strip.map((g) => {
      const name = columnTitle(g.column);
      const bars = g.tasks.map((t) => {
        const label = `${t.id}: ${t.title}`;
        const bar = pill ? pill(t.id, () => open(t.id)) : h("span", { class: "task-bar", title: label, style: `background-color: ${t.needsYou ? NEEDS_YOU_COLOR : STATUS_COLOR[g.column]}` });
        if (!pill) bar.setAttribute("aria-label", `Open ${label}`);
        bar.addEventListener("click", (e) => {
          // On a card, the card's own click would filter the board to the epic instead.
          e.stopPropagation();
          if (!pill) open(t.id);
        });
        return bar;
      });
      return h(
        "div",
        { class: `status-col col-${g.column}` },
        titled ? h("p", { class: "col-name" }, name, counted ? h("span", {}, ` ${g.tasks.length}`) : null) : null,
        // Titled pills stack in their own grid, so each is as wide as the column's widest.
        ...(!bars.length ? [h("i", { class: "no-tasks" })] : titled ? [h("div", { class: "pills" }, ...bars)] : bars),
      );
    }),
  );
}
