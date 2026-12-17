// The chat rail's blue marks: someone else's messages that @-mention the viewer, until the viewer
// opens each one. Red marks (messages waiting on the viewer's answer) take precedence.

import { mentionsAny } from "./peopleMentionLogic";
import { isMine, type Author, type Turn } from "./thread";

/** A message sent to several recipients is one mention: its deliveries share a group id. */
export const mentionKey = (t: Turn): string => t.group_id ?? t.id;

/** How far back a mention can still be marked: older ones were dealt with some other way, and a
 *  thread from before marks existed would otherwise light up with all of them. */
export const MARK_DAYS = 7;

/** The turns to mark blue, first delivery of each, in thread order: written by someone else in
 *  the last `MARK_DAYS` before `now`, mentioning one of `me` (the viewer's handles), not opened yet
 *  and not already marked red. */
export function mentionMarks(turns: readonly Turn[], viewer: Author, me: readonly string[], opened: ReadonlySet<string>, red: ReadonlySet<string>, now: number): Turn[] {
  const since = now - MARK_DAYS * 86_400_000;
  // Any delivery waiting on the viewer's answer makes the whole message red.
  const redKeys = new Set(turns.filter((t) => red.has(t.id)).map(mentionKey));
  const seen = new Set<string>();
  return turns.filter((t) => {
    const key = mentionKey(t);
    if (seen.has(key)) return false;
    seen.add(key);
    return t.at >= since && !t.posted && !t.cancelled && !isMine(t, viewer) && !opened.has(key) && !redKeys.has(key) && mentionsAny(t.text, me);
  });
}

/** How many opened mentions a project remembers; older ones have long left the rail. */
export const KEPT = 500;
const STORE = "yoke.mentionsOpened";

type Store = Pick<Storage, "getItem" | "setItem">;

const none: Store = { getItem: () => null, setItem: () => {} };

/** The browser's storage, or one that keeps nothing where the webview refuses it. */
export function browserStore(): Store {
  try {
    return globalThis.localStorage ?? none;
  } catch {
    return none;
  }
}

function read(store: Store): Record<string, string[]> {
  try {
    const all = JSON.parse(store.getItem(STORE) ?? "{}");
    return all && typeof all === "object" && !Array.isArray(all) ? all : {};
  } catch {
    return {};
  }
}

/** The mentions in `project` the viewer has opened. */
export function openedIn(store: Store, project: string): Set<string> {
  const ids = read(store)[project];
  return new Set(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : []);
}

/** Remember that the viewer opened `key` in `project`, keeping the newest `KEPT`. */
export function markOpened(store: Store, project: string, key: string): void {
  const all = read(store);
  const ids = (Array.isArray(all[project]) ? all[project] : []).filter((x) => x !== key);
  ids.push(key);
  all[project] = ids.slice(-KEPT);
  try {
    store.setItem(STORE, JSON.stringify(all));
  } catch {
    // A full or refused store forgets the click; the mark comes back on the next draw.
  }
}
