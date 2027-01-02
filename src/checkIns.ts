// Who used Yoke with a shared project in front of them lately. This window tells the host's app when
// its own person does, saying only that; People reads the answers while it is open.

import { call, render, selectedProject, state } from "./app";
import { inFront } from "./attention";
import { agesOf, READ_MS, RETRY_MS, SEND_MS, type Read } from "./checkInsLogic";
import { startPoll, stopPoll } from "./components/previewPoll";
import type { UiError } from "./logic";
import { browserGuest } from "./platform";
import { SOON } from "./renderSoon";
import { isGuestIn, joinedIn, onServer } from "./role";
import { mayBeShared } from "./room";
import { connectionsRunning } from "./stopSignal";

/** Whether the project's host can be told or asked. A project on the server has its own list of who is online. */
function reachable(id: string): boolean {
  // The browser runs nothing to stop, and never reads a stop.
  if ((!browserGuest && !connectionsRunning()) || onServer(id)) return false;
  if (!isGuestIn(id)) return true;
  const v = joinedIn(id);
  return !!v && v.connected && v.host_online && v.admitted && !v.removed;
}

/** When the next check-in may go, by project. */
const next = new Map<string, number>();

/** The person did something in this window: they have the project on screen in front of them. */
function used() {
  const p = selectedProject();
  if (!p || !inFront() || (state.mode.kind !== "view" && state.mode.kind !== "people") || !reachable(p.id)) return;
  // Nobody is there to be told.
  if (!isGuestIn(p.id) && !mayBeShared(p.id)) return;
  const now = Date.now();
  const wait = (next.get(p.id) ?? now) - now;
  // A wait past the longest one means the clock was set back.
  if (wait > 0 && wait <= SEND_MS) return;
  next.set(p.id, now + SEND_MS);
  void call("check_in", { id: p.id }).catch((e: Partial<UiError> | null) => {
    // Refused before it was sent: just connected, this Yoke hasn't heard from the host's app yet. Any
    // other failure can come after it left.
    if (/^waiting for .*library/i.test(e?.message ?? "")) next.set(p.id, Date.now() + RETRY_MS);
  });
}

export function startCheckIns() {
  // Once the click or key has done its work: it may be what opened the project.
  const later = () => void setTimeout(used, 0);
  for (const does of ["click", "keyup", "wheel", "touchend"]) document.addEventListener(does, later, { capture: true, passive: true });
  window.addEventListener("focus", later);
  // What People says stood still while the window was hidden.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden || state.mode.kind !== "people") return;
    render(SOON);
    poll();
  });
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
  // From before the ask, so an answer held up on the way (this Mac slept) reads as older, not newer.
  const at = Date.now();
  try {
    const ages = reachable(id) ? agesOf(await call("check_ins", { id })) : null;
    reads.set(id, ages && { ages, at });
  } catch {
    // A failed ask leaves the last answer to run out.
    if (!reads.has(id)) reads.set(id, null);
  } finally {
    reading.delete(id);
  }
  // Even with nothing new, so each age stays right.
  if (state.mode.kind === "people") render(SOON);
}
