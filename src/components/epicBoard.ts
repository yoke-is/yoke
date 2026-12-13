// An epic's tasks as a tiny board: one column per status side by side (backlog, blocked, in
// progress, done), each a stack of short bars, one per task, so a column is as tall as its count.
// A bar opens its task. Drawn on the board's epic cards and in an epic's side panel.

import { h } from "../dom";
import { columnTitle, pillDot, type StripGroup } from "../boardLogic";

/**
 * `strip` as columns of bars; clicking a bar calls `open` with its task's id. `titled` adds each
 * column's name and count above it (the side panel); without it the columns stand alone (a card).
 * On a card the whole card is already a button, so its bars are spans rather than nested buttons,
 * and the drawing is hidden from assistive tech: the card opens the epic's panel, whose bars are
 * buttons.
 */
export function epicBoard(strip: StripGroup[], open: (id: string) => void, titled = false): HTMLElement {
  return h(
    "div",
    { class: `epic-board${titled ? " titled" : ""}`, ...(titled ? { role: "group", "aria-label": "Tasks by status" } : { "aria-hidden": "true" }) },
    ...strip.map((g) => {
      const name = columnTitle(g.column);
      const bars = g.tasks.map((t) => {
        const label = `${t.id}: ${t.title}`;
        const bar = titled
          ? h("button", { type: "button", class: "task-bar", title: label, "aria-label": `Open ${label}`, style: `background: ${pillDot(g.column, t.needsYou)}` })
          : h("span", { class: "task-bar", title: label, style: `background-color: ${pillDot(g.column, t.needsYou)}` });
        bar.addEventListener("click", (e) => {
          // On a card, the card's own click would filter the board to the epic instead.
          e.stopPropagation();
          open(t.id);
        });
        return bar;
      });
      return h(
        "div",
        { class: `status-col col-${g.column}` },
        titled ? h("p", { class: "col-name" }, name, h("span", {}, ` ${g.tasks.length}`)) : null,
        ...(bars.length ? bars : [h("i", { class: "no-tasks" })]),
      );
    }),
  );
}
