import { state } from "../app";
import { controlContext, withContext } from "../context";
import { button, focusKeyed, h } from "../dom";
import { isRemote, type Project } from "../logic";
import { NO_SAFE_RESTART, NOT_RUNNING, RESTART_FAILED, RESTART_STARTING, START_UNCHECKED, VERSION_MISMATCH, restartOf, versionSays, type Restart } from "../kitchenRestartLogic";
import { browserGuest } from "../platform";
import { connectionsRunning } from "../stopSignal";
import { canFix, fixButton, repairNote } from "./repairSession";
import { openRepairReport, openReport } from "./reportProblem";
import { canStart, forgetStarted, heldNote, startParts, startSays } from "./startAgents";
import { openTroubleshoot } from "./troubleshoot";

/** The Details the person opened, by where each is and what it says. */
const detailsOpen = new Set<string>();

// The panel is drawn again on every poll, and a new alert node is read out each time, so screen
// readers hear a failure from one region outside the redrawn window, a line each.
// Made at the first draw: this module also loads where there is no page yet.
let region: HTMLElement | null = null;
const live = () => (region ??= document.body.appendChild(h("div", { class: "visually-hidden restart-live", "aria-live": "assertive" })));
const said = new Map<string, HTMLElement>();

/** One project's failure, by its error: the same one until its status is anything else. */
const failureKey = (project: string, details: string) => `${project}:${details}`;

/** Says each failed restart drawn in `root` that wasn't said yet, and forgets those that are over. */
export function announceRestarts(root: ParentNode) {
  forgetStarted();
  const lines = live();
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
    if (!said.has(failure)) said.set(failure, lines.appendChild(h("p", {}, note.firstElementChild!.textContent!)));
  }
}

/** A failed restart where its note isn't drawn, for `announceRestarts` alone: nothing of it shows. */
export const restartUnseen = (p: Project, r: Restart & { state: "failed" }, says = RESTART_FAILED): HTMLElement =>
  h("div", { class: "restart-unseen", hidden: "", "data-failure": failureKey(p.id, r.details) }, h("p", {}, says));

/** Kitchen's own text, closed until the person opens it. `key` tells it from every other one drawn. */
export function kitchenDetails(key: string, text: string): HTMLElement {
  const opened = `${key}:${text}`;
  const details = h("details", { class: "restart-details" }, focusKeyed(h("summary", {}, "Details"), `restart-details:${key}`), h("p", {}, text));
  details.open = detailsOpen.has(opened);
  details.addEventListener("toggle", () => {
    if (details.isConnected) detailsOpen[details.open ? "add" : "delete"](opened);
  });
  return details;
}

/** `version`: Yoke and their Kitchen don't match. `tried`: Yoke couldn't start them, so the report says how that went. */
const ticketButton = (p: Project, place: string, main: boolean, { version = false, tried = false } = {}) =>
  withContext(focusKeyed(button("File a ticket", tried ? () => openRepairReport(p.id) : openReport, main ? "btn primary" : "btn"), `restart-report:${place}:${p.id}`), controlContext(`Report that ${version ? `Yoke can't work with ${p.name}'s agents yet` : `${p.name}'s agents aren't running`}`, p));

/** What the agents panel and the chat (`place`) say while Yoke starts a project's agents again, after
 *  it couldn't, or when they aren't running: plain words, with kitchen's own only under Details. `says`
 *  words it for agents that aren't the panel's own project's. Start agents is offered where that
 *  Mac's Kitchen can bring them back safely, and the last press says there why it didn't work. While
 *  everything is stopped, Resume is what brings them back, so nothing else is offered. Agents from another
 *  version than their Mac's Kitchen get what to do about it, and no start: Kitchen would refuse it.
 *  Fix with Claude is there when the Claude Code on this Mac passed its check, else Troubleshoot, words
 *  to paste. While it is open, the note is about that alone. */
export function restartNote(p: Project, r: Restart, says = r.state === "starting" ? RESTART_STARTING : r.state === "version" ? VERSION_MISMATCH : r.state === "off" ? NOT_RUNNING : RESTART_FAILED, place: "panel" | "chat" = "panel"): HTMLElement {
  if (r.state === "starting") return h("p", { class: "note restart-note", role: "status" }, says);
  if (r.state === "version") return h("div", { class: "note restart-off restart-version" },
    h("p", {}, says),
    ...(connectionsRunning() ? [
      h("p", { class: "restart-problem" }, versionSays(r.newer, isRemote(p.kitchen.host) ? p.kitchen.host : "this Mac")),
      h("div", { class: "restart-acts" }, ticketButton(p, place, r.newer, { version: true })),
    ] : []),
    kitchenDetails(`${place}:${p.id}`, r.details));
  const repairing = repairNote(p, place);
  if (repairing) return repairing;
  const stuck = connectionsRunning() && (r.state === "failed" || r.saved);
  const offer = stuck ? canStart(p) : false;
  const can = offer === true;
  const fix = stuck ? canFix(p) : false;
  const start = can ? startParts(p, place, fix === true, r.state === "failed") : null;
  const problem = can ? startSays(p) : null;
  return h("div", { class: `note restart-${r.state}`, ...(r.state === "failed" ? { "data-failure": failureKey(p.id, r.details) } : {}) },
    h("p", {}, says),
    stuck && (offer === false || offer === "unchecked") ? h("p", { class: "restart-unsafe" }, offer === false ? NO_SAFE_RESTART : START_UNCHECKED) : null,
    ...(start?.words ?? []),
    stuck ? h("div", { class: start ? "restart-acts with-start" : "restart-acts" },
      ...(start?.acts ?? (fix ? [fixButton(p, place, true)] : [])),
      ticketButton(p, place, !start && !fix, { version: problem?.version, tried: r.state === "failed" || !!problem }),
      // A browser has no diagnostics to give.
      browserGuest || fix !== false ? null : withContext(focusKeyed(button("Troubleshoot in Claude Code", () => openTroubleshoot({ failed: r.state === "failed", otherMac: isRemote(p.kitchen.host), ...(can ? { tried: problem?.says ?? null } : {}) }), "btn"), `restart-troubleshoot:${place}:${p.id}`), controlContext(`Words to paste into Claude Code about ${p.name}'s agents not running`, p))) : null,
    kitchenDetails(`${place}:${p.id}`, problem?.details || r.details));
}

/** The same above the project's chat; null while its agents run and have their work, or can't be read. */
export function chatRestart(p: Project): HTMLElement | null {
  const r = restartOf(state.status.get(p.id));
  // Work that waits to be handed out needs the person, whatever else is said.
  const notes = r ? [restartNote(p, r, undefined, "chat")] : [repairNote(p, "chat"), heldNote(p, "chat")].filter((n) => n !== null);
  return notes.length ? h("div", { class: "restart-chat" }, ...notes) : null;
}
