import { render, setView } from "../app";
import { landOn, openBead } from "../board";
import { chat } from "../chat";
import { button, h } from "../dom";
import { iconButton } from "./icons";
import { ChevronLeft, ChevronRight } from "lucide";

/** The task each project's step-through is on; absent when it isn't stepping. */
const reviewing = new Map<string, string>();

/** The project's open tasks labelled needs-you, in id order: the Board tab's red count. An epic's
 *  label isn't a decision anyone can act on from here, so it isn't counted. */
export function needsYouTasks(project: string): string[] {
  const marks = chat.beadMarks.get(project);
  return [...(chat.beadNeedsYou.get(project) ?? [])]
    .filter((id) => marks?.get(id)?.epic === false)
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

function show(project: string, id: string) {
  reviewing.set(project, id);
  landOn(id);
  setView("board");
  openBead(id);
  render();
}

/** What clicking the red count does: opens the first task that needs the person, then each click
 *  opens the next one, back to the first after the last. */
export function stepNeedsYou(project: string) {
  const ids = needsYouTasks(project);
  if (!ids.length) return;
  const at = ids.indexOf(reviewing.get(project) ?? "");
  show(project, ids[(at + 1) % ids.length]);
}

/** While stepping: "2 of 5", Previous, Next and Done, laid below the tabs (styles.css). Null when
 *  not stepping, or when the task it was on no longer needs the person. */
export function needsYouStepper(project: string): HTMLElement | null {
  const ids = needsYouTasks(project);
  const at = ids.indexOf(reviewing.get(project) ?? "");
  if (at < 0) {
    reviewing.delete(project);
    return null;
  }
  const step = (glyph: typeof ChevronLeft, label: string, to: number) => {
    const b = iconButton(glyph, label, () => show(project, ids[to]), "review-step");
    b.disabled = to < 0 || to >= ids.length;
    return b;
  };
  return h("div", { class: "needs-you-stepper", role: "group", "aria-label": "Tasks that need you" },
    h("span", { class: "review-position", "aria-live": "polite" }, `${at + 1} of ${ids.length}`),
    step(ChevronLeft, "Previous task", at - 1),
    step(ChevronRight, "Next task", at + 1),
    button("Done", () => { reviewing.delete(project); render(); }, ""),
  );
}
