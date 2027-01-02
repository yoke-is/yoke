// What this window is in each project. A Mac that hosts projects can also join ones on other
// people's Macs: there it is a guest, and nothing this Mac runs applies to that project. A Mac that
// hosts nothing is a guest everywhere.

import { state, type GuestView } from "./app";
import { chat } from "./chat";
import type { Project } from "./logic";
import { ownerWords } from "./ownerWords";
import { browserGuest } from "./platform";
import { featuresFor, ON_SERVER, type Access, type Features } from "./roleFeaturesLogic";
import { spelled } from "./spelledName";
import type { Author } from "./thread";

type Id = string | null | undefined;

/** The joined room of project `id`, if this Mac joined it. */
export const joinedIn = (id: Id): GuestView | undefined => (id ? state.joined?.find((v) => v.room === id) : undefined);

/** The room this browser is still joining, which its project list doesn't have yet. */
export const pendingJoin = (): GuestView | undefined => (browserGuest ? state.joined?.find((v) => !v.member) : undefined);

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
  return room ? ownerWords(text, spelled(room.host?.name ?? "")) : text;
};

/** Whether the project on screen is someone else's. */
export const guestHere = () => isGuestIn(state.selected);

/** The current room's Owner controls depend on admission, even on a Mac that hosts elsewhere. */
export function admittedOwner(id: Id): GuestView | null {
  const room = joinedIn(id);
  return room && isGuestIn(id) && room.access === "owner" && room.admitted
    && !room.removed && !room.deleted && !room.left_org ? room : null;
}

/** Whether the person can rename the threads they see in project `id`: the host, or someone let in who
 *  isn't a Viewer, through the host's app. A project on the server has none to ask. */
export function mayNameThreads(id: Id): boolean {
  if (!isGuestIn(id)) return true;
  const room = joinedIn(id);
  return !!room && room.admitted && !shutOut(room) && !room.server
    && (room.access === "owner" || room.access === "lead" || room.access === "collaborator");
}

/** Why this guest can't get back in to a project, when only leaving it is left; null when they aren't shut out. */
export function shutOutWhy(v: GuestView): string | null {
  if (v.deleted) return v.server ? "This project was deleted" : "The owner stopped sharing this project";
  if (v.left_org) return "This project no longer lets your Yoke account in";
  return v.removed ? "The owner removed you from this project" : null;
}

/** Whether the host removed this guest, stopped sharing, or no longer lets their account in: only leaving is left. */
export const shutOut = (v: GuestView): boolean => shutOutWhy(v) !== null;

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

/** What the viewer sees in project `id` beyond Build. An invited person's Deploy is the merge queue,
 *  which the project's Mac sends only to someone let in. */
export function featuresIn(id: Id): Features {
  if (onServer(id)) return ON_SERVER;
  const features = featuresFor(accessIn(id)), v = joinedIn(id);
  if (!isGuestIn(id) || (v?.admitted && !shutOut(v))) return features;
  return { ...features, deploy: false };
}

/** Whether the viewer may see the latest pictures of project `id`'s agents: its host, or an Owner the host let in. */
export const seesPictures = (id: Id): boolean => !isGuestIn(id) || !!admittedOwner(id);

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
