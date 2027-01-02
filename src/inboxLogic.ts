/** Your inbox across every project: what waits on your answer, where someone @-named you, and what
 *  came back in your own threads since you last looked. "Since you last looked" is a read cursor per
 *  project and one per channel opened there, kept for each person on this Mac: the key of the last
 *  event seen. What comes after both in the thread is new. Thread order decides, not timestamps, which come from more than one clock; the
 *  threads given are the backend's saved copies, which only grow. */
import { drawnPlaces, eventKey, isQuiet, isRoomConversation, noteRecipient, talkIn, waitingAsksAt, type Author, type ChatEvent, goneFrom, unconfirmedSend } from "./thread";
import { isSelectionBlock } from "./drag/selection";
import { GENERAL } from "./channelsLogic";
import { mentionsAny } from "./peopleMentionLogic";
import { decodeReply } from "./replyLogic";
import { spelled } from "./spelledName";

export interface InboxItem {
  project: string;
  projectName: string;
  /** The message to open in the project's chat; a reply carries the id of the message it answers. */
  key: string;
  at: number;
  who: string;
  text: string;
  /** An agent wrote it to another agent, so no reviewer read it. */
  agent?: true;
  /** It @-mentions the viewer and they haven't opened it: the key opening it marks opened. */
  mention?: string;
  /** Who to @-name to answer a question: the agent or bot that asked; none for the Concierge. */
  asker?: string;
  /** A question waiting on the viewer that came after their read cursor, so they haven't seen it.
   *  Mentions and replies are listed only when they came after it, so they need no mark. */
  fresh?: true;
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
  /** Someone else's project, which the viewer joined: who they are there, and the handles that
   *  @-mention them there. */
  joined?: { viewer: Author; handles: readonly string[] };
  /** Of the questions waiting there, those still asked (see `stillAsked`). Absent: all of them. */
  stillAsked?: (asks: ChatEvent[]) => ChatEvent[];
}

/** Where someone stopped reading a thread: the key of the last event they saw ("" when it was
 *  empty) and that event's place in the thread, in case it is later gone from it. */
export interface Cursor {
  k: string;
  n: number;
  /** The keys of events before it: where to start from when its own is gone. A cursor saved before
   *  these were kept has none. */
  before?: string[];
}

/** Project id → its cursor, and `channelCursor` → a channel's. */
export type Cursors = Record<string, Cursor>;

const patterns = new Map<string, RegExp>();

/** Whether `text` @-names any of `names`, as a whole name. */
export function mentions(text: string, names: readonly string[]): boolean {
  return names.some((n) => {
    const name = n.trim();
    if (!name) return false;
    let re = patterns.get(name);
    if (!re) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      re = new RegExp(`(^|[^\\w@])@${escaped}(?![\\w-])`, "i");
      patterns.set(name, re);
    }
    return re.test(text);
  });
}

/** `text` without a greeting of the viewer at its start ("@Dan, ", "[A] @Dan: " keeping its "[A]",
 *  "Dan - "): the
 *  Inbox is the viewer's own, so a line that opens by naming them says nothing. Text that only
 *  mentions them later, or is nothing but their name, is kept as it is. */
export function withoutOwnName(text: string, names: readonly string[]): string {
  for (const n of names) {
    const name = n.trim();
    if (!name) continue;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // "@Dan please" or "Dan, please"; a bare "Dan is right" is about them, not to them.
    const re = new RegExp(`^\\s*(\\[[ARCI]\\]\\s*)?(?:@${escaped}(?![\\w-])\\s*[,:—–-]?|${escaped}(?![\\w-])\\s*[,:—–-])\\s+`, "i");
    // An [A], [R], [C] or [I] says why they are addressed, so it stays.
    const rest = text.replace(re, (_, letter?: string) => (letter ? `${letter.trim()} ` : ""));
    if (rest !== text && rest.replace(/^\[[ARCI]\]/i, "").trim()) return rest;
  }
  return text;
}

/** The key of a thread's last event. */
export function lastKey(events: readonly ChatEvent[]): string {
  return events.length ? eventKey(events[events.length - 1]) : "";
}

/** How many events just before its own a cursor remembers. Further back it remembers one at each
 *  doubling of the distance and the thread's first, so a long run of them can go and leave one to
 *  start from. The further back that one is, the more they already read shows again. */
