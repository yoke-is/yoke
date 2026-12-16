/** Your inbox across every project: what waits on your answer, where someone @-named you, and what
 *  came back in your own threads since you last looked. "Since you last looked" is a read cursor per
 *  project, kept for each person on this Mac. */
import { isMine, turns, waitingAsks, type Author, type ChatEvent } from "./thread";

export interface InboxItem {
  project: string;
  projectName: string;
  /** The message to open in the project's chat; a reply carries the id of the message it answers. */
  key: string;
  at: number;
  who: string;
  text: string;
}

export interface Inbox {
  answer: InboxItem[];
  mentions: InboxItem[];
  replies: InboxItem[];
}

export interface InboxProject {
  id: string;
  name: string;
  /** The project's Concierge, for its messages. */
  concierge: string;
  /** The agents the viewer can write to there (see `waitingAsks`). */
  reachable: ReadonlySet<string>;
}

/** Whether `text` @-names any of `names`, as a whole name. */
export function mentions(text: string, names: readonly string[]): boolean {
  return names.some((n) => {
    const name = n.trim();
    if (!name) return false;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^\\w@])@${escaped}(?![\\w-])`, "i").test(text);
  });
}

/** Who wrote an event someone else wrote, for the inbox line. */
function whoOf(e: ChatEvent, concierge: string): string | null {
  switch (e.type) {
    case "sent":
      return e.author?.name?.trim() || (e.author?.role === "guest" ? "Guest" : "Host");
    case "reply":
    case "posted":
      return concierge;
    case "bot":
      return e.role === "bot" ? e.from || e.alias : e.role === "me" ? e.author?.name?.trim() || "Host" : null;
    case "agent_chat":
      return e.from.name;
    default:
      return null;
  }
}

/**
 * The viewer's inbox. `read` is each project's read cursor: what is at or before it has been seen.
 * A project with no cursor counts as read up to now (see `startCursors`), so history doesn't flood in.
 * Questions waiting on the viewer show whatever the cursor says; an item is listed once, in the first
 * section it belongs to. Newest first.
 */
export function inboxOf(
  projects: readonly InboxProject[],
  threads: ReadonlyMap<string, readonly ChatEvent[]>,
  viewer: Author,
  names: readonly string[],
  read: Readonly<Record<string, number>>,
): Inbox {
  const out: Inbox = { answer: [], mentions: [], replies: [] };
  const listed = new Set<string>();
  const add = (to: InboxItem[], item: InboxItem) => {
    const k = `${item.project}|${item.key}`;
    if (listed.has(k)) return;
    listed.add(k);
    to.push(item);
  };
  for (const p of projects) {
    const events = (threads.get(p.id) ?? []) as ChatEvent[];
    const since = read[p.id] ?? Infinity;
    const item = (key: string, at: number, who: string, text: string): InboxItem => ({ project: p.id, projectName: p.name, key, at, who, text });
    for (const e of waitingAsks(events, viewer, p.reachable)) {
      if ("text" in e) add(out.answer, item(e.id, e.at, whoOf(e, p.concierge) ?? "", e.text));
    }
    const all = turns(events);
    const mine = all.filter((t) => isMine(t, viewer));
    for (const e of events) {
      if (e.at <= since || !("text" in e) || !e.text) continue;
      const who = whoOf(e, p.concierge);
      if (!who || writtenBy(e, viewer)) continue;
      if (mentions(e.text, names)) add(out.mentions, item(e.id, e.at, who, e.text));
    }
    for (const t of mine) {
      const last = [...t.replies].reverse().find((r) => r.isFinal && !r.note);
      // An answer comes from the bot or agent the message went to, else the Concierge.
      if (last && last.at > since) add(out.replies, item(t.id, last.at, last.from ?? (t.cook ? t.label : p.concierge), last.text));
    }
  }
  for (const list of [out.answer, out.mentions, out.replies]) list.sort((a, b) => b.at - a.at);
  return out;
}

/** The viewer wrote this event themselves. */
function writtenBy(e: ChatEvent, viewer: Author): boolean {
  if (e.type !== "sent" && !(e.type === "bot" && e.role === "me")) return false;
  const by = e.author ?? { name: "", role: "host" as const };
  return by.role === viewer.role && (by.role === "host" || (!!by.id && by.id === viewer.id));
}

/** Cursors for projects that have none yet: read up to their newest message, so only what comes
 *  after shows. Returns the cursors to add, or null when every project has one. */
export function startCursors(projects: readonly { id: string }[], threads: ReadonlyMap<string, readonly ChatEvent[]>, read: Readonly<Record<string, number>>, now: number): Record<string, number> | null {
  const add: Record<string, number> = {};
  for (const p of projects) {
    if (p.id in read || !threads.has(p.id)) continue;
    const events = threads.get(p.id) ?? [];
    add[p.id] = events.length ? Math.max(...events.map((e) => e.at)) : now;
  }
  return Object.keys(add).length ? add : null;
}

/** How many items the sidebar counts: each one once. */
export function inboxCount(inbox: Inbox): number {
  return inbox.answer.length + inbox.mentions.length + inbox.replies.length;
}
