/** Priorities in the Inbox: each item's, the order they sort in (P0 first, down to P4), and the
 *  filter by priority and by project the person picked, which stays picked. */
import { NEEDS_ANSWER_MARKER } from "./thread";

/** 0 (P0, Urgent) to 4 (P4, Someday); null when the item has none; undefined while a task it
 *  stands for hasn't been read yet, so its priority isn't known. */
export type Priority = number | null | undefined;

const valid = (p: unknown): p is number => typeof p === "number" && Number.isInteger(p) && p >= 0 && p <= 4;

/** A priority the writer put at the start of the message as a tag: "P1: …", "P1 - …", "[P0] …",
 *  "**P2** …". A bare "P2 is blocked" is prose, not a tag. */
export function taggedPriority(text: string): number | null {
  const start = text.replace(NEEDS_ANSWER_MARKER, "").replace(/^(?:\s|@[\w.-]+[,:]?)+/, "");
  const m = /^(?:\[P([0-4])\]|\*\*P([0-4])\*\*|__P([0-4])__|P([0-4])(?::|\s+[-–—]\s))/.exec(start);
  const code = m?.slice(1).find((g) => g !== undefined);
  return code === undefined ? null : Number(code);
}

/** A chat item's priority: the most urgent of the tasks it names that have one, else a tag at its
 *  start, else none. While a task it names isn't read yet, it is unknown unless a known one is
 *  already P0: the unread task could be more urgent. `taskPriority` gives a named task's priority
 *  (null for none, undefined when not read). */
export function chatPriority(text: string, named: readonly string[], taskPriority: (id: string) => Priority): Priority {
  const of = named.map(taskPriority);
  const known = of.filter(valid);
  const unread = of.some((p) => p === undefined);
  if (known.length) return unread && Math.min(...known) > 0 ? undefined : Math.min(...known);
  return taggedPriority(text) ?? (unread ? undefined : null);
}

/** Where a priority sorts: P0 first, then P1 and P2; an item with none (or none known yet) comes
 *  next, ahead of the Low and Someday ones, so a question nobody rated isn't buried under them. */
export function rank(p: Priority): number {
  return valid(p) ? (p <= 2 ? p : p + 1) : 3;
}

/** Items in priority order, P0 first; of the same priority, newest first. */
export function byPriority<T>(items: readonly T[], priority: (item: T) => Priority, at: (item: T) => number = () => 0): T[] {
  return items
    .map((item) => ({ item, r: rank(priority(item)), at: at(item) }))
    .sort((a, b) => a.r - b.r || b.at - a.at)
    .map((x) => x.item);
}

/** "none" stands for items with no priority. */
export type PriorityChoice = 0 | 1 | 2 | 3 | 4 | "none";
export const PRIORITY_CHOICES: readonly PriorityChoice[] = [0, 1, 2, 3, 4, "none"];

/** What the Inbox shows: the priorities picked (none picked shows every priority) and one project
 *  or every project (null). */
export interface InboxFilter {
  priorities: PriorityChoice[];
  project: string | null;
}

export const NO_FILTER: InboxFilter = { priorities: [], project: null };

/** Whether `filter` hides anything. */
export const isFiltered = (filter: InboxFilter) => filter.project !== null || filter.priorities.length > 0;

/** Whether `filter` keeps an item of `project` with priority `p`. An item whose priority isn't
 *  known yet stays, so a P0 is never hidden before its task is read. */
export function keeps(filter: InboxFilter, project: string, p: Priority): boolean {
  if (filter.project !== null && filter.project !== project) return false;
  if (!filter.priorities.length || p === undefined) return true;
  return filter.priorities.includes(valid(p) ? (p as PriorityChoice) : "none");
}

/** `filter` with `choice` picked, or unpicked when it was. */
export function toggle(filter: InboxFilter, choice: PriorityChoice): InboxFilter {
  const on = filter.priorities.includes(choice);
  const priorities = PRIORITY_CHOICES.filter((c) => (c === choice ? !on : filter.priorities.includes(c)));
  return { ...filter, priorities };
}

/** The filter as saved, without priorities it doesn't know. The project is kept as saved, even one
 *  not loaded yet: `inView` decides whether it applies. */
export function readFilter(saved: string | null): InboxFilter {
  try {
    const raw = JSON.parse(saved ?? "null") as Partial<InboxFilter> | null;
    if (!raw || typeof raw !== "object") return NO_FILTER;
    const priorities = PRIORITY_CHOICES.filter((c) => Array.isArray(raw.priorities) && raw.priorities.includes(c));
    const project = typeof raw.project === "string" && raw.project ? raw.project : null;
    return { priorities, project };
  } catch {
    return NO_FILTER;
  }
}

/** The filter as it applies to the projects on screen: a picked project that isn't one of them
 *  (removed, or not loaded yet) shows every project rather than an empty Inbox. */
export function inView(filter: InboxFilter, projects: readonly string[]): InboxFilter {
  return filter.project !== null && !projects.includes(filter.project) ? { ...filter, project: null } : filter;
}
