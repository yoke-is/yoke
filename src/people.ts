// The people in a project, as this window knows them: on the host's Mac, the host and everyone
// admitted to the project's room; in a guest's window, the host, the guest, and the Owners and
// Collaborators the host's app sends with the tasks (Viewers aren't sent).

import { call, render, state } from "./app";
import type { Project } from "./logic";
import { ownRing } from "./ownRing";
import { personMentions, type Person, type PersonMention } from "./peopleMentionLogic";
import { isGuestIn } from "./role";
import { ringFor } from "./ringLogic";
import { admittedMembers, roomMembers } from "./room";
import { signedInPerson } from "./signin";

/** How often a guest's window asks the host's app again who is in the room. */
const GUEST_READ_MS = 60_000;

const HOST_RETRY_MS = 30_000;
let hostName: string | null = null;
let askingHost = false;
const guestPeople = new Map<string, { names: string[]; at: number }>();
const askingGuest = new Set<string>();

function ownName(): string {
  if (hostName === null && !askingHost) {
    askingHost = true;
    void call<string>("host_name")
      .then((n) => {
        hostName = typeof n === "string" ? n : "";
        render();
      }, () => {
        // Asked again after a while: a failed read isn't the answer.
        setTimeout(() => {
          hostName = null;
          render();
        }, HOST_RETRY_MS);
        hostName = "";
      })
      .finally(() => {
        askingHost = false;
      });
  }
  return signedInPerson()?.name?.trim() || hostName || "";
}

/** The colour of the person `who` is in `p`, chosen or not, as this window knows them: by their account's
 *  id, or the host by name where an invited person's window was given no id for an agent's owner. */
export function ringIn(p: Project, who: { id?: string | null; name: string }): string {
  if (!isGuestIn(p.id)) return ringFor(roomMembers(p)?.find((m) => !!who.id && m.id === who.id) ?? who);
  const room = state.joined;
  // Their own as it is now, rather than as the host last sent it.
  if (who.id && who.id === room?.member) return ownRing();
  const host = room?.host;
  if (host && (who.id ? who.id === room.host_id : who.name.trim() === host.name.trim())) return ringFor({ ...host, id: room.host_id });
  return ringFor({ ...who, ring: who.id ? room?.rings?.[who.id] : null });
}

function roomNames(p: Project): string[] {
  const read = guestPeople.get(p.id);
  if ((!read || Date.now() - read.at > GUEST_READ_MS) && !askingGuest.has(p.id)) {
    askingGuest.add(p.id);
    void call<{ people?: unknown } | null>("room_accountable", { id: p.id })
      .then((sent) => {
        const names = Array.isArray(sent?.people) ? sent.people.filter((n): n is string => typeof n === "string") : [];
        const before = JSON.stringify(guestPeople.get(p.id)?.names ?? []);
        guestPeople.set(p.id, { names, at: Date.now() });
        if (JSON.stringify(names) !== before) render();
      }, () => guestPeople.set(p.id, { names: read?.names ?? [], at: Date.now() }))
      .finally(() => askingGuest.delete(p.id));
  }
  return read?.names ?? [];
}

/** The project's people, the person at this Mac marked `self`. */
export function projectPeople(p: Project): Person[] {
  if (isGuestIn(p.id)) {
    const room = state.joined;
    if (!room || room.room !== p.id) return [];
    const host = room.host?.name.trim() ? [{ name: room.host.name, photo: room.host.photo, ring: ringFor({ ...room.host, id: room.host_id }) }] : [];
    return [...host, { name: room.name, self: true, ring: ownRing() }, ...roomNames(p).map((name) => ({ name }))];
  }
  const members = admittedMembers(p).map((m) => ({ id: m.id, name: m.name, photo: m.photo, ring: ringFor(m) }));
  // Without a room there is no one else to mention.
  return members.length ? [{ name: ownName(), self: true, ring: ownRing() }, ...members] : [];
}

/** The project's people as @-mention handles, clear of the handles in `taken`. In a project no
 *  one else has joined, the person at this Mac alone, to leave themself reminders. */
export function peopleMentions(p: Project, taken: Iterable<string>): PersonMention[] {
  const people = projectPeople(p);
  if (people.length || isGuestIn(p.id) || !ownName()) return personMentions(p.id, people, taken);
  return personMentions(p.id, [{ name: ownName(), self: true, ring: ownRing() }], taken);
}
