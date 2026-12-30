// What a person's card says about them: from what this Mac knows of the project's room.

import { authorName, type Author } from "./thread";
import { spelled } from "./spelledName";
import { roleName } from "./roleNames";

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
  /** Their role in the project; null when this window isn't told it. */
  role: string | null;
  photo: string | null;
  /** The colour they chose, where this window knows it. */
  ring?: string | null;
  /** Their account's id, where this window knows it. */
  id: string | null;
  /** A fact a reader needs that the role doesn't give, such as no longer being let in. */
  note: string | null;
}

/** `members`: the room's people as the host's app knows them, else null.
 *  `host`: the host's name, photo, colour and id as an invited person's Yoke was given them, else null. */
export function personFacts(
  who: Author,
  members: readonly KnownMember[] | null,
  host: { name: string; photo?: string | null; ring?: string | null; id?: string | null } | null,
): PersonFacts {
  if (who.role === "host") {
    return { name: spelled(host?.name.trim() ?? "") || authorName(who), role: "Owner, runs this project", photo: host?.photo ?? null, ring: host?.ring, id: host?.id ?? null, note: null };
  }
  const m = who.id ? members?.find((x) => x.id === who.id) : undefined;
  const name = spelled(m?.name.trim() ?? "") || authorName(who);
  if (!m) {
    return { name, role: null, photo: null, id: who.id ?? null, note: members ? "No longer in this project." : null };
  }
  return {
    name,
    role: roleName(m.role ?? "collaborator"),
    photo: m.photo ?? null,
    ring: m.ring,
    id: m.id,
    note: m.admitted ? null : "Waiting to be let in.",
  };
}