const BEFORE = 50;

/** The cursor that marks all of `events` seen. */
export function seenAll(events: readonly ChatEvent[]): Cursor {
  const before: string[] = [];
  for (let back = 1; back < events.length; back = back < BEFORE ? back + 1 : back * 2) before.push(eventKey(events[events.length - 1 - back]));
  if (events.length > BEFORE) before.push(eventKey(events[0]));
  return { k: lastKey(events), n: Math.max(0, events.length - 1), ...(before.length ? { before } : {}) };
}

/** Where new events start: just after the cursor's event. When that event is gone from the thread
 *  (a joined project's channel closed to them, or an older copy), after the newest one it
 *  remembers that is still there, by where that one first came: a reply's file can come again. With
 *  none of those, where it was. */
export function firstNew(events: readonly ChatEvent[], cursor: Cursor): number {
  if (cursor.k === "") return 0;
  for (let i = events.length - 1; i >= 0; i--) if (eventKey(events[i]) === cursor.k) return i + 1;
  const before = new Set(cursor.before);
  let from = 0;
  if (before.size) events.forEach((e, i) => { if (before.delete(eventKey(e))) from = i + 1; });
  return from || Math.min(Math.max(0, cursor.n), events.length);
}

/** Whether `next` marks more of `events` seen than `saved`: an older copy of the thread, drawn
 *  late, must not move a cursor back. */
export function isAhead(events: readonly ChatEvent[], saved: Cursor | undefined, next: Cursor): boolean {
  return !saved || firstNew(events, next) > firstNew(events, saved);
}

/** The key a channel's own cursor is kept under. It counts from where the project's is, so a channel
 *  never opened has the project's, and one read further than the project keeps its place. */
export const channelCursor = (project: string, channel: string) => `${project}#channel:${channel}`;

/** What is new in `project`'s thread: nothing before `from`, and from there each event its own
 *  channel's reader hasn't reached (`channelAt` says which channel a message is in). Null when the
 *  project has no cursor yet. */
export function newSince(project: string, events: readonly ChatEvent[], read: Readonly<Cursors>, channelAt: (id: string) => string): { from: number; isNew: (i: number) => boolean } | null {
  if (!(project in read)) return null;
  const from = firstNew(events, read[project]);
  const starts = new Map<string, number>();
  const start = (channel: string) => {
    let at = starts.get(channel);
    if (at === undefined) {
      const own = read[channelCursor(project, channel)];
      starts.set(channel, (at = own ? Math.max(from, firstNew(events, own)) : from));
    }
    return at;
  };
  return { from, isNew: (i) => i >= start(channelAt(events[i].id)) };
}

/** The viewer wrote this event themselves. */
function writtenBy(e: ChatEvent, viewer: Author): boolean {
  if (e.type !== "sent" && e.type !== "steered" && !(e.type === "bot" && e.role === "me")) return false;
  const by = e.author ?? { name: "", role: "host" as const };
  return by.role === viewer.role && (by.role === "host" || (!!by.id && by.id === viewer.id));
}

/**
 * The viewer's inbox. A project with no cursor shows nothing new (see `startCursors`). Questions
 * waiting on the viewer show whatever the cursor says; an item is listed once, in the first section
 * it belongs to. Room conversation, which the chat never shows, is left out. Newest first.
 * In a project the viewer joined, a person's reply to one of their messages is listed too, and a
 * question to them only as the reply or mention it is: the project's light says that one waits.
 */
