// The room's people in an invited Owner's window, as the host's app last answered. Only an admitted
// Owner is given that list, so nobody else's window has one or asks for it.

import { call, render } from "./app";
import { PHOTO_RETRY_MS, photoAt } from "./photos";
import { browserGuest } from "./platform";
import { SOON } from "./renderSoon";
import { admittedOwner, joinedIn } from "./role";
import type { Member } from "./room";

interface Roster {
  people: Member[] | null;
  asking: boolean;
  failedAt: number | null;
  /** Who a list was already asked for. The host's app logs each ask, so someone who has left the
   *  room is asked about once, not on every redraw. */
  askedFor: Set<string>;
  /** Who was drawn without being in the list while an ask is out: its answer settles them all. */
  wanted: Set<string>;
}

const rosters = new Map<string, Roster>();

/** Another person signed in to this browser has a roster of their own. */
function rosterOf(room: string, me: string | undefined): Roster {
  const key = JSON.stringify([room, me ?? null]);
  let r = rosters.get(key);
  if (!r) rosters.set(key, (r = { people: null, asking: false, failedAt: null, askedFor: new Set(), wanted: new Set() }));
  return r;
}

/** Ask the host's app to list, admit or remove people, and keep the list it answers with. */
export async function askMembers(room: string, act: "list" | "admit" | "remove", member?: string): Promise<Member[]> {
  const r = rosterOf(room, joinedIn(room)?.member);
  const people = await call<Member[]>("guest_members", { id: room, act, ...(member ? { member } : {}) });
  if (Array.isArray(people)) r.people = people;
  return people;
}

/** This window's own list for `room`; null unless it is an admitted Owner's, and in the browser, which
 *  can't show members' photos, all the list is read for here. */
function ownRoster(room: string): Roster | null {
  const v = browserGuest ? null : admittedOwner(room);
  return v && rosterOf(room, v.member);
}

/** Whether the owner's Yoke can be asked for `room`'s list now: online, and not within a minute of a failed ask. */
function reachable(room: string, r: Roster): boolean {
  const v = joinedIn(room);
  return !!v?.connected && v.host_online && Date.now() - (r.failedAt ?? -Infinity) >= PHOTO_RETRY_MS;
}

/** What a message kept from an earlier draw needs drawing again for: the people, whether each one's
 *  photo has loaded, and whether a list that couldn't be asked for then can be now. */
export function rosterKey(room: string): unknown {
  const r = ownRoster(room);
  return r && [reachable(room, r), r.people && photoKey(r.people)];
}

/** Each person's name and colour, and their photo and whether it has loaded. */
export const photoKey = (people: readonly Member[]) => people.map((m) => [m.id, m.name, m.ring ?? null, m.photo ?? null, !!photoAt(m.photo)]);

/** The photo address of member `id`, asking the host's app for the list when it doesn't have them yet. */
export function rosterPhoto(room: string, id: string): string | null {
  const r = ownRoster(room);
  if (!r) return null;
  const known = r.people?.find((m) => m.id === id);
  if (known) return known.photo ?? null;
  if (r.askedFor.has(id) || !reachable(room, r)) return null;
  r.wanted.add(id);
  if (!r.asking) void read(room, r);
  return null;
}

async function read(room: string, r: Roster) {
  r.asking = true;
  try {
    await askMembers(room, "list");
    for (const id of r.wanted) r.askedFor.add(id);
    r.failedAt = null;
  } catch {
    r.failedAt = Date.now();
    // Nothing else may redraw a quiet chat when it is time to ask again.
    setTimeout(() => render(SOON), PHOTO_RETRY_MS);
  } finally {
    r.wanted.clear();
    r.asking = false;
  }
  render(SOON);
}
