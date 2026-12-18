/** One reading of two people's asks: the Concierge flags two asks that conflict with a marker line,
 *  `<!-- yoke:one-reading bead=task-x a=msg-<id> b=msg-<id> -->`, and labels the bead `one-reading`
 *  so no agent claims it. The chat draws the two asks side by side from the thread (each person's
 *  own words, never the agent's paraphrase) under the Concierge's proposed reading. */
import type { Column } from "./boardLogic";
import { HOST, markerLines, type Author, type ChatEvent } from "./thread";

/** The label that holds a bead until one reading of two people's asks is agreed. */
export const ONE_READING = "one-reading";

export interface ReadingMarker {
  /** The bead as the marker wrote it: `task-x`, `epic-x` or its id. */
  bead: string;
  /** Each ask's message id, without `msg-`. */
  a: string;
  b: string;
}

const MARKER = /^<!--\s*yoke:one-reading(?:\s+([\s\S]*?))?\s*-->$/;
const MESSAGE = /^msg-([0-7][0-9A-HJKMNP-TV-Z]{25})$/;

/** The text's marker: undefined when it has none, null when it has one Yoke can't read (a field
 *  missing or misspelt, the same message twice, or two markers). */
export function readingMarker(text: string): ReadingMarker | null | undefined {
  const lines = markerLines(text).filter((line) => /^<!--\s*yoke:one-reading\b/.test(line));
  if (!lines.length) return undefined;
  if (lines.length > 1) return null;
  const m = MARKER.exec(lines[0]);
  if (!m) return null;
  const fields = new Map<string, string>();
  for (const pair of (m[1] ?? "").split(/\s+/).filter(Boolean)) {
    const at = pair.indexOf("=");
    const key = pair.slice(0, at);
    if (at < 1 || fields.has(key)) return null;
    fields.set(key, pair.slice(at + 1));
  }
  const bead = fields.get("bead");
  const a = MESSAGE.exec(fields.get("a") ?? "")?.[1];
  const b = MESSAGE.exec(fields.get("b") ?? "")?.[1];
  if (!bead || !a || !b || a === b || fields.size !== 3) return null;
  return { bead, a, b };
}

/** One side of the card: what a person asked, as the thread has it, or that it can't be shown. */
export type Ask =
  | { id: string; found: true; author: Author; at: number; text: string }
  | { id: string; found: false };

/** What the chat knows of a project's beads, as `chat.ts` keeps it. */
export interface BeadFacts {
  ids: ReadonlySet<string>;
  /** Whether an id is an epic; undefined when its kind isn't known. */
  epic: (id: string) => boolean | undefined;
  /** Open beads labelled `one-reading`. */
  held: ReadonlySet<string>;
  column: (id: string) => Column | undefined;
  owner: (id: string) => string | undefined;
}

export interface ReadingCard {
  bead: string;
  a: Ask;
  b: Ask;
  /** The bead carries the label, so agents won't claim it. */
  held: boolean;
  /** Who has the bead, if anyone: they may be mid-way through work the card is about. */
  owner: string | null;
  /** Why the card no longer waits on anyone, or null while it does. */
  closed: "resolved" | "done" | null;
}

/** The bead a marker names, among the ids the chat knows: by id, or by its `task-`/`epic-` name. */
export function markedBead(written: string, beads: Pick<BeadFacts, "ids" | "epic">): string | undefined {
  if (beads.ids.has(written)) return written;
  const named = /^(task|epic)-(\S+)$/.exec(written);
  if (!named) return undefined;
  return [...beads.ids].find((id) => id.slice(id.lastIndexOf("-") + 1) === named[2] && beads.epic(id) === (named[1] === "epic"));
}

/** An agent's final word to people: an answer, or a post unasked. Only those draw or settle a
 *  card; a person can quote a marker without making one. */
function agentsWord(e: ChatEvent): e is Extract<ChatEvent, { type: "reply" | "posted" }> {
  return e.type === "posted" || (e.type === "reply" && e.is_final);
}

/** The person's message `id` in the thread: what they sent, in their words. */
export function askIn(events: readonly ChatEvent[], id: string): Ask {
  const sent = events.find((e) => e.type === "sent" && e.id === id);
  return sent?.type === "sent" ? { id, found: true, author: sent.author ?? HOST, at: sent.at, text: sent.text } : { id, found: false };
}

/**
 * The card a Concierge's word `text` (in turn `turnId`) draws, or null when it draws none: no
 * marker, one Yoke can't read, or a bead the chat doesn't know. Those show as plain text, and a
 * label alone still holds the bead (see `readingsIn`).
 */
export function readingCard(text: string, turnId: string, events: readonly ChatEvent[], beads: BeadFacts): ReadingCard | null {
  const marker = readingMarker(text);
  if (!marker) return null;
  const bead = markedBead(marker.bead, beads);
  if (!bead) return null;
  const resolved = events.some((e) => agentsWord(e) && markerLines(e.text).includes(`<!-- yoke:resolved msg-${turnId} -->`));
  return {
    bead,
    a: askIn(events, marker.a),
    b: askIn(events, marker.b),
    held: beads.held.has(bead),
    owner: beads.owner(bead) ?? null,
    closed: resolved ? "resolved" : beads.column(bead) === "done" ? "done" : null,
  };
}

/** The beads a marker in project `project`'s thread names and Yoke can read, so the Board can tell
 *  a held task with a card from one whose question couldn't be read. As the chat draws them: an
 *  agent's final word on this project's own work, not on a message that went to another project. */
export function readingsIn(events: readonly ChatEvent[], beads: Pick<BeadFacts, "ids" | "epic">, project: string): Set<string> {
  const out = new Set<string>();
  const sentTo = new Map(events.flatMap((e) => (e.type === "sent" ? [[e.id, e.to] as const] : [])));
  for (const e of events) {
    if (!agentsWord(e)) continue;
    if (e.type === "reply" && (sentTo.get(e.id) ?? project) !== project) continue;
    const marker = readingMarker(e.text);
    const bead = marker && markedBead(marker.bead, beads);
    if (bead) out.add(bead);
  }
  return out;
}
