/** How a held request to the host's agents reads in Share and the Inbox. */
import { ago } from "./agoLogic";
import type { Held } from "./room";

/** Where a held request goes once approved, as its row names it. */
export function heldTo(x: Held): string {
  if (x.hire) return `add a ${x.hire.backend === "codex" ? "Codex" : "Claude"} agent ${x.hire.name}`;
  if (x.offer) return `let their agent ${x.offer.name} join`;
  return x.cook ? `@${x.cook}` : "the Concierge";
}

/** Where a new agent is: `waiting` for Approve, `queued` behind another one starting, waiting
 *  for `room` on the Mac, `starting`,
 *  or `failed` and waiting for Retry or Deny. Every other request is `waiting`. */
export function hireStep(x: Held): "waiting" | "queued" | "room" | "starting" | "failed" {
  if (!x.hire) return "waiting";
  if (x.hire.no_room) return "room";
  return x.hire.start?.state ?? (x.approved ? "queued" : "waiting");
}

/** Whether it waits for the host to press something. */
export function needsHost(x: Held): boolean {
  const step = hireStep(x);
  return step === "waiting" || step === "failed";
}

/** What an approved new agent is doing, or why it didn't start; null for anything else. */
export function hireNote(x: Held): string | null {
  switch (hireStep(x)) {
    case "queued": return "Queued. New agents start one at a time, and this one starts by itself when it's its turn.";
    case "room": return x.hire!.unchecked ? "Waiting. Yoke can't check for room on the Mac that runs this project's agents right now. This one starts by itself once there is room." : "Waiting for room. The Mac that runs this project's agents is full, and this one starts by itself when an agent stops or room frees.";
    case "starting": return `Starting ${x.hire!.name}…`;
    case "failed": return `Failed: ${(x.hire!.start as { error: string }).error.replace(/\.$/, "")}.`;
    default: return null;
  }
}

/** The button that lets a held request go. */
export function approveLabel(x: Held): string {
  return hireStep(x) === "failed" ? "Retry" : "Approve";
}

/** The button that turns a held request down. */
export function denyLabel(x: Held): string {
  return hireStep(x) === "room" ? "Cancel" : "Deny";
}

/** What Approve on a held request does, in its tooltip. */
export function approveTip(x: Held): string {
  if (hireStep(x) === "failed") return `Try to start ${x.hire!.name} again`;
  if (x.offer) return `Let ${x.offer.name} join; it runs on their Mac, and isn't asked about again`;
  return x.hire ? `Start ${x.hire.name} on your Mac and your agent login now` : `Send it to ${heldTo(x)} now`;
}

/** How long ago it was held, or null for one an older Yoke held without a time. */
export function heldSince(x: Held, now = Date.now()): string | null {
  return x.held_at === undefined ? null : heldAgo(x.held_at, now);
}

/** "held 12 min ago", for a request held at `at` (ms). The clock tick redraws it from `data-held-at`. */
export function heldAgo(at: number, now = Date.now()): string {
  return `held ${ago(now - at)}`;
}

/** What Deny on a held request does, in its tooltip, for `who` sent it. */
export function denyTip(x: Held, who: string): string {
  if (hireStep(x) === "failed") return `Stop trying to add it; ${who} is told why it didn't start`;
  return `${x.hire ? "Don't add it" : x.offer ? "Don't let it join" : "Don't send it"}; ${who} is told you declined it`;
}

/** What the host is told when a request from `who` starts to wait for their Approve. */
export function heldNews(x: Held, who: string): string {
  return `${who} ${x.hire || x.offer ? "asks to" : "wrote to"} ${heldTo(x)}`;
}
