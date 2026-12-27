// The people in a project, as this window knows them: on the host's Mac, the host and everyone
// admitted to the project's room; in a guest's window, the host, the guest, and the Owners and
// Collaborators the host's app sends with the tasks (Viewers aren't sent). A project on the server
// lists everyone in it.

import { call, render } from "./app";
import type { Project } from "./logic";
import { NO_NAME, personMentions, sentPeople, type Person, type PersonMention } from "./peopleMentionLogic";
import { isGuestIn, joinedIn } from "./role";
import { admittedMembers } from "./room";
import { signedInPerson } from "./signin";

/** How often a guest's window asks the host's app again who is in the room. */
const GUEST_READ_MS = 60_000;

const HOST_RETRY_MS = 30_000;
let hostName: string | null = null;
let askingHost = false;
const guestPeople = new Map<string, { sent: unknown; at: number }>();
const askingGuest = new Set<string>();

/** The name of the person at this Mac, or "" until it is known. */
export function ownName(): string {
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

/** Who may be Accountable in a guest's project, as the host's app last sent it. */
function roomSent(p: Project): unknown {
  const read = guestPeople.get(p.id);
  if ((!read || Date.now() - read.at > GUEST_READ_MS) && !askingGuest.has(p.id)) {
    askingGuest.add(p.id);
    void call<{ host?: unknown; people?: unknown; choices?: unknown } | null>("room_accountable", { id: p.id })
      .then((answer) => {
        const sent = { host: answer?.host, people: answer?.people, choices: answer?.choices };
        const before = JSON.stringify(guestPeople.get(p.id)?.sent ?? {});
        guestPeople.set(p.id, { sent, at: Date.now() });
        if (JSON.stringify(sent) !== before) render();
      }, () => guestPeople.set(p.id, { sent: read?.sent, at: Date.now() }))
      .finally(() => askingGuest.delete(p.id));
  }
  return read?.sent;
}

/** The project's people, the person at this Mac marked `self`. */
export function projectPeople(p: Project): Person[] {
  if (isGuestIn(p.id)) {
    const room = joinedIn(p.id);
    if (!room) return [];
    const self = { id: room.member, name: room.name, self: true, viewer: room.access === "viewer" };
    if (room.server) {
      const others = room.server.people.filter((m) => m.admitted && m.id !== room.member && m.name !== NO_NAME);
      return [self, ...others.map((m) => ({ id: m.id, name: m.name, photo: m.photo, viewer: m.role === "viewer" }))];
    }
    const hostId = room.host_id ?? room.host?.id;
    const host = room.host?.name.trim() ? [{ id: hostId, name: room.host.name, photo: room.host.photo, host: true }] : [];
    const others = room.people ?? sentPeople(roomSent(p), room, { id: hostId, named: host.length > 0 });
    return [...host, self, ...others.filter((x) => x.name !== NO_NAME)];
  }
  // The host on another Mac of theirs is a member too, with their own account's id.
  const me = signedInPerson()?.user_id;
  const members = admittedMembers(p).filter((m) => !me || m.id !== me).map((m) => ({ id: m.id, name: m.name, photo: m.photo, viewer: m.role === "viewer" }));
  // Without a room there is no one else to mention.
  return members.length ? [{ id: me, name: ownName(), self: true, host: true }, ...members] : [];
}

/** The project's people as @-mention handles, clear of the handles in `taken`. In a project no
 *  one else has joined, the person at this Mac alone, to leave themself reminders. */
export function peopleMentions(p: Project, taken: Iterable<string>): PersonMention[] {
  const people = projectPeople(p);
  if (people.length || isGuestIn(p.id) || !ownName()) return personMentions(p.id, people, taken);
  return personMentions(p.id, [{ name: ownName(), self: true }], taken);
}

/** The host's handles by their Mac's account name, while they go by another: a member's window knows
 *  them by it until their agents arrive, so a mention by it is of them too. Clear of `taken`, and of
 *  a first name anyone else in the project has. */
export function accountHandles(p: Project, taken: Iterable<string>): string[] {
  if (isGuestIn(p.id) || !hostName || hostName === ownName()) return [];
  const people = [...projectPeople(p).filter((x) => !x.self), { id: signedInPerson()?.user_id, name: hostName, self: true, host: true }];
  return personMentions(p.id, people, taken).filter((m) => m.person.self).map((m) => m.handle);
}
