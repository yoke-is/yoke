// A project's chat on the phone: the Mac's thread as lines to draw, and the phone's own messages
// until the Mac's thread has them.

import { authorName, deliveryDetail, eventKey, isRoomConversation, SLOW_MS, stripMarkers, turns, waitState, type ChatEvent, type Turn } from "../thread";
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
  /** For each agent it may not have reached, and that hasn't answered: that, in words. */
  unconfirmed?: string[];
  /** When the next of those will have gone unanswered for 10 minutes. */
  due?: number;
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

/** The chat's lines at `now`, oldest first. */
export function chatLines(events: unknown[], now: number): Line[] {
  const out: Line[] = [];
  const groups = new Map<string, Line | undefined>();
  const thread = withParents(once(events));
  for (const t of turns(thread)) {
    // A message to several agents is one turn for each: its words show once.
    let line = t.group_id ? groups.get(t.group_id) : undefined;
    const repeat = !!t.group_id && groups.has(t.group_id);
    if (!t.posted && !t.interrupted && !repeat && t.text.trim()) {
      const mine = t.author.role === "host";
      line = { key: `turn|${t.id}`, who: mine ? "You" : authorName(t.author), mine, agent: false, text: t.text, at: t.at, ...(t.cancelled ? { cancelled: true } : {}) };
      out.push(line);
    }
    if (t.group_id && !repeat) groups.set(t.group_id, line);
    const doubt = deliveryDetail(thread, t, agentName(t));
    if (line && doubt) {
      const slow = waitState(t, now) === "slow";
      (line.unconfirmed ??= []).push(slow ? `No answer from ${agentName(t)} after 10 minutes. ${doubt}` : doubt);
      // Each copy of a message to several agents has the time it was sent, a little after the first's.
      if (!slow) line.due = Math.min(line.due ?? Infinity, t.at + SLOW_MS);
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

/** When a line of `lines` next changes with time alone, to say no answer came; null when none does. */
export function nextChange(lines: Line[]): number | null {
  const due = lines.flatMap((l) => l.due ?? []);
  return due.length ? Math.min(...due) : null;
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
  return { ...p, state: "failed", error: `Not sent. ${c.ack.error || "The Mac couldn't send it."}` };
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
