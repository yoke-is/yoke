import { call, state } from "../app";
import { boardView as beadsBoard } from "../board";
import { h } from "../dom";
import type { Project } from "../logic";
import { noticeLine, unreachableBanner, unreachableProblem } from "./status";

/** Mockup C's board (epic strip, four lanes, card drawer) under the shared toolbar. */
export function boardView(p: Project): HTMLElement {
  const problem = unreachableProblem(p);
  return h("main", { class: "board" }, problem ? unreachableBanner(p, problem) : null, noticeLine(), beadsBoard(p, call, state.role === "guest"));
}
