// What this window is in each project. A Mac that hosts projects can also join one on someone
// else's Mac: there it is a guest, and nothing this Mac runs applies to that project. A Mac that
// hosts nothing is a guest everywhere.

import { state, type GuestView } from "./app";
import { chat } from "./chat";
import type { Project } from "./logic";
import { ownerWords } from "./ownerWords";
import { featuresFor, ON_SERVER, type Access, type Features } from "./roleFeaturesLogic";
import type { Author } from "./thread";

type Id = string | null | undefined;

export function isGuestIn(id: Id): boolean {
  return state.role === "guest" || (state.role === "host" && !!id && state.joined?.room === id);
}

/** The server's side of project `id`, when it is on the server rather than someone's Mac; else undefined. */
export const onServer = (id: Id) => (id && state.joined?.room === id ? state.joined.server : undefined);

export function roleIn(id: Id): typeof state.role {
  return isGuestIn(id) ? "guest" : state.role;
}

/** `text` with the owner of the open shared project called by name, once this Yoke has the name. Text
 *  about another project stays as it is: its owner is someone else. */
export const callOwner = (text: string, id: Id = state.selected): string =>
  isGuestIn(id) && id === state.joined?.room ? ownerWords(text, state.joined?.host?.name) : text;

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

/** Who the viewer is in project `id`: its host, an admitted Owner, or else the room role the host
 *  gave (an Owner not yet admitted, and a Team lead for now, count as a Collaborator). */
export function accessIn(id: Id): Access {
  if (!isGuestIn(id)) return "host";
  if (admittedOwner(id)) return "owner";
  const access = state.joined?.access;
  return access === "viewer" ? "viewer" : "collaborator";
}

/** What the viewer sees in project `id` beyond Build. */
export const featuresIn = (id: Id): Features => onServer(id) ? ON_SERVER : featuresFor(accessIn(id));

/** Whether project `id`'s ideas show here: on the Mac that hosts it, when its tasks are kept where
 *  Yoke can add an idea. */
export const ideasIn = (id: Id): boolean =>
  !!id && roleIn(id) === "host" && (state.projects.find((p) => p.id === id)?.task_tracker ?? "beads") === "beads";

/** The projects this Mac hosts, without the one it joined. */
export const ownProjects = (): Project[] => state.projects.filter((p) => !isGuestIn(p.id));

export function viewerOf(v: GuestView): Author {
  return { id: v.member, name: v.name, role: "guest" };
}

/** Who "me" is in project `id`'s thread. */
export function viewerIn(id: Id): Author {
  return state.role === "host" && isGuestIn(id) ? viewerOf(state.joined!) : chat.viewer;
}
