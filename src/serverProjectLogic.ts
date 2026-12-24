// A project whose tasks and chat are on the server rather than one person's Mac: the words the window
// uses for it where a project on someone's Mac would speak of that Mac.
import type { RoomRole } from "./room";
import { roleName } from "./roleNames";

export interface ServerPerson { id: string; name: string; photo: string | null; role: RoomRole; admitted: boolean; online: boolean; email?: string }
/** `domain`: the project is open to everyone with a verified email there, not invited by address. */
export interface Invitation { project: string; name: string | null; role: string; host: string; domain?: string }

/** Where a request to an agent stands, or null once its answer says so. The server keeps a request for
 *  the agent's owner, so "waiting" is for their Mac, and one that may have run is never called done. */
export function requestLine(request: { state: string; reason?: string } | undefined, name: string, answered: boolean): string | null {
  switch (request?.state) {
    case "taken": return answered ? null : `${name} has it`;
    case "done": return answered ? null : `${name} finished without a reply`;
    case "cancelled": return "Cancelled";
    case "expired":
      return request.reason === "time" ? `Never ran: ${name}'s Mac didn't take it in time`
        : request.reason === "stopped" ? `Never ran: ${name} was stopped`
        : `Never ran: ${name}'s owner left the project`;
    case "unconfirmed":
      return request.reason === "time" ? `${name}'s Mac took it and never said it finished, so nobody can say whether it ran`
        : `${name}'s owner left after taking it, so nobody can say whether it ran`;
    default: return answered ? null : `Waiting for ${name}'s Mac to take it`;
  }
}

/** What to do about an invite sent to an address of theirs that can't use one. It shows whether or not
 *  anyone sent one, so it never says that one waits. */
export const uncountedWords = (addresses: string[]): string | null => addresses.length
  ? `Invites sent to ${addresses.join(" or ")} can't be used with this sign-in. If someone invited you there, ask them for a secret link.`
  : null;

/** An invite as the person invited reads it. */
export const invitationWords = (i: Invitation) => {
  const role = roleName(i.role);
  const as = `as ${/^[AEIOU]/.test(role) ? "an" : "a"} ${role}`;
  return i.domain
    ? `${i.host || "Someone"} opened ${i.name ?? "a project"} to everyone at ${i.domain}. Join ${as}.`
    : `${i.host || "Someone"} invited you to ${i.name ?? "a project"} ${as}.`;
};

/** Why joining through a domain was refused, naming the domain, as the server's code can't. */
export const notAtDomain = (domain: string) => `This project is for people at ${domain}. Log in with your ${domain} email.`;
