// Shared rendering for chat and board ID pills; callers supply current bead data and navigation.
import { beadLabel, priorityLabel, type BeadMark, type Column } from "../boardLogic";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { markIcon } from "./beadMark";
import { chiclet } from "./chiclet";

export function beadPill(id: string, open: () => void, { mark, column, priority, size, taskTitle, showPriority = true }: {
  taskTitle?: string; mark?: BeadMark; column?: Column; priority?: number | null; showPriority?: boolean; size?: { code: string; meaning: string } | null;
} = {}): HTMLElement {
  const kids: (HTMLElement | SVGElement | string)[] = [markIcon(mark, column)];
  if (showPriority && priority !== undefined) {
    const prio = chiclet(priority);
    prio.setAttribute("aria-hidden", "true");
    kids.push(prio);
  }
  if (size) kids.push(h("span", { class: "size-pill", title: `Size ${size.code}: ${size.meaning}` }, size.code));
  kids.push(beadLabel(id, mark?.epic));
  const pill = button(kids, open, "chip bead-pill");
  const name = priority !== undefined ? (priorityLabel(priority) ?? "No priority") : null;
  const label = taskTitle ? `${beadLabel(id, mark?.epic)}: ${taskTitle}` : id;
  if (taskTitle) pill.setAttribute("aria-label", `Open ${label}${mark ? ` · ${mark.words}` : ""}${name ? ` · ${name}` : ""}`);
  pill.title = `${label}${mark ? ` · ${mark.words}${name ? ` · ${name}` : ""}` : ""} · open on the board`;
  return withContext(pill, controlContext(`Open bead ${id} on the board`));
}
