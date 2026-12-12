import { call, render, state } from "../app";
import { chat, noteBeads, tellConcierge, threadTurns } from "../chat";
import type { Bead } from "../boardLogic";
import { boardView as beadsBoard } from "../board";
import { h } from "../dom";
import type { Project } from "../logic";
import { noticeLine, unreachableBanner, unreachableProblem } from "./status";
import { conciergeName } from "../agentLogic";
import { mentionsOf } from "../mentionsLogic";
import { jumpToMessage } from "./chatView";

/** The board's own poll keeps the toolbar's blocked badge current; nothing else outside the board needs redrawing. */
function onBeads(id: string, beads: Bead[]) {
  const was = chat.blocked.get(id);
  noteBeads(id, beads);
  if (chat.blocked.get(id) !== was) render();
}

/** Mockup C's board (epic strip, four lanes, card drawer) under the shared toolbar. */
export function boardView(p: Project): HTMLElement {
  const problem = unreachableProblem(p);
  const omitted = state.role === "guest" ? (state.joined?.omitted_beads ?? 0) : 0;
  const note = omitted ? h("p", { class: "notice" }, `${omitted} more task${omitted === 1 ? "" : "s"} on the host's board didn't fit and aren't shown here.`) : null;
  return h(
    "main",
    { class: "board" },
    problem ? unreachableBanner(p, problem) : null,
    noticeLine(),
    note,
    beadsBoard(p, call, state.role === "guest", (text) => tellConcierge(p, text), (beads) => onBeads(p.id, beads), {
      // The board keeps these from its first render: read the project as it is now.
      mentions: (id) => mentionsOf(threadTurns(p.id), id, chat.viewer, conciergeName(state.projects.find((x) => x.id === p.id) ?? p)),
      jump: (key) => jumpToMessage(p.id, key),
    }),
  );
}
