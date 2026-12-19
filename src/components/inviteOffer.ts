// Whether this window offers Invite people for a project, and why it's greyed out when it is.
import { state } from "../app";
import type { Project } from "../logic";
import { browserGuest } from "../platform";
import { admittedOwner, featuresIn } from "../role";

/** Null when Invite people isn't offered at all; otherwise `unavailable` says why it is shown disabled. */
export function inviteOffer(p: Project): { unavailable?: string } | null {
  if (!featuresIn(p.id).invite) return null;
  // An admitted Owner sees it while the relay is down, greyed out; the host waits for the relay.
  if (!state.relayUp && !admittedOwner(p.id)) return null;
  return {
    unavailable: browserGuest ? "Invite people from Yoke for Mac." : !state.relayUp ? "Yoke is waiting for a connection to sharing." : undefined,
  };
}
