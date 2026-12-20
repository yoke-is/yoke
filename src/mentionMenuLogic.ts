// The composer's @ menu, apart from the DOM: what it offers, grouped by kind, in a fixed order,
// narrowed by what was typed after the @, each long group cut to its first few rows.

export type MentionKind = "people" | "agents" | "chats" | "epics" | "tasks" | "library" | "memories" | "projects";

/** The groups in the order the menu shows them. */
export const MENTION_GROUPS: readonly { kind: MentionKind; title: string }[] = [
  { kind: "people", title: "People" },
  { kind: "agents", title: "Agents" },
  { kind: "chats", title: "Chats" },
  { kind: "epics", title: "Epics" },
  { kind: "tasks", title: "Tasks" },
  { kind: "library", title: "Library" },
  { kind: "memories", title: "Memories" },
  { kind: "projects", title: "Projects" },
];

/** Rows a group shows before "N more". */
export const GROUP_ROWS = 4;

/** One row: `insert` replaces the typed @mention, and null opens Settings (a bot not set up yet).
 *  A `bead` row adds that task as a pill instead of words. */
export interface MentionItem<T = unknown> {
  kind: MentionKind;
  name: string;
  detail: string;
  insert: string | null;
  bead?: string;
  /** Anything the caller needs back when the row is picked. */
  data?: T;
}

export interface MentionGroup<T = unknown> {
  kind: MentionKind;
  title: string;
  items: MentionItem<T>[];
  /** How many matching rows the group holds back. */
  more: number;
}

/** A row the keyboard can land on: an item, or a group's "N more". */
export type MenuRow<T = unknown> = { item: MentionItem<T> } | { more: MentionKind; count: number };

/** Lower case, without accents, so "@jose" finds José. */
export function foldKey(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

/** Whether `query` starts any word of `words`, or the whole of one: "@road" finds "Roadmap notes"
 *  and "@notes" does too. An empty query matches everything. */
export function matchesWords(query: string, ...words: string[]): boolean {
  const q = foldKey(query.trim());
  if (!q) return true;
  return words.some((w) => {
    const f = foldKey(w);
    return f.startsWith(q) || f.split(/[^\p{L}\p{N}]+/u).some((part) => part.startsWith(q));
  });
}

/** The groups that have rows, in menu order. A group not in `open` shows its first `GROUP_ROWS`
 *  rows and counts the rest; one in `open` shows them all. The rows of each kind come already
 *  narrowed by the query, in the order they should appear. */
export function menuGroups<T>(byKind: Partial<Record<MentionKind, MentionItem<T>[]>>, open: ReadonlySet<MentionKind> = new Set()): MentionGroup<T>[] {
  return MENTION_GROUPS.flatMap(({ kind, title }) => {
    const all = byKind[kind] ?? [];
    if (!all.length) return [];
    // "1 more" would take the row it hides: show that row instead.
    const shown = open.has(kind) || all.length <= GROUP_ROWS + 1 ? all : all.slice(0, GROUP_ROWS);
    return [{ kind, title, items: shown, more: all.length - shown.length }];
  });
}

/** The rows in the order Up and Down move through them, across groups. */
export function menuRows<T>(groups: readonly MentionGroup<T>[]): MenuRow<T>[] {
  return groups.flatMap((g) => [
    ...g.items.map((item) => ({ item })),
    ...(g.more ? [{ more: g.kind, count: g.more }] : []),
  ]);
}

/** The row after (`step` 1) or before (-1) `at`, wrapping around. */
export function stepRow(at: number, step: 1 | -1, count: number): number {
  return count ? (at + step + count) % count : 0;
}

/** A short date for a row's second line: "Today", "Yesterday", "Mar 4", or "Mar 4, 2025" in
 *  another year. */
export function shortDate(at: number, now: number): string {
  const day = new Date(at);
  const today = new Date(now);
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((midnight(today) - midnight(day)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  const opts: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", ...(day.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) };
  return day.toLocaleDateString("en-US", opts);
}
