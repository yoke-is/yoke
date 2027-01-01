// The people in a project, as this window knows them: on the host's Mac, the host and everyone
// admitted to the project's room; in a guest's window, the host, the guest, and the Owners and
// Collaborators the host's app sends with the tasks, then the Viewers (none from an older Yoke, and
// not in the web app, whose own list leaves them out). A project on the server lists everyone in it.

import { call, render } from "./app";
import type { Project } from "./logic";
import { sentChoices } from "./accountableLogic";
import { ownRing } from "./ownRing";
import { ringFor } from "./ringLogic";
import { NO_NAME, personMentions, wholeNameMentions, type Person, type PersonMention } from "./peopleMentionLogic";
import { isGuestIn, joinedIn } from "./role";
import { admittedMembers } from "./room";
import { signedInPerson } from "./signin";

/** How often a guest's window asks the host's app again who is in the room. */
const GUEST_READ_MS = 60_000;

const HOST_RETRY_MS = 30_000;
let hostName: string | null = null;
let askingHost = false;
const guestPeople = new Map<string, { people: Person[]; at: number }>();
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
 *  left out even under a name they have since changed. Each has their colour where the app gave their
 *  id: an older one gives names alone, and a name two of them share can't say whose id it is. */
function sentPeople(id: string, sent: { people?: unknown; choices?: unknown; viewers?: unknown } | null): Person[] {
  const self = joinedIn(id)?.member;
  const names = Array.isArray(sent?.people) ? sent.people.filter((n): n is string => typeof n === "string") : [];
  const members = sentChoices(sent?.choices, []).flatMap((c) => (typeof c === "string" ? [] : [c]));
  const viewers: { id: string; name?: unknown }[] = Array.isArray(sent?.viewers) ? sent.viewers.filter((v) => typeof v?.id === "string" && v.id !== self) : [];
  const seen = viewers.flatMap((v) => (typeof v.name === "string" ? [{ name: v.name, ring: ringFor({ id: v.id, name: v.name }) }] : []));
  return [...names.map((name) => {
    const named = members.filter((m) => m.name === name);
    return named.length === 1 ? { name, ring: ringFor(named[0]) } : { name };
  }), ...seen];
}

function roomPeople(p: Project): Person[] {
  const read = guestPeople.get(p.id);
  if ((!read || Date.now() - read.at > GUEST_READ_MS) && !askingGuest.has(p.id)) {
    askingGuest.add(p.id);
    void call<{ people?: unknown; choices?: unknown; viewers?: unknown } | null>("room_accountable", { id: p.id })
      .then((sent) => {
        const people = sentPeople(p.id, sent);
        const before = JSON.stringify(guestPeople.get(p.id)?.people ?? []);
        guestPeople.set(p.id, { people, at: Date.now() });
        if (JSON.stringify(people) !== before) render();
      }, () => guestPeople.set(p.id, { people: read?.people ?? [], at: Date.now() }))
      .finally(() => askingGuest.delete(p.id));
  }
  return read?.people ?? [];
}

/** The project's people, the person at this Mac marked `self`. */
export function projectPeople(p: Project): Person[] {
  if (isGuestIn(p.id)) {
    const room = joinedIn(p.id);
    if (!room) return [];
    const self = { name: room.name, self: true, ring: ownRing() };
    if (room.server) {
      const others = room.server.people.filter((m) => m.admitted && m.id !== room.member && m.name !== NO_NAME);
      return [self, ...others.map((m) => ({ id: m.id, name: m.name, photo: m.photo, ring: ringFor(m) }))];
    }
    const host = room.host?.name.trim() ? [{ name: room.host.name, photo: room.host.photo, ring: ringFor({ id: room.host_id, name: room.host.name }) }] : [];
    const others = room.people?.map((name) => ({ name })) ?? roomPeople(p);
    return [...host, self, ...others.filter((x) => x.name !== NO_NAME)];
  }
  const members = admittedMembers(p).map((m) => ({ id: m.id, name: m.name, photo: m.photo, ring: ringFor(m) }));
  // Without a room there is no one else to mention.
  return members.length ? [{ name: ownName(), self: true, ring: ownRing() }, ...members] : [];
}

/** Who can be mentioned: in a project no one else has joined, the person at this Mac alone, to leave themself reminders. */
function mentionable(p: Project): Person[] {
  const people = projectPeople(p);
  return people.length || isGuestIn(p.id) || !ownName() ? people : [{ name: ownName(), self: true, ring: ownRing() }];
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
