import { initBeads, refreshProject, state } from "../app";
import { controlContext, factsContext, withContext } from "../context";
import { button, h } from "../dom";
import { isUnreachable, kitchenLabel, type Project, type UiError } from "../logic";

/** Mockup A's centred column. The thread and composer arrive with chat (chunk 2). */
export function chatView(p: Project): HTMLElement {
  const st = state.status.get(p.id);
  const problem = st && typeof st === "object" && "kind" in st && isUnreachable(st) ? (st as UiError) : null;
  return h(
    "main",
    { class: "chat" },
    problem ? unreachableBanner(p, problem) : null,
    h(
      "div",
      { class: "thread" },
      h("div", { class: "col" }, state.notice ? h("p", { class: "notice" }, state.notice) : null, facts(p)),
    ),
  );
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

/** The error text without a leading "can't reach <host>:" the banner already says. */
export function problemDetail(host: string, message: string): string {
  const prefix = `can't reach ${host}:`;
  return message.toLowerCase().startsWith(prefix) ? message.slice(prefix.length).trim() : message;
}

function facts(p: Project): HTMLElement {
  const beads = state.beads.get(p.id);
  const label = beadsLabel(p, beads);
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
        beads === false && p.folder
          ? withContext(button("Run bd init", () => initBeads(p), "link"), controlContext("Set up beads in this project's folder", p))
          : null,
      ),
    ),
    factsContext(p, label),
  );
}

function beadsLabel(p: Project, beads: boolean | UiError | undefined): string {
  if (beads === undefined) return "checking…";
  if (beads === true) return "set up";
  if (beads === false) return p.folder ? "not set up · " : "no folder yet";
  return `can't check: ${beads.message}`;
}
