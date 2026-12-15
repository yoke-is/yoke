import { render, setView } from "../app";
import { landOn, openBead } from "../board";
import { chat } from "../chat";
import { button, h } from "../dom";
import { iconButton } from "./icons";
import { ChevronLeft, ChevronRight } from "lucide";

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
  const label = `${ids.length} task${ids.length === 1 ? " needs" : "s need"} you`;
  // A narrower bar keeps only the count (styles.css); the label stays its name and tooltip.
  const start = button([h("span", { class: "needs-count" }, String(ids.length)), h("span", { class: "needs-words" }, label.slice(String(ids.length).length))], () => show(ids[0]), "review-needs-you");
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
  return h("div", { class: "needs-you-review", role: "group", "aria-label": "Tasks that need you" },
    start,
    h("span", { class: "review-position", "aria-live": "polite" }, `${at + 1} of ${ids.length}`),
    previous,
    next,
    button("Done", () => { reviewing.delete(project); render(); }, ""),
  );
}
