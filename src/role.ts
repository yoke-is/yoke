// What this window is in each project. A Mac that hosts projects can also join ones on other
// people's Macs: there it is a guest, and nothing this Mac runs applies to that project. A Mac that
// hosts nothing is a guest everywhere.

import { state, type GuestView } from "./app";
import { chat } from "./chat";
import type { Project } from "./logic";
import { ownerWords } from "./ownerWords";
import { browserGuest } from "./platform";
import { featuresFor, ON_SERVER, type Access, type Features } from "./roleFeaturesLogic";
import type { Author } from "./thread";

type Id = string | null | undefined;

/** The joined room of project `id`, if this Mac joined it. */
export const joinedIn = (id: Id): GuestView | undefined => (id ? state.joined?.find((v) => v.room === id) : undefined);

/** Whether this window has a guest's layout and controls. The web app always does, also before a project is open. */
export const guestWindow = () => browserGuest || state.role === "guest";

export function isGuestIn(id: Id): boolean {
  return guestWindow() || (state.role === "host" && !!joinedIn(id));
}

/** The server's side of project `id`, when it is on the server rather than someone's Mac; else undefined. */
export const onServer = (id: Id) => joinedIn(id)?.server;

export function roleIn(id: Id): typeof state.role {
  return isGuestIn(id) ? "guest" : state.role;
}

/** `text` with the owner of shared project `id` called by name, once this Yoke has the name. Text
 *  about a project this Mac didn't join stays as it is: its owner is someone else. */
export const callOwner = (text: string, id: Id = state.selected): string => {
  const room = isGuestIn(id) ? joinedIn(id) : undefined;
  return room ? ownerWords(text, room.host?.name) : text;
};

/** Whether the project on screen is someone else's. */
export const guestHere = () => isGuestIn(state.selected);

/** The current room's Owner controls depend on admission, even on a Mac that hosts elsewhere. */
export function admittedOwner(id: Id): GuestView | null {
  const room = joinedIn(id);
  return room && isGuestIn(id) && room.access === "owner" && room.admitted
    && !room.removed && !room.deleted && !room.left_org ? room : null;
}

/** Whether the host removed this guest, stopped sharing, or no longer lets their account in: only leaving is left. */
export function shutOut(v: GuestView): boolean {
  return !!(v.deleted || v.left_org || v.removed);
}

/** Whether `id` is a joined project and this guest is shut out of it. */
export function guestShutOut(id: Id): boolean {
  const v = joinedIn(id);
  return !!v && isGuestIn(id) && shutOut(v);
}

/** Who the viewer is in project `id`: its host, an admitted Owner, or else the room role the host
 *  gave (an Owner not yet admitted, and a Team lead for now, count as a Collaborator). */
export function accessIn(id: Id): Access {
  if (!isGuestIn(id)) return "host";
  if (admittedOwner(id)) return "owner";
  const access = joinedIn(id)?.access;
  return access === "viewer" ? "viewer" : "collaborator";
}

/** What the viewer sees in project `id` beyond Build. */
export const featuresIn = (id: Id): Features => onServer(id) ? ON_SERVER : featuresFor(accessIn(id));

/** Whether project `id`'s ideas show here: on the Mac that hosts it, when its tasks are kept where
 *  Yoke can add an idea. */
export const ideasIn = (id: Id): boolean =>
  !!id && roleIn(id) === "host" && (state.projects.find((p) => p.id === id)?.task_tracker ?? "beads") === "beads";

/** The projects this Mac hosts, without the ones it joined. */
export const ownProjects = (): Project[] => state.projects.filter((p) => !isGuestIn(p.id));

export function viewerOf(v: GuestView): Author {
  return { id: v.member, name: v.name, role: "guest" };
}

/** Who "me" is in project `id`'s thread. */
export function viewerIn(id: Id): Author {
  const room = state.role === "fresh" ? undefined : joinedIn(id);
  return room ? viewerOf(room) : chat.viewer;
}
