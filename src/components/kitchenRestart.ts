import { call, refreshProject, showNotice, state } from "../app";
import { controlContext, withContext } from "../context";
import { button, focusKeyed, h } from "../dom";
import { plainWords, type Project } from "../logic";
import { NOT_RUNNING, RESTART_FAILED, RESTART_STARTING, restartOf, type Restart } from "../kitchenRestartLogic";

/** The failures whose Details the person opened. */
const detailsOpen = new Set<string>();

// The panel is drawn again on every poll, and a new alert node is read out each time, so screen
// readers hear a failure from one region outside the redrawn window, a line each.
const live = document.body.appendChild(h("div", { class: "visually-hidden restart-live", "aria-live": "assertive" }));
const said = new Map<string, HTMLElement>();

/** One project's failure, by its error: the same one until its status is anything else. */
const failureKey = (project: string, details: string) => `${project}:${details}`;

/** Says each failed restart drawn in `root` that wasn't said yet, and forgets those that are over. */
export function announceRestarts(root: ParentNode) {
  const failures = new Set([...state.status].map(([id, st]) => {
    const r = restartOf(st);
    return r?.state === "failed" ? failureKey(id, r.details) : null;
  }));
  for (const [failure, line] of said) if (!failures.has(failure)) {
    line.remove();
    said.delete(failure);
  }
  for (const note of root.querySelectorAll<HTMLElement>(".restart-failed, .restart-unseen")) {
    const failure = note.dataset.failure!;
    if (!said.has(failure)) said.set(failure, live.appendChild(h("p", {}, note.firstElementChild!.textContent!)));
  }
}

/** A failed restart where its note isn't drawn, for `announceRestarts` alone: nothing of it shows. */
export const restartUnseen = (p: Project, r: Restart & { state: "failed" }, says = RESTART_FAILED): HTMLElement =>
  h("div", { class: "restart-unseen", hidden: "", "data-failure": failureKey(p.id, r.details) }, h("p", {}, says));

/** The agents panel's note while Yoke starts a project's agents again, or after it couldn't: plain
 *  words, a Try again, and kitchen's own error only under Details; or that they aren't running. `says` words it for agents that
 *  aren't the panel's own project's. */
export function restartNote(p: Project, r: Restart, says = r.state === "starting" ? RESTART_STARTING : r.state === "off" ? NOT_RUNNING : RESTART_FAILED): HTMLElement {
  if (r.state === "starting") return h("p", { class: "note restart-note", role: "status" }, says);
  if (r.state === "off") return h("p", { class: "note restart-off" }, says);
  const failure = failureKey(p.id, r.details);
  const retry = withContext(
    button("Try again", () => void tryAgain(p), "btn restart-retry"),
    controlContext(`Start ${p.name}'s agents again`, p),
  );
  const details = h("details", { class: "restart-details" }, focusKeyed(h("summary", {}, "Details"), `restart-details:${p.id}`), h("p", {}, r.details));
  details.open = detailsOpen.has(failure);
  details.addEventListener("toggle", () => {
    if (details.isConnected) detailsOpen[details.open ? "add" : "delete"](failure);
  });
  return h("div", { class: "note restart-failed", "data-failure": failure }, h("p", {}, says), retry, details);
}

async function tryAgain(p: Project) {
  try {
    const why = await call<string | null>("retry_kitchen_restart", { id: p.id });
    if (why) showNotice(why);
    // It has started, and can fail again before the next read: that failure is a new one.
    else state.status.set(p.id, { kind: "restarting", message: RESTART_STARTING });
  } catch (e) {
    showNotice(plainWords(call, e));
  }
  await refreshProject(p.id);
}
