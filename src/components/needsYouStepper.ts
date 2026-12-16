import { render, setView, state } from "../app";
import { landOn, openBead } from "../board";
import { button, h } from "../dom";
import { iconButton } from "./icons";
import { needsYouTasks } from "./needsYouTasks";
import { ChevronLeft, ChevronRight } from "lucide";

/** The task each project's step-through is on; absent when it isn't stepping. */
const reviewing = new Map<string, string>();

/** Opens a task on the board and keeps focus on the control that asked: the bar is redrawn, so
 *  the same-named control in the new bar takes it back. */
function show(project: string, id: string) {
  const asked = (document.activeElement as HTMLElement | null)?.dataset?.step;
  reviewing.set(project, id);
  landOn(id);
  setView("board");
  openBead(id);
  render();
  if (asked && ["count", "previous", "next"].includes(asked)) document.querySelector<HTMLElement>(`.build-bar [data-step="${asked}"]`)?.focus();
}

/** What the red count does: opens the first task that needs the person, then each press opens
 *  the next one, back to the first after the last. */
export function stepNeedsYou(project: string) {
  const ids = needsYouTasks(project);
  if (!ids.length) return;
  const at = ids.indexOf(reviewing.get(project) ?? "");
  show(project, ids[(at + 1) % ids.length]);
}

/** The Board tab's red count as its own button, so keyboards and screen readers reach it. */
export function needsYouCount(project: string, count: number): HTMLButtonElement {
  const label = `Go through the ${count === 1 ? "task that needs" : `${count} tasks that need`} you`;
  const b = button(count > 99 ? "99+" : String(count), () => stepNeedsYou(project), "badge needs-step");
  b.setAttribute("aria-label", label);
  b.setAttribute("title", label);
  b.dataset.step = "count";
  return b;
}

/** While stepping on the board: "2 of 5", Previous, Next and Done, beside Chat | Board
 *  in Build's bar. Null elsewhere, and once the task it was on no longer needs the person. */
export function needsYouStepper(project: string): HTMLElement | null {
  const ids = needsYouTasks(project);
  const at = ids.indexOf(reviewing.get(project) ?? "");
  if (at < 0 || state.view !== "board") {
    reviewing.delete(project);
    return null;
  }
  const step = (glyph: typeof ChevronLeft, label: string, key: string, by: number) => {
    const b = iconButton(glyph, label, () => {
      // The list may have changed since this bar was drawn.
      const now = needsYouTasks(project);
      const to = now.indexOf(reviewing.get(project) ?? "") + by;
      if (to >= 0 && to < now.length) show(project, now[to]);
    }, "review-step");
    // aria-disabled, not disabled: a disabled button can't take focus back after the step that
    // reached the end of the list, and the click handler already ignores a step past either end.
    b.setAttribute("aria-disabled", String(at + by < 0 || at + by >= ids.length));
    // Focus lands on a new button after each step, and is read with where the step went.
    b.setAttribute("aria-describedby", "needs-you-position");
    b.dataset.step = key;
    return b;
  };
  return h("div", { class: "needs-you-stepper", role: "group", "aria-label": "Tasks that need you" },
    h("span", { class: "review-position", id: "needs-you-position" }, `${at + 1} of ${ids.length}`),
    step(ChevronLeft, "Previous task", "previous", -1),
    step(ChevronRight, "Next task", "next", 1),
    button("Done", () => { reviewing.delete(project); render(); }, ""),
  );
}
