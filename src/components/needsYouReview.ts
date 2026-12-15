import { render, setView } from "../app";
import { landOn, openBead } from "../board";
import { chat } from "../chat";
import { button, h } from "../dom";
import { icon, iconButton } from "./icons";
import { ChevronLeft, ChevronRight, Hand } from "lucide";

/** The task each project's review is on; absent when it isn't reviewing. */
const reviewing = new Map<string, string>();

/** The project's open tasks labelled needs-you, in id order. An epic's label isn't a decision
 *  anyone can act on from here, so it isn't counted. */
export function needsYouTasks(project: string): string[] {
  const marks = chat.beadMarks.get(project);
  return [...(chat.beadNeedsYou.get(project) ?? [])]
    .filter((id) => marks?.get(id)?.epic === false)
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

/** "N tasks need you": opens the first such task's panel, then steps through the rest one at a
 *  time. The panel shows what the task needs from the person. Null when nothing needs them. */
export function needsYouReview(project: string): HTMLElement | null {
  const ids = needsYouTasks(project);
  if (!ids.length) {
    reviewing.delete(project);
    return null;
  }
  const show = (id: string) => {
    reviewing.set(project, id);
    landOn(id);
    setView("board");
    openBead(id);
    render();
  };
  const at = ids.indexOf(reviewing.get(project) ?? "");
  const words = ids.length === 1 ? " task needs you" : " tasks need you";
  const label = `${ids.length}${words}`;
  // A narrower bar keeps only the hand and the count (styles.css); the label stays its name and
  // tooltip. The hand keeps the count from reading as the Board tab's red badge beside it.
  const start = button([icon(Hand, 13), h("span", { class: "needs-count" }, String(ids.length)), h("span", { class: "needs-words" }, words)], () => show(ids[0]), "review-needs-you");
  start.setAttribute("aria-label", label);
  start.setAttribute("title", label);
  if (at < 0) return h("div", { class: "needs-you-review", role: "group", "aria-label": "Tasks that need you" }, start);
  const step = (glyph: typeof ChevronLeft, label: string, to: number) => {
    const b = iconButton(glyph, label, () => show(ids[to]), "review-step");
    b.disabled = to < 0 || to >= ids.length;
    return b;
  };
  const previous = step(ChevronLeft, "Previous task", at - 1);
  const next = step(ChevronRight, "Next task", at + 1);
  // The stepping controls drop below the chip (styles.css), so stepping never widens the bar.
  return h("div", { class: "needs-you-review", role: "group", "aria-label": "Tasks that need you" },
    start,
    h("div", { class: "review-stepper" },
      h("span", { class: "review-position", "aria-live": "polite" }, `${at + 1} of ${ids.length}`),
      previous,
      next,
      button("Done", () => { reviewing.delete(project); render(); }, ""),
    ),
  );
}
