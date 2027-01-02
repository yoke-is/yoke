// A project's chat on the phone: the Mac's thread as lines to draw, and the phone's own messages
// until the Mac's thread has them.

import { authorName, eventKey, isRoomConversation, stripMarkers, turns, type ChatEvent, type Turn } from "../thread";
import { isReceived } from "../handoffLogic";
import type { CommandState, Phase } from "./stopLogic";

/** One bubble in the chat. */
export interface Line {
  /** Stays the same across redraws. */
  key: string;
  who: string;
  /** The person holding the phone wrote it. */
  mine: boolean;
  /** An agent wrote it. */
  agent: boolean;
  text: string;
  /** Milliseconds, by the Mac's clock. */
  at: number;
  cancelled?: boolean;
  /** The Mac has saved it, and an answer is still to come. */
  received?: boolean;
}

/** The thread as the Mac sent it, each event once: a Mac that lost its place sends its latest again. */
function once(events: unknown[]): ChatEvent[] {
  const seen = new Set<string>();
  return (events as ChatEvent[]).filter((e) => {
    const key = eventKey(e);
    return !seen.has(key) && !!seen.add(key);
  });
}

/** `events` with an empty message ahead of them for each answer whose own message is older than the
 *  Mac sent: `turns` shows an answer only under its message. Who was asked went with it. */
function withParents(events: ChatEvent[]): ChatEvent[] {
  const parents = new Set(events.filter((e) => e.type === "sent" || (e.type === "bot" && e.role === "me")).map((e) => e.id));
  const orphans = new Map(events.filter((e) => (e.type === "reply" || (e.type === "bot" && e.role !== "me")) && !parents.has(e.id)).map((e) => [e.id, e.at]));
  return [...[...orphans].map(([id, at]): ChatEvent => ({ type: "sent", id, at, text: "", to: "", label: "Agent", cook: "Agent" })), ...events];
}

const agentName = (t: Turn) => (t.cook ? t.label || t.cook : t.bot ? t.label : "Concierge");

/** The chat's lines, oldest first. */
export function chatLines(events: unknown[], now = Date.now()): Line[] {
  const out: Line[] = [];
  const groups = new Set<string>();
  const all = turns(withParents(once(events)));
  const waiting = new Set(all.filter((t) => isReceived(t, now)).map((t) => t.group_id ?? t.id));
  for (const t of all) {
    // A message to several agents is one turn for each: its words show once.
    const repeat = !!t.group_id && groups.has(t.group_id);
    if (t.group_id) groups.add(t.group_id);
    if (!t.posted && !t.interrupted && !repeat && t.text.trim()) {
      const mine = t.author.role === "host";
      out.push({ key: `turn|${t.id}`, who: mine ? "You" : authorName(t.author), mine, agent: false, text: t.text, at: t.at, ...(t.cancelled ? { cancelled: true } : {}), ...(mine && waiting.has(t.group_id ?? t.id) ? { received: true } : {}) });
    }
    for (const r of t.replies) {
      if (isRoomConversation(r.text)) continue;
      const text = stripMarkers(r.text);
      if (text) out.push({ key: r.key, who: r.from ?? agentName(t), mine: false, agent: true, text, at: r.at });
    }
  }
  // Array.sort is stable, so lines of the same moment keep the thread's order.
  return out.sort((a, b) => a.at - b.at);
}

/** The line that shows message `id`: its newest answer, since a link to an answered message is
 *  sent with the answer, or else the message itself. Null when the phone doesn't have it. */
export function lineOf(events: unknown[], id: string): string | null {
  const lines = new Set(chatLines(events).map((l) => l.key));
  const answers = once(events).filter((e) => (e.type === "reply" || e.type === "posted" || (e.type === "bot" && e.role !== "me")) && e.id === id);
  const key = answers.map(eventKey).reverse().find((k) => lines.has(k));
  return key ?? (lines.has(`turn|${id}`) ? `turn|${id}` : null);
}

/** The first line after the older messages a link brought, when nothing says the latest ones follow
 *  them directly: some may be missing between. Null when the two meet, or there is only one. */
