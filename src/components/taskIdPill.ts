// Shared task/epic identity and metadata, independent of the caller's navigation state.
import { beadLabel, priorityLabel, type BeadMark, type Column } from "../boardLogic";
import { h } from "../dom";
import { chiclet } from "./chiclet";
import { markIcon } from "./beadMark";

export interface TaskPillData {
  id: string;
  mark?: BeadMark;
  /** Whether it is an epic, for a bead without a mark. */
  epic?: boolean;
  column?: Column;
  /** Undefined until metadata has loaded; null means explicitly unprioritized. */
  priority?: number | null;
  size?: string;
}

export interface TaskPillOptions {
  priorityControl?: HTMLElement;
  /** A surrounding native control already owns the action, as on an epic card. */
  passive?: boolean;
  stopPropagation?: boolean;
  action?: string;
}

/** One visual pill, with a native ID button and an optional sibling priority editor. */
export function taskIdPill(data: TaskPillData, open: () => void, { priorityControl, passive = false, stopPropagation = false, action = "Open on the board" }: TaskPillOptions = {}): HTMLElement {
  const { id, mark, priority, size } = data;
  const label = beadLabel(id, mark?.epic ?? data.epic);
  const details = [mark?.words, priority === undefined ? null : priorityLabel(priority) ?? "No priority", size ? `Size ${size}` : null].filter(Boolean);
  const content = [markIcon(mark, data.column), h("span", { class: "pill-id" }, label)];
  const opener = passive ? h("span", { class: "pill-open" }, ...content) : h("button", { type: "button", class: "pill-open" }, ...content);
  if (!passive) opener.setAttribute("aria-label", `${label} · ${action}${details.length ? ` · ${details.join(" · ")}` : ""}`);
  const prio = priorityControl ?? (priority === undefined ? null : chiclet(priority));
  const pill = h("span", { class: "chip bead-pill task-id-pill", title: `${label}${details.length ? ` · ${details.join(" · ")}` : ""}${passive ? "" : ` · ${action.toLowerCase()}`}`, ...(mark ? { style: `--dot: ${mark.color}` } : {}), ...(mark?.epic ? { "data-epic-pill": "" } : {}) }, opener, prio || size ? " " : null, prio || size ? h("span", { class: "pill-badges", ...(!priorityControl ? { "aria-hidden": "true" } : {}) }, prio, size ? " " : null, size ? h("span", { class: "size pill-size", "aria-hidden": "true", title: `Size ${size}` }, size) : null) : null);
  if (passive) {
    pill.dataset.passive = "";
    pill.setAttribute("role", "img");
    pill.setAttribute("aria-label", [label, ...details].join(" · "));
  }
  // A reference inside a draggable card opens its target instead of dragging the parent.
  if (!passive) {
    if (stopPropagation) pill.addEventListener("pointerdown", e => e.stopPropagation());
    pill.addEventListener("click", e => {
      if (stopPropagation) e.stopPropagation();
      if (priorityControl?.contains(e.target as Node)) return;
      open();
    });
  }
  return pill;
}
