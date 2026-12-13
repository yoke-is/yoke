import { call, render, state } from "../app";
import { lightFactsChange, noteBeads, tellConcierge, threadTurns } from "../chat";
import { lightCounts, type Bead } from "../boardLogic";
import { boardView as beadsBoard } from "../board";
import { h } from "../dom";
import type { Project } from "../logic";
import { beadMentions } from "../thread";
import { showInChat } from "./chatView";
import { noticeLine, unreachableBanner, unreachableProblem } from "./status";

/** The board's own poll keeps the toolbar's blocked badge and the sidebar's status square current;
 *  nothing else outside the board needs redrawing. */
function onBeads(id: string, beads: Bead[]) {
  const changed = lightFactsChange(id, lightCounts(beads));
  noteBeads(id, beads);
  if (changed) render();
}

/** Mockup C's board (epic strip, four lanes, card drawer) under the shared toolbar. */
export function boardView(p: Project): HTMLElement {
  const problem = unreachableProblem(p);
  const omitted = state.role === "guest" ? (state.joined?.omitted_beads ?? 0) : 0;
  const note = omitted ? h("p", { class: "notice" }, `${omitted} more task${omitted === 1 ? "" : "s"} on the host's board didn't fit and aren't shown here.`) : null;
  return h("main", { class: "board" }, problem ? unreachableBanner(p, problem) : null, noticeLine(), note, beadsBoard(p, call, state.role === "guest", (text) => tellConcierge(p, text), (beads) => onBeads(p.id, beads), {
    mentions: (id) => beadMentions(threadTurns(p.id), id),
    show: (key) => showInChat(p.id, key),
  }));
}
