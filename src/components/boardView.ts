import { BOARD_COLUMNS, withContext } from "../context";
import { h } from "../dom";
import type { Project } from "../logic";
import { noticeLine, unreachableBanner, unreachableProblem } from "./status";

/**
 * Mockup C's look: epic cards in a strip across the top, then Backlog ·
 * Blocked · In progress · Done. Cards come from beads with the board (chunk 4);
 * until then the board says so instead of showing anything made up.
 */
export function boardView(p: Project): HTMLElement {
  const problem = unreachableProblem(p);
  const lanes = h("div", { class: "lanes" });
  for (const c of BOARD_COLUMNS) {
    lanes.append(
      withContext(
        h("section", { class: `lane${c === "Done" ? " done" : ""}` }, h("h3", {}, c)),
        { kind: "board-column", project: p.name, column: c },
      ),
    );
  }
  return h(
    "main",
    { class: "board" },
    problem ? unreachableBanner(p, problem) : null,
    noticeLine(),
    h("div", { class: "epics" }, h("p", { class: "empty-note" }, "This build doesn't read the project's beads yet, so there are no epics or tasks to show.")),
    lanes,
  );
}
