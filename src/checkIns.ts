// Who used Yoke with a shared project in front of them lately. This window tells the host's app when
// its own person does, saying only that; People reads the answers while it is open.

import { call, render, selectedProject, state } from "./app";
import { inFront } from "./attention";
import { agesOf, READ_MS, SEND_MS, type Read } from "./checkInsLogic";
import { startPoll, stopPoll } from "./components/previewPoll";
import { browserGuest } from "./platform";
import { SOON } from "./renderSoon";
import { isGuestIn, joinedIn, onServer } from "./role";
import { connectionsRunning } from "./stopSignal";

/** Whether the project's host can be told or asked. A project on the server has its own list of who is online. */
function reachable(id: string): boolean {
  // The browser runs nothing to stop, and never reads a stop.
  if ((!browserGuest && !connectionsRunning()) || onServer(id)) return false;
  if (!isGuestIn(id)) return true;
  const v = joinedIn(id);
  return !!v && v.connected && v.host_online && v.admitted && !v.removed;
}

const sent = new Map<string, number>();

/** The person did something in this window: they have the project on screen in front of them. */
function used() {
  const p = selectedProject();
  if (!p || !inFront() || (state.mode.kind !== "view" && state.mode.kind !== "people") || !reachable(p.id)) return;
  const since = Date.now() - (sent.get(p.id) ?? -Infinity);
  if (since >= 0 && since < SEND_MS) return;
  sent.set(p.id, Date.now());
  // An older host's app doesn't know what this is, and nobody is shown it.
  void call("check_in", { id: p.id }).catch(() => {});
}

export function startCheckIns() {
  // Once the click or key has done its work: it may be what opened the project.
  const later = () => void setTimeout(used, 0);
  for (const does of ["click", "keyup", "wheel"]) document.addEventListener(does, later, { capture: true, passive: true });
  window.addEventListener("focus", later);
}

/** What the host's app last said, by project; null when it couldn't be asked or didn't know. */
const reads = new Map<string, Read | null>();
const reading = new Set<string>();

/** Who checked in to `project`, as last read: undefined before the first answer. Asks while People is drawn. */
export function checkIns(project: string): Read | null | undefined {
  // What was read the last time People was open may be long out of date.
  if (startPoll(poll, READ_MS, "check-ins")) reads.clear();
  if (!reads.has(project)) void read(project);
  return reachable(project) ? reads.get(project) : null;
}

/** One round: stops once People is gone, and waits while the window is hidden. */
function poll() {
  const p = selectedProject();
  if (!p || state.mode.kind !== "people") return stopPoll("check-ins");
  if (!document.hidden) void read(p.id);
}

async function read(id: string) {
  // A host slow to answer is asked again only once it has.
  if (reading.has(id)) return;
  reading.add(id);
  try {
    const ages = reachable(id) ? agesOf(await call("check_ins", { id })) : null;
    reads.set(id, ages && { ages, at: Date.now() });
  } catch {
    // A failed ask leaves the last answer to run out.
    if (!reads.has(id)) reads.set(id, null);
  } finally {
    reading.delete(id);
  }
  // Even with nothing new, so each age stays right.
  if (state.mode.kind === "people") render(SOON);
}
