/** How a held request to the host's agents reads in Share and the Inbox. */
import { ago } from "./agoLogic";
import type { Held } from "./room";

/** Where a held request goes once approved, as its row names it. */
export function heldTo(x: Held): string {
  if (x.hire) return `add a ${x.hire.backend === "codex" ? "Codex" : "Claude"} agent ${x.hire.name}`;
  if (x.offer) return `let their agent ${x.offer.name} join`;
  return x.cook ? `@${x.cook}` : "the Concierge";
}

/** What Approve on a held request does, in its tooltip. */
export function approveTip(x: Held): string {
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
  return `${x.hire ? "Don't add it" : x.offer ? "Don't let it join" : "Don't send it"}; ${who} is told you declined it`;
}

/** What the host is told when a request from `who` starts to wait for their Approve. */
export function heldNews(x: Held, who: string): string {
  return `${who} ${x.hire || x.offer ? "asks to" : "wrote to"} ${heldTo(x)}`;
}
