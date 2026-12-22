import { call, refreshProject, showNotice } from "../app";
import { controlContext, withContext } from "../context";
import { button, focusKeyed, h } from "../dom";
import { plainWords, type Project } from "../logic";
import { RESTART_FAILED, RESTART_STARTING, type Restart } from "../kitchenRestartLogic";

/** The failures whose Details the person opened. */
const detailsOpen = new Set<string>();

// The panel is drawn again on every poll, and a new alert node is read out each time, so screen
// readers hear a failure from one region outside the redrawn window, a line each.
const live = document.body.appendChild(h("div", { class: "visually-hidden restart-live", "aria-live": "assertive" }));
const said = new Map<string, HTMLElement>();

/** Says each failed restart newly drawn in `root`, and forgets those no longer there. */
export function announceRestarts(root: ParentNode) {
  const shown = new Map([...root.querySelectorAll<HTMLElement>(".restart-failed")].map((note) => [note.dataset.failure!, note.firstElementChild!.textContent!]));
  for (const failure of said.keys()) if (!shown.has(failure)) forget(failure);
  for (const [failure, says] of shown) if (!said.has(failure)) said.set(failure, live.appendChild(h("p", {}, says)));
}

function forget(failure: string) {
  said.get(failure)?.remove();
  said.delete(failure);
}

/** The agents panel's note while Yoke starts a project's agents again, or after it couldn't: plain
 *  words, a Try again, and kitchen's own error only under Details. `says` words it for agents that
 *  aren't the panel's own project's. */
export function restartNote(p: Project, r: Restart, says = r.state === "starting" ? RESTART_STARTING : RESTART_FAILED): HTMLElement {
  if (r.state === "starting") return h("p", { class: "note restart-note", role: "status" }, says);
  const failure = `${p.id}:${r.details}`;
  const retry = withContext(
    button("Try again", () => void tryAgain(p, failure), "btn restart-retry"),
    controlContext(`Start ${p.name}'s agents again`, p),
  );
  const details = h("details", { class: "restart-details" }, focusKeyed(h("summary", {}, "Details"), `restart-details:${p.id}`), h("p", {}, r.details));
  details.open = detailsOpen.has(failure);
  details.addEventListener("toggle", () => {
    if (details.isConnected) detailsOpen[details.open ? "add" : "delete"](failure);
  });
  return h("div", { class: "note restart-failed", "data-failure": failure }, h("p", {}, says), retry, details);
}

async function tryAgain(p: Project, failure: string) {
  try {
    const why = await call<string | null>("retry_kitchen_restart", { id: p.id });
    if (why) showNotice(why);
    // It can fail again before the window sees it start: that is said too, in the same words or not.
    else forget(failure);
  } catch (e) {
    showNotice(plainWords(call, e));
  }
  await refreshProject(p.id);
}