export function gapBefore(older: unknown[], latest: unknown[]): string | null {
  const known = new Set(once(latest).map(eventKey));
  if (!older.length || !latest.length || once(older).some((e) => known.has(eventKey(e)))) return null;
  const before = new Set(chatLines(older).map((l) => l.key));
  return chatLines([...older, ...latest]).find((l) => !before.has(l.key))?.key ?? null;
}

/** A message sent from this phone that the Mac's thread doesn't show yet. */
export interface Pending {
  /** This page's own number for it. */
  n: number;
  project: string;
  text: string;
  /** The app core's id for it, once it has one. */
  id: string | null;
  state: "sending" | Phase | "delivered" | "failed";
  /** Why it failed, as the person reads it. */
  error?: string;
  /** The person's own messages the thread already had when this one was sent. */
  before: ReadonlySet<string>;
}

const sentKeys = (events: unknown[]) =>
  once(events).filter((e): e is Extract<ChatEvent, { type: "sent" }> => e.type === "sent" && (e.author?.role ?? "host") === "host");

export function newPending(n: number, project: string, text: string, events: unknown[]): Pending {
  return { n, project, text, id: null, state: "sending", before: new Set(sentKeys(events).map(eventKey)) };
}

const PHASES: Phase[] = ["queued", "leaving", "sent"];

/** Where the app core says the message is. Null: it no longer knows the command. It was dropped with
 *  its pairing, or answered so long ago that the core forgot; it may have gone either way. */
export function afterCommand(p: Pending, c: CommandState | null): Pending {
  if (p.state === "delivered" || p.state === "failed") return p;
  if (!c) return { ...p, state: "failed", error: "This phone lost track of it, so check on your Mac before sending it again." };
  if (c.state !== "acked") {
    // Only forward: an older read answered after a newer event is stale.
    return PHASES.indexOf(c.state) > PHASES.indexOf(p.state as Phase) ? { ...p, state: c.state } : p;
  }
  if (c.ack.status === "done" || c.ack.status === "already_handled") return { ...p, state: "delivered" };
  const error = c.ack.error?.includes("unknown variant `send_photo`")
    ? "Update Yoke on your Mac to send photos, then try again."
    : c.ack.error || "The Mac couldn't send it.";
  return { ...p, state: "failed", error: `Not sent. ${error}` };
}

/** What the Mac leaves in place of a key (`MARKER` in src-tauri/src/secrets.rs), without its brackets. */
const HIDDEN = "REDACTED SECRET";

/** The messages the thread still lacks. Only one the Mac took can be there: its answer comes before its
 *  copy, and until then the same words may have been typed on the Mac while this one is refused. Its
 *  copy is a message of the person's that came after it, with its words, or else with a key hidden. */
export function stillPending(pending: Pending[], project: string, events: unknown[]): Pending[] {
  const mine = pending.filter((p) => p.project === project && p.state === "delivered");
  if (!mine.length) return pending;
  const taken = new Set<string>();
  const sent = sentKeys(events);
  const gone = new Set<Pending>();
  const claim = (p: Pending, ok: (text: string) => boolean) => {
    const e = sent.find((e) => !p.before.has(eventKey(e)) && !taken.has(eventKey(e)) && ok(e.text));
    if (!e) return;
    taken.add(eventKey(e));
    gone.add(p);
  };
  for (const p of mine) claim(p, (text) => text.trim() === p.text.trim());
  for (const p of mine) if (!gone.has(p)) claim(p, (text) => text.includes(HIDDEN));
  // A copy stands for one message, also the next time this looks.
  return pending.filter((p) => !gone.has(p)).map((p) => (taken.size && p.project === project ? { ...p, before: new Set([...p.before, ...taken]) } : p));
}

/** What is said under a message on its way. */
export function pendingLine(p: Pending, mac: string): string {
  switch (p.state) {
    case "sending":
      return "Sending…";
    case "queued":
      return `Waiting to reach ${mac}`;
    case "leaving":
      return "Sending…";
    case "sent":
      return `Sent. ${mac} hasn't picked it up yet`;
    case "delivered":
      return "Delivered";
    case "failed":
      return p.error ?? "Not sent.";
  }
}