export function inboxOf(
  projects: readonly InboxProject[],
  threads: ReadonlyMap<string, readonly ChatEvent[]>,
  viewer: Author,
  names: readonly string[],
  read: Readonly<Cursors>,
  channelAt: (project: string, id: string) => string = () => GENERAL,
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
    const { talk, at: places } = talkIn(events);
    const me = p.joined?.viewer ?? viewer;
    const namesMe = (text: string) => (p.joined ? mentionsAny(text, p.joined.handles) : mentions(text, names));
    // Each of the viewer's own messages, by id: who answers it is the agent or bot it went to.
    const mine = new Map<string, string>();
    const sentTo = new Map<string, string>();
    const cookOf = new Map<string, string>();
    // Asked about a selection: read in its Ask window, which the chat leaves out (a question waiting on the viewer aside).
    const askWindow = new Set<string>();
    for (const e of talk) {
      if (e.type === "sent" && isSelectionBlock(e.context)) askWindow.add(e.id);
      if (e.type === "sent" && e.cook) {
        sentTo.set(e.id, e.label);
        cookOf.set(e.id, e.cook);
      }
      if (writtenBy(e, me)) mine.set(e.id, e.type === "sent" ? (e.cook ? e.label : p.concierge) : e.type === "bot" ? e.alias : p.concierge);
    }
    const who = (e: ChatEvent): string | null => {
      switch (e.type) {
        case "sent":
          return spelled(e.author?.name ?? "") || (e.author?.role === "guest" ? "Invited person" : "Owner");
        case "reply":
          return sentTo.get(e.id) ?? p.concierge;
        case "posted":
          return p.concierge;
        case "bot":
          return e.role === "bot" ? e.from || e.alias : e.role === "me" ? spelled(e.author?.name ?? "") || "Owner" : null;
        case "agent_chat":
          return e.from.name;
        default:
          return null;
      }
    };
    const item = (e: ChatEvent & { text: string }, by: string): InboxItem =>
      ({ project: p.id, projectName: p.name, key: e.id, at: e.at, who: by, text: e.text, ...(e.type === "agent_chat" ? { agent: true as const } : {}) });
    const asker = (e: ChatEvent): string | undefined =>
      e.type === "agent_chat" ? e.from.name : e.type === "reply" ? cookOf.get(e.id) : e.type === "bot" ? e.alias : undefined;
    const since = newSince(p.id, events, read, (id) => channelAt(p.id, id));
    // By the reply the chat draws: a reviewer's edit after the cursor makes it new, even one that
    // keeps the question's words, while a second copy of a file doesn't.
    const drawn = drawnPlaces(talk);
    const unseen = new Set(drawn.flatMap((d, i) => (since?.isNew(places[i]) && (d.place === i || d.edit) ? [d.key] : [])));
    const asks = p.joined ? [] : waitingAsksAt(talk, viewer, p.reachable);
    const still = p.stillAsked && new Set(p.stillAsked(asks.map((a) => a.ask)));
    for (const { ask: e, at } of asks) {
      if (!("text" in e) || (still && !still.has(e))) continue;
      const by = asker(e);
      add(out.answer, { ...item(e, noteRecipient(talk, e)?.label ?? who(e) ?? ""), ...(by ? { asker: by } : {}), ...(unseen.has(drawn[at].key) ? { fresh: true as const } : {}) });
    }
    if (!since) continue;
    const skip = p.joined ? notShownOnce(events) : null;
    const gone = goneFrom(events);
    // Newest first, so of several answers to one message the latest is the one listed.
    for (let i = events.length - 1; i >= since.from; i--) {
      if (!since.isNew(i)) continue;
      const e = events[i];
      if (!("text" in e) || !e.text || isRoomConversation(e.text) || quiet(e) || writtenBy(e, me) || askWindow.has(e.id) || gone(e) || (e.type === "sent" && skip?.has(e.id))) continue;
      const by = who(e);
      if (!by) continue;
      if (namesMe(e.text)) add(out.mentions, item(e, by));
      const answers = (e.type === "reply" && e.is_final) || (e.type === "bot" && e.role === "bot");
      if (answers && mine.has(e.id)) add(out.replies, item(e, e.type === "bot" ? by : mine.get(e.id)!));
      else if (p.joined && e.type === "sent" && answersMine(e.context, mine)) add(out.replies, item(e, by));
    }
  }
  for (const list of [out.answer, out.mentions, out.replies]) list.sort((a, b) => b.at - a.at);
  return out;
}

/** Whether a message quotes one of the viewer's own: a quote of an agent's answer to it has its id
 *  too, but another source (see `rowsOf` in replySources.ts). */
function answersMine(context: string | undefined, mine: ReadonlyMap<string, string>): boolean {
  const quote = decodeReply(context);
  return !!quote && mine.has(quote.id) && quote.source === `message|${quote.id}`;
}

/** The sent messages that aren't there to open, or are there under another id: each one cancelled,
 *  and every other delivery of a message sent to several agents, which the chat draws as one. */
