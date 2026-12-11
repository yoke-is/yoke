import { initBeads, state } from "../app";
import { controlContext, factsContext, withContext } from "../context";
import { button, h } from "../dom";
import { beadsLabel, kitchenLabel, type Project } from "../logic";
import { noticeLine, unreachableBanner, unreachableProblem } from "./status";

/** Mockup A's centred column. The thread and composer arrive with chat (chunk 2). */
export function chatView(p: Project): HTMLElement {
  const problem = unreachableProblem(p);
  return h(
    "main",
    { class: "chat" },
    problem ? unreachableBanner(p, problem) : null,
    h("div", { class: "thread" }, h("div", { class: "col" }, noticeLine(), facts(p))),
  );
}

function facts(p: Project): HTMLElement {
  const beads = state.beads.get(p.id);
  const label = beadsLabel(p.folder, beads);
  const canInit = beads === false && !!p.folder;
  return withContext(
    h(
      "dl",
      { class: "facts" },
      h("dt", {}, "Chief of staff"),
      h("dd", {}, `sous of ${kitchenLabel(p)}`),
      h("dt", {}, "Folder"),
      h("dd", {}, p.folder || "not known yet"),
      h("dt", {}, "Beads"),
      h(
        "dd",
        {},
        label,
        canInit ? " · " : null,
        canInit ? withContext(button("Run bd init", () => initBeads(p), "link"), controlContext("Set up beads in this project's folder", p)) : null,
      ),
    ),
    factsContext(p, label),
  );
}
