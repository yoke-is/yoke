import { render, setView } from "../app";
import { landOn, openBead } from "../board";
import { chat } from "../chat";
import { button, h } from "../dom";

const reviewing = new Map<string, string>();

/** The shared header reviews human-only tasks in the existing task drawer. */
export function needsYouReview(project: string): HTMLElement | null {
  const marks = chat.beadMarks.get(project);
  const ids = [...(chat.beadNeedsYou.get(project) ?? [])]
    .filter((id) => marks?.get(id)?.epic === false)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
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
  const previous = button("Previous task", () => show(ids[at - 1]), "");
  previous.disabled = at <= 0;
  const next = button("Next task", () => show(ids[at + 1]), "");
  next.disabled = at < 0 || at === ids.length - 1;
  return h("div", { class: "needs-you-review", role: "group", "aria-label": "Tasks needing you" },
    button(`${ids.length} task${ids.length === 1 ? " needs" : "s need"} you`, () => show(ids[0]), "review-needs-you"),
    at >= 0 ? h("span", { class: "review-position", "aria-live": "polite" }, `${at + 1} of ${ids.length}`) : null,
    at >= 0 ? previous : null,
    at >= 0 ? next : null,
    at >= 0 ? button("Close review", () => { reviewing.delete(project); render(); }, "") : null,
  );
}
