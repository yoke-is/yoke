// The people in a project, as this window knows them: on the host's Mac, the host and everyone
// admitted to the project's room; in a guest's window, the host, the guest, and the Owners and
// Collaborators the host's app sends with the tasks, then the Viewers (none from an older Yoke, and
// not in the web app, whose own list leaves them out). A project on the server lists everyone in it.

import { call, render } from "./app";
import type { Project } from "./logic";
import { NO_NAME, personMentions, wholeNameMentions, type Person, type PersonMention } from "./peopleMentionLogic";
import { isGuestIn, joinedIn } from "./role";
import { admittedMembers } from "./room";
import { signedInPerson } from "./signin";

/** How often a guest's window asks the host's app again who is in the room. */
const GUEST_READ_MS = 60_000;

const HOST_RETRY_MS = 30_000;
let hostName: string | null = null;
let askingHost = false;
const guestPeople = new Map<string, { names: string[]; at: number }>();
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

/** Everyone else in the room of project `id`, as the host's app sends them with the tasks: who may be
 *  Accountable, then the Viewers (none from an older Yoke). A Viewer has an id, so this person is
 *  left out even under a name they have since changed. */
function sentNames(id: string, sent: { people?: unknown; viewers?: unknown } | null): string[] {
  const self = joinedIn(id)?.member;
  const people: unknown[] = Array.isArray(sent?.people) ? sent.people : [];
  const viewers: { id?: unknown; name?: unknown }[] = Array.isArray(sent?.viewers) ? sent.viewers.filter((v) => typeof v?.id === "string" && v.id !== self) : [];
  return [...people, ...viewers.map((v) => v.name)].filter((n): n is string => typeof n === "string");
}

function roomNames(p: Project): string[] {
  const read = guestPeople.get(p.id);
  if ((!read || Date.now() - read.at > GUEST_READ_MS) && !askingGuest.has(p.id)) {
    askingGuest.add(p.id);
    void call<{ people?: unknown; viewers?: unknown } | null>("room_accountable", { id: p.id })
      .then((sent) => {
        const names = sentNames(p.id, sent);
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
    const room = joinedIn(p.id);
    if (!room) return [];
    const self = { name: room.name, self: true };
    if (room.server) {
      const others = room.server.people.filter((m) => m.admitted && m.id !== room.member && m.name !== NO_NAME);
      return [self, ...others.map((m) => ({ id: m.id, name: m.name, photo: m.photo }))];
    }
    const host = room.host?.name.trim() ? [{ name: room.host.name, photo: room.host.photo }] : [];
    return [...host, self, ...(room.people ?? roomNames(p)).filter((name) => name !== NO_NAME).map((name) => ({ name }))];
  }
  const members = admittedMembers(p).map((m) => ({ id: m.id, name: m.name, photo: m.photo }));
  // Without a room there is no one else to mention.
  return members.length ? [{ name: ownName(), self: true }, ...members] : [];
}

/** Who can be mentioned: in a project no one else has joined, the person at this Mac alone, to leave themself reminders. */
function mentionable(p: Project): Person[] {
  const people = projectPeople(p);
  return people.length || isGuestIn(p.id) || !ownName() ? people : [{ name: ownName(), self: true }];
}

/** The project's people as @-mention handles, clear of the handles in `taken`. */
export const peopleMentions = (p: Project, taken: Iterable<string>): PersonMention[] => personMentions(p.id, mentionable(p), taken);

/** The project's people by their whole names (see `wholeNameMentions`). */
export const wholeNames = (p: Project): PersonMention[] => wholeNameMentions(p.id, mentionable(p));

/** The host's handles by their Mac's account name, while they go by another: a member's window knows
 *  them by it until their agents arrive, so a mention by it is of them too. Clear of `taken`, and of
 *  a first name anyone else in the project has. */
export function accountHandles(p: Project, taken: Iterable<string>): string[] {
  if (isGuestIn(p.id) || !hostName || hostName === ownName()) return [];
  const people = [...projectPeople(p).filter((x) => !x.self), { name: hostName, self: true }];
  return personMentions(p.id, people, taken).filter((m) => m.person.self).map((m) => m.handle);
}
