import { initBeads, refreshProject, state } from "../app";
import { controlContext, factsContext, withContext } from "../context";
import { button, h } from "../dom";
import { beadsLabel, isUnreachable, kitchenLabel, problemDetail, type Project, type UiError } from "../logic";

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

/** The last action's result; shown in whichever view is open. */
export function noticeLine(): HTMLElement | null {
  return state.notice ? h("p", { class: "notice" }, state.notice) : null;
}

/** The project's kitchen error when it's "can't reach" (or a timeout). */
export function unreachableProblem(p: Project): UiError | null {
  const st = state.status.get(p.id);
  return st && typeof st === "object" && "kind" in st && isUnreachable(st) ? st : null;
}

export function unreachableBanner(p: Project, e: UiError): HTMLElement {
  return withContext(
    h(
      "div",
      { class: "banner" },
      h("span", {}, h("strong", {}, `Can't reach ${p.kitchen.host}.`), " ", problemDetail(p.kitchen.host, e.message)),
      h("span", { class: "spacer" }),
      withContext(button("Try again", () => refreshProject(p.id), "btn"), controlContext(`Retry reaching ${p.kitchen.host}`, p)),
    ),
    { kind: "status", project: p.name, problem: e.message },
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
