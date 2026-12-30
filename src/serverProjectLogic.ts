// A project whose tasks and chat are on the server rather than one person's Mac: the words the window
// uses for it where a project on someone's Mac would speak of that Mac.
import { ago } from "./agoLogic";
import type { RoomRole } from "./room";
import { spelled } from "./spelledName";
import { roleName } from "./roleNames";

export interface ServerPerson { id: string; name: string; photo: string | null; ring?: string | null; role: RoomRole; admitted: boolean; online: boolean; email?: string }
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
    ? `${spelled(i.host ?? "") || "Someone"} opened ${i.name ?? "a project"} to everyone at ${i.domain}. Join ${as}.`
    : `${spelled(i.host ?? "") || "Someone"} invited you to ${i.name ?? "a project"} ${as}.`;
};

/** Why joining through a domain was refused, naming the domain, as the server's code can't. */
export const notAtDomain = (domain: string) => `This project is for people at ${domain}. Log in with your ${domain} email.`;

/** An agent and whose Mac it is on. `mine`: this person's own. `otherMac`: not the one its owner's agent has the task on now. */
export interface Holder { agent: string; owner: string; mine: boolean; otherMac?: true }
export type StopOutcome = "cancelled" | "already_finished" | "not_found" | "unconfirmed";
/** A task a Mac took from the project server, as this person sees it. `board`: its Mac no longer holds it,
 *  though its agent may still run there. `stopping`: someone pressed Stop and its Mac hasn't answered. `done`: it
 *  finished before a Stop reached it. */
export interface TaskLease extends Holder {
  state: "leased" | "board" | "stopping" | "stopped" | "done";
  outcome: StopOutcome | null;
  takeover?: { at: number; from: Holder };
  /** Whether this person may stop it, or allow it again, as it stands. */
  stop: boolean;
  allow: boolean;
  /** Who may allow it again. */
  allowers: string[];
}

const macOf = (h: Holder) => `${h.mine ? "your" : `${spelled(h.owner)}'s`} ${h.otherMac ? "other " : ""}Mac`;
const onMac = (h: Holder) => `${h.agent} on ${macOf(h)}`;

/** Who took the task over, from whom and when; null when nobody did. */
export const takeoverLine = (l: TaskLease, now: number): string | null =>
  l.takeover ? `${onMac(l)} took this over from ${onMac(l.takeover.from)} ${ago(now - l.takeover.at)}.` : null;

/** How a Stop of the task stands; null when nobody pressed it. It is never called stopped before its Mac says so. */
export function stopLine(l: TaskLease): string | null {
  if (l.state === "stopping") return `Not stopped yet: ${macOf(l)} hasn't answered, and ${l.agent} may still be working.`;
  if (l.state === "done") return `The Stop came too late: ${l.agent} had already finished.`;
  if (l.state !== "stopped") return null;
  switch (l.outcome) {
    case "cancelled": return `Stopped: ${l.agent} is no longer working on this.`;
    case "already_finished": return `Stopped: ${l.agent} had already ended when the Stop reached ${macOf(l)}.`;
    case "not_found": return `Stopped: ${macOf(l)} found nothing of ${l.agent}'s running on this.`;
    default: return `Stop unconfirmed: nobody can say whether ${l.agent}'s work on this ended.`;
  }
}

/** Everything the open task says about the Mac that took it. `status`: the task's own. */
export function leaseLines(l: TaskLease, status: string, now: number): string[] {
  const over = takeoverLine(l, now), stop = stopLine(l), closed = status === "closed";
  // Nobody takes a closed task, and one opened again after it was finished is new work.
  if (l.state === "stopped" ? closed : l.state === "done" && !closed) return [];
  switch (l.state) {
    case "board": {
      // Put back by a person once its Mac had said it ended: nobody is on it.
      if (l.outcome === "cancelled" || (l.outcome && closed)) return [];
      const known = l.outcome ? `Nobody can say whether ${l.agent}'s work on this on ${macOf(l)} ended.` : `${onMac(l)} no longer holds this task, though it may still be working there.`;
      return [status === "open" ? `${known} Another agent may take it over.` : known];
    }
    case "leased": return [over ?? `${onMac(l)} has this task.`];
    case "stopped": return [over, stop, l.allow ? "No agent can take it until you allow it again." : `No agent can take it until ${l.allowers.map(spelled).join(" or ")} allows it again.`].filter((x) => x !== null);
    default: return [over, stop].filter((x) => x !== null);
  }
}

/** What the task's card on the Board says: how its Stop stands, else who took it over. */
export function leaseMark(l: TaskLease, status: string, now: number): string | null {
  if (l.state === "stopping") return "Not stopped yet";
  if (status === "closed" || l.state === "board" || l.state === "done") return null;
  if (l.state === "stopped") return l.outcome === "unconfirmed" ? "Stop unconfirmed" : "Stopped";
  return takeoverLine(l, now);
}
