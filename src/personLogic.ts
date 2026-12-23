// What a person's card says about them: from what this Mac knows of the project's room.

import { authorName, type Author } from "./thread";

export interface KnownMember {
  id: string;
  name: string;
  photo?: string | null;
  ring?: string | null;
  admitted: boolean;
  role?: string;
}

export interface PersonFacts {
  name: string;
  /** Their role in the project, or what is known of it. */
  role: string;
  photo: string | null;
  /** The colour they chose, where this window knows it. */
  ring?: string | null;
  /** Their account's id, where this window knows it. */
  id: string | null;
  /** A fact a reader needs that the role doesn't give, such as no longer being let in. */
  note: string | null;
}

const ROLE: Record<string, string> = { owner: "Owner", lead: "Team lead", collaborator: "Collaborator", viewer: "Viewer" };

/** `members`: the room's people as the host's app (or an invited Owner) knows them, else null.
 *  `host`: the host's name, photo, colour and id as an invited person's Yoke was given them, else null. */
export function personFacts(
  who: Author,
  members: readonly KnownMember[] | null,
  host: { name: string; photo?: string | null; ring?: string | null; id?: string | null } | null,
): PersonFacts {
  if (who.role === "host") {
    return { name: host?.name.trim() || authorName(who), role: "Owner, runs this project", photo: host?.photo ?? null, ring: host?.ring, id: host?.id ?? null, note: null };
  }
  const m = who.id ? members?.find((x) => x.id === who.id) : undefined;
  const name = m?.name.trim() || authorName(who);
  if (!m) {
    return { name, role: "Invited", photo: null, id: who.id ?? null, note: members ? "No longer in this project." : null };
  }
  return {
    name,
    role: `${ROLE[m.role ?? "collaborator"] ?? "Collaborator"}, invited`,
    photo: m.photo ?? null,
    ring: m.ring,
    id: m.id,
    note: m.admitted ? null : "Waiting to be let in.",
  };
}
