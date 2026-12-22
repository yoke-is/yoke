// The room's people in an invited Owner's window, as the host's app last answered. Only an admitted
// Owner is given that list, so nobody else's window has one or asks for it.

import { call, render, state } from "./app";
import { PHOTO_RETRY_MS } from "./photos";
import { SOON } from "./renderSoon";
import { admittedOwner } from "./role";
import type { Member } from "./room";

interface Roster {
  people: Member[] | null;
  asking: boolean;
  failedAt: number | null;
  /** Who a list was already asked for. The host's app logs each ask, so someone who has left the
   *  room is asked about once, not on every redraw. */
  askedFor: Set<string>;
}

const rosters = new Map<string, Roster>();

/** Another person signed in to this browser has a roster of their own. */
function rosterOf(room: string, me: string | undefined): Roster {
  const key = JSON.stringify([room, me ?? null]);
  let r = rosters.get(key);
  if (!r) rosters.set(key, (r = { people: null, asking: false, failedAt: null, askedFor: new Set() }));
  return r;
}

/** Ask the host's app to list, admit or remove people, and keep the list it answers with. */
export async function askMembers(room: string, act: "list" | "admit" | "remove", member?: string): Promise<Member[]> {
  const r = rosterOf(room, state.joined?.member);
  const people = await call<Member[]>("guest_members", { id: room, act, ...(member ? { member } : {}) });
  if (Array.isArray(people)) r.people = people;
  return people;
}

/** The room's people as last answered, without asking; null when this window has no list. */
export function ownerRoster(room: string): Member[] | null {
  const v = admittedOwner(room);
  return v && rosterOf(room, v.member).people;
}

/** The photo address of member `id`, asking the host's app for the list when it doesn't have them yet. */
export function rosterPhoto(room: string, id: string): string | null {
  const v = admittedOwner(room);
  if (!v) return null;
  const r = rosterOf(room, v.member);
  const known = r.people?.find((m) => m.id === id);
  if (known) return known.photo ?? null;
  const ready = v.connected && v.host_online && !r.asking && Date.now() - (r.failedAt ?? -Infinity) >= PHOTO_RETRY_MS;
  if (ready && !r.askedFor.has(id)) void read(room, r, id);
  return null;
}

async function read(room: string, r: Roster, id: string) {
  r.asking = true;
  try {
    await askMembers(room, "list");
    r.askedFor.add(id);
    r.failedAt = null;
  } catch {
    r.failedAt = Date.now();
  } finally {
    r.asking = false;
  }
  render(SOON);
}
