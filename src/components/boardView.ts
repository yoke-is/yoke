import { call, render, state } from "../app";
import { noteBeads, tellConcierge } from "../chat";
import { boardView as beadsBoard } from "../board";
import { h } from "../dom";
import type { Project } from "../logic";
import { noticeLine, unreachableBanner, unreachableProblem } from "./status";

/** Mockup C's board (epic strip, four lanes, card drawer) under the shared toolbar. */
export function boardView(p: Project): HTMLElement {
  const problem = unreachableProblem(p);
  const omitted = state.role === "guest" ? (state.joined?.omitted_beads ?? 0) : 0;
  const note = omitted ? h("p", { class: "notice" }, `${omitted} more task${omitted === 1 ? "" : "s"} on the host's board didn't fit and aren't shown here.`) : null;
  return h("main", { class: "board" }, problem ? unreachableBanner(p, problem) : null, noticeLine(), note, beadsBoard(p, call, state.role === "guest", (text) => tellConcierge(p, text), (beads) => noteBeads(p.id, beads) && render()));
}
