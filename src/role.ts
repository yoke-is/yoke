// What this window is in each project. A Mac that hosts projects can also join one on someone
// else's Mac: there it is a guest, and nothing this Mac runs applies to that project. A Mac that
// hosts nothing is a guest everywhere.

import { state, type GuestView } from "./app";
import { chat } from "./chat";
import type { Project } from "./logic";
import type { Author } from "./thread";

type Id = string | null | undefined;

export function isGuestIn(id: Id): boolean {
  return state.role === "guest" || (state.role === "host" && !!id && state.joined?.room === id);
}

export function roleIn(id: Id): typeof state.role {
  return isGuestIn(id) ? "guest" : state.role;
}

/** Whether the project on screen is someone else's. */
export const guestHere = () => isGuestIn(state.selected);

/** The current room's Owner controls depend on admission, even on a Mac that hosts elsewhere. */
export function admittedOwner(id: Id): GuestView | null {
  const room = state.joined;
  return room && room.room === id && isGuestIn(id) && room.access === "owner" && room.admitted
    && !room.removed && !room.deleted && !room.left_org ? room : null;
}

/** Whether the host removed this guest, stopped sharing, or no longer lets their account in: only leaving is left. */
export function shutOut(v: GuestView): boolean {
  return !!(v.deleted || v.left_org || v.removed);
}

/** Whether `id` is the joined project and this guest is shut out of it. */
export function guestShutOut(id: Id): boolean {
  const v = state.joined;
  return !!v && v.room === id && isGuestIn(id) && shutOut(v);
}

/** The projects this Mac hosts, without the one it joined. */
export const ownProjects = (): Project[] => state.projects.filter((p) => !isGuestIn(p.id));

export function viewerOf(v: GuestView): Author {
  return { id: v.member, name: v.name, role: "guest" };
}

/** Who "me" is in project `id`'s thread. */
export function viewerIn(id: Id): Author {
  return state.role === "host" && isGuestIn(id) ? viewerOf(state.joined!) : chat.viewer;
}
