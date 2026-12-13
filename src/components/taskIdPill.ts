// Shared task/epic identity and metadata, independent of the caller's navigation state.
import { beadLabel, priorityLabel, type BeadMark, type Column } from "../boardLogic";
import { h } from "../dom";
import { chiclet } from "./chiclet";
import { markIcon } from "./beadMark";

export interface TaskPillData {
  id: string;
  mark?: BeadMark;
  column?: Column;
  /** Undefined until metadata has loaded; null means explicitly unprioritized. */
  priority?: number | null;
  size?: string;
}

/** One visual pill, with a native ID button and an optional sibling priority editor. */
export function taskIdPill(data: TaskPillData, open: () => void, priorityControl?: HTMLElement, passive = false): HTMLElement {
  const { id, mark, priority, size } = data;
  const label = beadLabel(id, mark?.epic);
  const details = [mark?.words, priority === undefined ? null : priorityLabel(priority) ?? "No priority", size ? `Size ${size}` : null].filter(Boolean);
  const content = [markIcon(mark, data.column), h("span", { class: "pill-id" }, label)];
  const opener = passive ? h("span", { class: "pill-open" }, ...content) : h("button", { type: "button", class: "pill-open" }, ...content);
  if (!passive) opener.setAttribute("aria-label", `Open ${label}${details.length ? ` · ${details.join(" · ")}` : ""}`);
  const prio = priorityControl ?? (priority === undefined ? null : chiclet(priority));
  const pill = h("span", { class: "chip bead-pill task-id-pill", title: `${id}${details.length ? ` · ${details.join(" · ")}` : ""} · open on the board`, ...(mark ? { style: `--dot: ${mark.color}` } : {}), ...(mark?.epic ? { "data-epic-pill": "" } : {}) }, opener, prio || size ? " " : null, prio || size ? h("span", { class: "pill-badges" }, prio, size ? " " : null, size ? h("span", { class: "size pill-size", title: `Size ${size}` }, size) : null) : null);
  // A reference inside a draggable card opens its target instead of dragging the parent.
  if (!passive) {
    pill.addEventListener("pointerdown", e => e.stopPropagation());
    pill.addEventListener("click", e => { e.stopPropagation(); open(); });
  }
  return pill;
}
