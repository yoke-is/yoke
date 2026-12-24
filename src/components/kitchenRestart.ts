import { call, refreshProject, render, showNotice, state } from "../app";
import { controlContext, withContext } from "../context";
import { button, focusKeyed, h } from "../dom";
import { plainWords, type Project } from "../logic";
import { conciergeName } from "../agentLogic";
import { connectionsRunning } from "../stopSignal";
import { NOT_RUNNING, RESTART_FAILED, RESTART_STARTING, conciergeOff, restartOf, type Restart } from "../kitchenRestartLogic";

/** The failures whose Details the person opened. */
const detailsOpen = new Set<string>();

// The panel is drawn again on every poll, and a new alert node is read out each time, so screen
// readers hear a failure from one region outside the redrawn window, a line each.
const live = document.body.appendChild(h("div", { class: "visually-hidden restart-live", "aria-live": "assertive" }));
const said = new Map<string, HTMLElement>();

/** One project's failure, by its error: the same one until its status is anything else. */
const failureKey = (project: string, details: string) => `${project}:${details}`;

/** Says each failed restart drawn in `root` that wasn't said yet, and forgets those that are over,
 *  a failed start of a Concierge that runs now among them. */
export function announceRestarts(root: ParentNode) {
  for (const id of startFailures.keys()) {
    const st = state.status.get(id);
    // A status that couldn't be read says nothing of whether it runs.
    if (st && st !== "loading" && !("kind" in st) && !conciergeOff(st)) startFailures.delete(id);
  }
  const failures = new Set([...state.status].map(([id, st]) => {
    const r = restartOf(st);
    return r?.state === "failed" ? failureKey(id, r.details) : null;
  }));
  for (const [failure, line] of said) if (!failures.has(failure)) {
    line.remove();
    said.delete(failure);
  }
  for (const note of root.querySelectorAll<HTMLElement>(".restart-failed")) {
    const failure = note.dataset.failure!;
    if (!said.has(failure)) said.set(failure, live.appendChild(h("p", {}, note.firstElementChild!.textContent!)));
  }
}

/** The agents panel's note while Yoke starts a project's agents again, or after it couldn't: plain
 *  words, a Try again, and kitchen's own error only under Details; or that they aren't running, with
 *  the button that starts them unless everything is stopped. `says` words it for agents that aren't the panel's own project's. */
export function restartNote(p: Project, r: Restart, says = r.state === "starting" ? RESTART_STARTING : r.state === "off" ? NOT_RUNNING : RESTART_FAILED): HTMLElement {
  if (r.state === "starting") return h("p", { class: "note restart-note", role: "status" }, says);
  if (r.state === "off") return h("div", { class: "note restart-off" }, h("p", {}, says), connectionsRunning() ? startConcierge(p) : null);
  const failure = failureKey(p.id, r.details);
  const retry = withContext(
    button("Try again", () => void tryAgain(p), "btn restart-retry"),
    controlContext(`Start ${p.name}'s agents again`, p),
  );
  return h("div", { class: "note restart-failed", "data-failure": failure }, h("p", {}, says), retry, detailsOf(p, r.details));
}

/** Kitchen's own error, folded; one the person opened stays open as the panel is drawn again. */
function detailsOf(p: Project, error: string): HTMLElement {
  const failure = failureKey(p.id, error);
  const details = h("details", { class: "restart-details" }, focusKeyed(h("summary", {}, "Details"), `restart-details:${p.id}`), h("p", {}, error));
  details.open = detailsOpen.has(failure);
  details.addEventListener("toggle", () => {
    if (details.isConnected) detailsOpen[details.open ? "add" : "delete"](failure);
  });
  return details;
}

/** The projects whose Concierge the person pressed Start for, until kitchen has answered: the panel
 *  is drawn again meanwhile, and its new button stays pressed. */
const startingNow = new Set<string>();
/** Kitchen's words for a start that failed, by project, until the next press or until it runs. */
const startFailures = new Map<string, string>();

/** The button that starts `p`'s Concierge, which isn't running, and its agents that stopped with it;
 *  after a start that failed, kitchen's own words under Details. */
export function startConcierge(p: Project): HTMLElement {
  const name = conciergeName(p);
  const who = name === "Concierge" ? "the Concierge" : name;
  const busy = startingNow.has(p.id);
  const b = focusKeyed(button(busy ? `Starting ${who}…` : `Start ${who}`, () => void start(p, who), "btn concierge-start"), `concierge-start:${p.id}`);
  // Not `disabled`, which would drop the keyboard's place.
  if (busy) b.setAttribute("aria-disabled", "true");
  const why = startFailures.get(p.id);
  return h("span", { class: "concierge-off" }, withContext(b, controlContext(`Start ${p.name}'s ${name}, which isn't running`, p)), why === undefined ? null : detailsOf(p, why));
}

async function start(p: Project, who: string) {
  if (startingNow.has(p.id)) return;
  startingNow.add(p.id);
  startFailures.delete(p.id);
  render();
  try {
    const why = await call<string | null>("start_concierge", { id: p.id });
    if (why) {
      startFailures.set(p.id, why);
      showNotice(`Yoke couldn't start ${who}.`);
    }
  } catch (e) {
    showNotice(plainWords(call, e));
  }
  // Read first, so the button isn't offered again over the old status.
  await refreshProject(p.id);
  startingNow.delete(p.id);
  render();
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
