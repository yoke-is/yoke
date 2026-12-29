// What a person's panel lists of them, apart from the DOM: the messages they sent and the Library
// items they added, newest first.

import type { LibraryItem } from "./libraryLogic";
import { mentionsAny } from "./peopleMentionLogic";
import { routeFor } from "./questionRoutes";
import { eventKey, isMine, turns, waitingAsks, type Author, type ChatEvent, type Turn } from "./thread";

/** The messages `who` wrote, newest first; one sent to several agents at once is listed once. */
export function sentBy(turns: readonly Turn[], who: Author): Turn[] {
  const seen = new Set<string>();
  return turns
    .filter((t) => isMine(t, who))
    .sort((a, b) => b.at - a.at)
    .filter((t) => {
      const key = t.group_id ?? t.id;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/** The Library items added under `name`, newest first. The Library records who added an item by
 *  name only, so two people of one name share these. */
export function addedBy(items: readonly LibraryItem[], name: string): LibraryItem[] {
  const folded = name.trim().toLowerCase();
  if (!folded) return [];
  return items.filter((i) => i.added_by.trim().toLowerCase() === folded).sort((a, b) => b.added_at - a.added_at);
}

/** How the chat names a person People lists: the project's owner (`owner`, People's first entry),
 *  or a room member by their sign-in id. A Mac's account, or a name with no account, wrote nothing
 *  the chat can tell apart: null. `joined`: the viewer is an invited person, member `member`. */
export function authorOf(person: { key: string; name: string; you: boolean; mac: string | null }, owner: boolean, joined: { member: string } | null): Author | null {
  if (person.mac !== null) return null;
  if (owner) return { name: person.name, role: "host" };
  if (person.you && joined) return { id: joined.member, name: person.name, role: "guest" };
  return person.key.startsWith("id:") ? { id: person.key.slice(3), name: person.name, role: "guest" } : null;
}

/** The agents' questions in the chat that wait on `who`'s answer: the answers to their own messages
 *  the lines that @-name them (`handles`), and the questions that wait on them alone. `inbox`: `who` is the project's owner in their own
 *  window, where it is all the Inbox calls Needs your answer, which is relative to that viewer. */
export function asksFor(events: ChatEvent[], who: Author, reachable: ReadonlySet<string>, handles: readonly string[], inbox: boolean): (ChatEvent & { text: string })[] {
  const asks = waitingAsks(events, who, reachable).flatMap((e) => ("text" in e && typeof e.text === "string" ? [e as ChatEvent & { text: string }] : []));
  if (inbox) return asks;
  const theirs = new Set(turns(events).filter((t) => isMine(t, who)).map((t) => t.id));
  return asks.filter((e) => routeFor(events, eventKey(e)) !== undefined || (e.type === "reply" && theirs.has(e.id)) || mentionsAny(e.text, handles));
}
