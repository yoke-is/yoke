/** How a held request to the host's agents reads in Share and the Inbox. */
import type { Held } from "./room";

/** Where a held request goes once approved, as its row names it. */
export function heldTo(x: Held): string {
  if (x.hire) return `add a ${x.hire.backend === "codex" ? "Codex" : "Claude"} agent ${x.hire.name}`;
  return x.cook ? `@${x.cook}` : "the Concierge";
}

/** What Approve on a held request does, in its tooltip. */
export function approveTip(x: Held): string {
  return x.hire ? `Start ${x.hire.name} on your Mac and your agent login now` : `Send it to ${heldTo(x)} now`;
}

/** What Deny on a held request does, in its tooltip, for `who` sent it. */
export function denyTip(x: Held, who: string): string {
  return `${x.hire ? "Don't add it" : "Don't send it"}; ${who} is told you declined it`;
}