function notShownOnce(events: readonly ChatEvent[]): Set<string> {
  const out = new Set(events.flatMap((e) => (e.type === "cancelled" ? [e.id] : [])));
  const groups = new Set<string>();
  for (const e of events) {
    if (e.type !== "sent" || !e.group_id || out.has(e.id)) continue;
    if (groups.has(e.group_id)) out.add(e.id);
    groups.add(e.group_id);
  }
  return out;
}

/** An agent's line it marked quiet, left for Hands: an urgent one, or one asking the viewer, isn't.
 *  Only agents' lines can be quiet, so a person's message that starts with the marker still counts.
 *  Yoke's note that a message may not have arrived is no news either. */
const quiet = (e: ChatEvent) => (e.type === "reply" || e.type === "posted" || e.type === "agent_chat") && (isQuiet(e.text) || unconfirmedSend(e) !== undefined);

/** Cursors for projects that have none yet: read up to their last event, so only what comes after
 *  shows. Returns the cursors to add, or null when every loaded project has one. */
export function startCursors(projects: readonly { id: string }[], threads: ReadonlyMap<string, readonly ChatEvent[]>, read: Readonly<Cursors>): Cursors | null {
  const add: Cursors = {};
  for (const p of projects) {
    if (p.id in read || !threads.has(p.id)) continue;
    add[p.id] = seenAll(threads.get(p.id) ?? []);
  }
  return Object.keys(add).length ? add : null;
}

/** How many items the sidebar counts: each one once. */
export function inboxCount(inbox: Inbox): number {
  return inbox.answer.length + inbox.mentions.length + inbox.replies.length;
}

/** How many of the inbox's items the viewer hasn't seen yet: every mention and reply, and the
 *  questions that came after their read cursor. Zero means they've looked at all of it. */
export function inboxUnread(inbox: Inbox): number {
  return inbox.answer.filter((i) => i.fresh).length + inbox.mentions.length + inbox.replies.length;
}

/** What a sidebar count counts in a thread: "chat", the lines the project chat shows from others;
 *  "agents", what the project's agents said to each other (the agent-to-agent chat log). */
export type UnreadKind = "chat" | "agents";

/** The key a thread's agent-to-agent cursor is kept under, apart from its chat's. */
export const agentsCursor = (project: string) => `${project}#agents`;

/** How many lines of `kind` came after `cursor` in `events`, written by someone other than the
 *  viewer; none until the thread has a cursor. Progress notes and room conversation don't count,
 *  nor in the chat a quiet line, which was left for Hands. */
export function unreadIn(events: readonly ChatEvent[], cursor: Cursor | undefined, viewer: Author, kind: UnreadKind): number {
  if (!cursor) return 0;
  let n = 0;
  const gone = goneFrom(events);
  for (let i = firstNew(events, cursor); i < events.length; i++) if (counts(events[i], viewer, kind) && !gone(events[i])) n++;
  return n;
}

/** Whether `unreadIn` counts this line while it is new. */
function counts(e: ChatEvent, viewer: Author, kind: UnreadKind): boolean {
  if (!("text" in e) || !e.text.trim() || isRoomConversation(e.text)) return false;
  if (kind === "agents") return e.type === "agent_chat" && e.activity !== "hired" && e.activity !== "clocked_out";
  // Agent lines waiting on the viewer are counted by the Inbox, as questions; the rest belong to
  // the agents' own conversation.
  if (e.type === "agent_chat" || writtenBy(e, viewer) || quiet(e)) return false;
  if (e.type === "reply" && !e.is_final) return false;
  return !(e.type === "bot" && e.role === "note");
}

/** How many "chat" lines of `project` are new in each channel that has any. */
export function unreadByChannel(project: string, events: readonly ChatEvent[], read: Readonly<Cursors>, viewer: Author, channelAt: (id: string) => string): Map<string, number> {
  const out = new Map<string, number>();
  const since = newSince(project, events, read, channelAt);
  const gone = goneFrom(events);
  if (since) for (let i = since.from; i < events.length; i++) {
    if (!since.isNew(i) || !counts(events[i], viewer, "chat") || gone(events[i])) continue;
    const channel = channelAt(events[i].id);
    out.set(channel, (out.get(channel) ?? 0) + 1);
  }
  return out;
}
