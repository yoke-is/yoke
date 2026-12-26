/** Whether a joiner has a name the project's people can see, before an invite lets them in. */

/** The relay hides a name that holds an email address, or one with nothing in it anyone can see
 *  (`personName` in relay/src/text.ts), and the host then sees "Someone with no name"; this is the
 *  same test. */
const ADDRESS = /[^\s@]+@[^\s@]+/;
const DRAWS_NOTHING = /[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu;
const SEEN = /[\p{L}\p{N}\p{P}\p{S}]/u;

/** The server refused a join because the account has no name it would show. */
export const NAME_NEEDED = "Add your name to your account before you join: people in the project see it.";

/** The name to show for `name`: empty when it holds nothing anyone can see, or an email address. */
export function usableName(name: string): string {
  const clean = name.trim().replace(/\s+/g, " ");
  return ADDRESS.test(clean) || !SEEN.test(clean.replace(DRAWS_NOTHING, "")) ? "" : clean;
}

/** True when the signed-in person must add a name before joining: their account has none, or only
 *  one the relay would hide (the browser's sign-in shows the address when there is no name). */
export function needsName(p: { name: string; username?: string } | null): boolean {
  return !!p && !usableName(p.name) && !usableName(p.username ?? "");
}

/** How a member with no name came in, as the relay tells the project's creator: `by` is how, absent
 *  for someone who joined before it was recorded. */
export interface Came {
  by?: string;
  domain?: string;
  at: number;
}

/** "Joined by email invite on Dec 3": what tells the project's creator who someone with no name is. */
export function joinedLine(c: Came): string {
  const how = c.by === "link" || c.by === "reusable" ? "by secret link " : c.by === "address" ? "by email invite " : c.by === "domain" && c.domain ? `through ${c.domain} ` : "";
  // The relay didn't say when.
  if (!c.at) return `Joined ${how}`.trim();
  const when = new Date(c.at);
  const day = when.toLocaleDateString([], { month: "short", day: "numeric", ...(when.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) });
  return `Joined ${how}on ${day}`;
}

/** What `seenByOthers` reads of a project this person joined. */
export interface JoinedView {
  room: string;
  removed: boolean;
  deleted?: boolean;
  left_org?: boolean;
  not_let_in?: boolean;
  other_account?: boolean;
  server?: { people: { id: string }[] };
}

/** Whether others in project `id` know this person only by their account's name: it is a project
 *  they joined, they aren't shut out of it, and someone else is in it (on a Mac, its host always is).
 *  A project shared from their own Mac shows the Mac's name in place of a missing one. */
export function seenByOthers(joined: JoinedView | null | undefined, id: string, me: string): boolean {
  if (!joined || joined.room !== id) return false;
  if (joined.removed || joined.deleted || joined.left_org || joined.not_let_in || joined.other_account) return false;
  return joined.server ? joined.server.people.some((p) => p.id !== me) : true;
}
